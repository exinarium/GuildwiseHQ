import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GATEWAY_V1_NOTE,
  normalizeGatewayBaseUrl,
  sealProviderKey,
  validateBackendFields,
  type WorkstationModelOverride,
  WorkstationModelOverrideSchema,
} from '@aom/shared';
import { redact, registerSecret } from '../secrets/redact.ts';
import type { FetchLike } from './models.ts';
import type { ProviderStore } from './store.ts';

/**
 * `guildwise-runner backend set gateway`: the installer's (and a terminal user's) way to register an Anthropic-compatible
 * gateway or a local model server on this workstation. The token comes from stdin only; it is sealed with the runner's own
 * public key and kept in the local provider store, exactly like a gateway saved from the page. Nothing is written in clear.
 */

export interface GatewayInput {
  baseUrl: string;
  /** May be empty: a local model server that needs no key. */
  token: string;
  authStyle?: string;
  model?: string;
}

export type GatewayAnswer =
  | { ok: true; url: string; removedV1: boolean; note?: string }
  | { ok: false; error: string };

export async function setGatewayBackend(
  deps: {
    store: Pick<ProviderStore, 'set' | 'endpoints'>;
    publicKey: { keyId: string; publicKey?: string };
    now?: () => number;
  },
  input: GatewayInput,
): Promise<GatewayAnswer> {
  const token = input.token.trim();
  if (token) registerSecret(token);
  if (token.length > 8000) return { ok: false, error: 'that is not a gateway key' };
  // normalised first: the clean URL is the one that is validated, sealed, stored and reported
  const { url, removedV1 } = normalizeGatewayBaseUrl(input.baseUrl);
  const authStyle = (input.authStyle ?? '').trim();
  const fields: Record<string, string> = {
    baseUrl: url,
    authToken: token,
    ...(authStyle ? { authStyle } : {}),
  };
  const bad = validateBackendFields('gateway', fields, { endpoints: deps.store.endpoints() });
  if (bad) return { ok: false, error: bad };
  if (!deps.publicKey.publicKey)
    return { ok: false, error: 'this Guildwise app cannot seal keys: update it' };
  const generation = Math.floor((deps.now ?? Date.now)() / 1000);
  const ciphertext = await sealProviderKey(deps.publicKey.publicKey, JSON.stringify(fields), {
    scope: 'workstation',
    provider: 'gateway',
    endpoint: url,
    generation,
    keyId: deps.publicKey.keyId,
  });
  const model = input.model?.trim();
  const stored = deps.store.set({
    provider: 'gateway',
    keyId: deps.publicKey.keyId,
    ciphertext,
    source: 'workstation',
    generation,
    models: model ? [model] : [],
    baseUrl: url,
  } as Parameters<ProviderStore['set']>[0]);
  if (!stored.stored) return { ok: false, error: stored.error ?? 'the gateway could not be stored' };
  return { ok: true, url, removedV1, ...(removedV1 ? { note: GATEWAY_V1_NOTE } : {}) };
}

/** The model ids a gateway lists at `<base>/v1/models` (`{data:[{id}]}`), or [] when it has no list or cannot be reached. */
export async function listGatewayModels(
  input: Pick<GatewayInput, 'baseUrl' | 'token' | 'authStyle'>,
  opts: { fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<string[]> {
  const base = normalizeGatewayBaseUrl(input.baseUrl).url;
  const token = input.token.trim();
  const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' };
  if (token) {
    registerSecret(token);
    if (input.authStyle?.trim() === 'x-api-key') headers['x-api-key'] = token;
    else headers.authorization = `Bearer ${token}`;
  }
  const f = opts.fetch ?? ((u, init) => fetch(u, init));
  try {
    const res = await f(`${base}/v1/models`, {
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return [];
    }
    const j = (await res.json()) as { data?: unknown; models?: unknown };
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
    const ids: string[] = [];
    for (const m of list) {
      const id =
        (m as { id?: unknown; model?: unknown; name?: unknown })?.id ?? (m as { model?: unknown })?.model;
      if (typeof id === 'string' && id.trim() && id.length <= 200 && !ids.includes(id.trim()))
        ids.push(id.trim());
    }
    return ids;
  } catch {
    return [];
  }
}

/** Never shows a key: for printing an error from a gateway call. */
export const safeMessage = (err: unknown): string =>
  redact(err instanceof Error ? err.message : String(err)).slice(0, 300);

export const OVERRIDE_REQUEST_FILE = 'model-override-request.json';

export interface OverrideRequest {
  override: WorkstationModelOverride;
  requestId: string;
  sentAt?: string;
}

/** Writes the request the running runner sends once as `workstation.override.local`. Ids only, no secret; mode 0600. */
export function writeOverrideRequest(dir: string, override: WorkstationModelOverride): OverrideRequest {
  const parsed = WorkstationModelOverrideSchema.parse(override);
  const req: OverrideRequest = { override: parsed, requestId: randomUUID() };
  const file = join(dir, OVERRIDE_REQUEST_FILE);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(req, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return req;
}

/** The request still to send, or null (none, unreadable, or already sent). */
export function pendingOverrideRequest(dir: string): OverrideRequest | null {
  const file = join(dir, OVERRIDE_REQUEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as Partial<OverrideRequest>;
    if (j.sentAt || typeof j.requestId !== 'string' || !j.requestId || j.requestId.length > 64) return null;
    const o = WorkstationModelOverrideSchema.safeParse(j.override);
    return o.success ? { override: o.data, requestId: j.requestId } : null;
  } catch {
    return null;
  }
}

/** Marks the request sent: it is not sent again (the server ignores a repeat anyway). */
export function markOverrideRequestSent(dir: string, requestId: string, now: Date = new Date()): void {
  const file = join(dir, OVERRIDE_REQUEST_FILE);
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as OverrideRequest;
    if (j.requestId !== requestId) return;
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...j, sentAt: now.toISOString() }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // a lost mark only means the request is sent once more; the server ignores the repeat
  }
}
