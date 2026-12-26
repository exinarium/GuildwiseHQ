import {
  containsPlaintextKey,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_TTL_MS,
  IdempotencyKeySchema,
  PUBLIC_API_ERROR,
} from '@aom/shared';
import type { FastifyRequest } from 'fastify';
import type { Ctx } from '../context.ts';
import { sha256Hex } from '../crypto.ts';
import { exec, one } from '../db/sql.ts';
import { badRequest, conflict, HttpError, unprocessable } from '../errors.ts';

/**
 * Idempotency keys of the public API's writes (API-1 section 7.3), on the `api_idempotency` table. A row is claimed
 * `in_flight` before the command runs and finished with the response when it is sent. Only the request hash and the
 * response are stored: never the request body, a header or a secret. The key id is part of the primary key, so one
 * API key can never see or replay another key's entry.
 */

/** JSON with sorted object keys and no whitespace: the same request in another key order hashes the same. */
export function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x)).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

/** sha256 of method, route template, path parameters and the canonical JSON body. */
export function requestHash(method: string, routeTemplate: string, params: unknown, body: unknown): string {
  return sha256Hex(
    `${method.toUpperCase()}\n${routeTemplate}\n${canonicalJson(params ?? {})}\n${canonicalJson(body ?? null)}`,
  );
}

/** Reads and checks the `Idempotency-Key` header. */
export function idempotencyKeyOf(req: FastifyRequest): string {
  const raw = req.headers[IDEMPOTENCY_KEY_HEADER.toLowerCase()];
  if (raw === undefined || raw === '')
    throw badRequest(
      PUBLIC_API_ERROR.idempotencyKeyRequired,
      `every write needs an ${IDEMPOTENCY_KEY_HEADER} header`,
    );
  const parsed = IdempotencyKeySchema.safeParse(Array.isArray(raw) ? raw.join(',') : raw);
  if (!parsed.success)
    throw badRequest(
      'validation_error',
      `${IDEMPOTENCY_KEY_HEADER}: 1 to 128 characters from [A-Za-z0-9_.:-]`,
      {
        field: IDEMPOTENCY_KEY_HEADER,
      },
    );
  return parsed.data;
}

export type Claim = { kind: 'run' } | { kind: 'replay'; status: number; body: string };

/** The row a request claimed, so the response can finish it. */
const claims = new WeakMap<FastifyRequest, { keyId: string; idemKey: string }>();

/**
 * Claims `(keyId, idemKey)` for this request. `run`: the caller runs the command. `replay`: the stored response.
 * Throws 422 `idempotency_key_reused` for another request with the same key and 409 `idempotency_in_progress` while
 * the first one runs. An `in_flight` row is never taken over before it expires: that could run a command twice.
 */
export async function claimIdempotency(
  ctx: Ctx,
  req: FastifyRequest,
  keyId: string,
  idemKey: string,
  hash: string,
): Promise<Claim> {
  const now = ctx.clock.now();
  const expires = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);
  const won = await one(
    ctx.pool,
    `INSERT INTO api_idempotency (key_id, idem_key, request_hash, state, created_at, expires_at)
     VALUES ($1,$2,$3,'in_flight',$4,$5)
     ON CONFLICT (key_id, idem_key) DO UPDATE
       SET request_hash=EXCLUDED.request_hash, state='in_flight', response_status=NULL, response_body=NULL,
           created_at=EXCLUDED.created_at, expires_at=EXCLUDED.expires_at
       WHERE api_idempotency.expires_at <= $4
     RETURNING key_id`,
    [keyId, idemKey, hash, now, expires],
  );
  if (won) {
    claims.set(req, { keyId, idemKey });
    return { kind: 'run' };
  }
  const row = await one(ctx.pool, 'SELECT * FROM api_idempotency WHERE key_id=$1 AND idem_key=$2', [
    keyId,
    idemKey,
  ]);
  if (!row) return claimIdempotency(ctx, req, keyId, idemKey, hash); // swept between the two statements
  if (row.request_hash !== hash)
    throw unprocessable(
      PUBLIC_API_ERROR.idempotencyKeyReused,
      `this ${IDEMPOTENCY_KEY_HEADER} was used for a different request; send a new one`,
    );
  if (row.state !== 'done')
    throw new HttpError(
      409,
      PUBLIC_API_ERROR.idempotencyInProgress,
      `the first request with this ${IDEMPOTENCY_KEY_HEADER} is still running`,
      { retryAfterSeconds: 1 },
    );
  return { kind: 'replay', status: Number(row.response_status), body: String(row.response_body ?? '') };
}

/** Whether a response is kept for replay (API-1 7.3): 2xx and 4xx, except 401, 429 and 409 in progress. */
export function storesResponse(status: number, payload: string): boolean {
  if (status >= 200 && status < 300) return true;
  if (status < 400 || status >= 500 || status === 401 || status === 429) return false;
  if (status === 409 && payload.includes(`"${PUBLIC_API_ERROR.idempotencyInProgress}"`)) return false;
  return true;
}

/** A response carrying a secret (a key, an API token, a webhook signing secret) is never stored (secrets safety net). */
const carriesSecret = (payload: string): boolean =>
  containsPlaintextKey(payload) || /\b(?:gw[ok]|whsec)_[A-Za-z0-9_-]{20,}/.test(payload);

/** Finishes the row this request claimed (an onSend hook). Kept responses become `done`; anything else frees the key. */
export async function finishIdempotency(
  ctx: Ctx,
  req: FastifyRequest,
  status: number,
  payload: unknown,
): Promise<void> {
  const c = claims.get(req);
  if (!c) return;
  claims.delete(req);
  const body =
    typeof payload === 'string' ? payload : Buffer.isBuffer(payload) ? payload.toString('utf8') : null;
  try {
    if (body !== null && storesResponse(status, body) && !carriesSecret(body))
      await exec(
        ctx.pool,
        `UPDATE api_idempotency SET state='done', response_status=$3, response_body=$4::jsonb
          WHERE key_id=$1 AND idem_key=$2 AND state='in_flight'`,
        [c.keyId, c.idemKey, status, JSON.stringify(body)],
      );
    else await dropIdempotency(ctx, c.keyId, c.idemKey);
  } catch (err) {
    ctx.log.error({ err }, 'idempotency finish failed');
  }
}

export async function dropIdempotency(ctx: Ctx, keyId: string, idemKey: string): Promise<void> {
  await exec(ctx.pool, 'DELETE FROM api_idempotency WHERE key_id=$1 AND idem_key=$2', [keyId, idemKey]);
}

/** Deletes expired rows (the reaper's hourly hygiene). Expired rows already count as absent before this runs. */
export async function sweepIdempotency(ctx: Ctx): Promise<number> {
  return exec(ctx.pool, 'DELETE FROM api_idempotency WHERE expires_at <= $1', [ctx.clock.now()]);
}
