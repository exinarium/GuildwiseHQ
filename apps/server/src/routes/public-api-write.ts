import {
  API_SCOPES,
  DENIED_ACTIONS,
  IDEMPOTENT_REPLAYED_HEADER,
  isNeverByKeyCode,
  NEVER_BY_KEY_MESSAGE,
  type NeverByKeyCode,
  PUBLIC_API_ERROR,
  PUBLIC_API_OPERATIONS,
  PUBLIC_API_SEGMENTS,
  PUBLIC_API_WRITE_METHODS,
  type PublicApiOperation,
  toRouterPath,
} from '@aom/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import {
  claimIdempotency,
  finishIdempotency,
  idempotencyKeyOf,
  requestHash,
} from '../api-keys/idempotency.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { operatorOf } from '../commands/org-key-actions.ts';
import {
  authenticateOrgKey,
  logOrgApiRequest,
  markOrgApiCode,
  type OrgKeyAuth,
} from '../commands/org-keys.ts';
import type { Ctx } from '../context.ts';
import { HttpError } from '../errors.ts';
import { typed } from './util.ts';

/**
 * The write pipeline of the public API (`/api/v1`, API-1 sections 3.4, 5.1 and 7.3). Every write route is registered
 * through `registerWrite`, which fixes the order: key check (scope, rate limit, audit row) -> never-list (declared
 * action, forbidden body fields, a `passkey` field, the route's target classifier) -> idempotency claim -> the key's
 * operator user -> the handler, which calls an existing server command. Nothing in a request (header, query
 * parameter, body flag, key scope) can skip a step, and there is no option to.
 */

export class WriteRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WriteRouteError';
  }
}

/** Marker on the route config; only `registerWrite` sets it, the `/api/v1` write guard looks for it. */
export const PUBLIC_API_WRITE_MARK = 'publicApiWrite';

export interface WriteArgs {
  ctx: Ctx;
  req: FastifyRequest;
  key: OrgKeyAuth;
}

/** Decides from stored rows (never from a request flag) whether the target is on the never-list. */
export type Classifier = (args: WriteArgs) => Promise<NeverByKeyCode | null> | NeverByKeyCode | null;

export interface WriteResult {
  status?: number;
  body: unknown;
  location?: string;
}

export type WriteHandler = (args: WriteArgs & { operator: AuthSession['user'] }) => Promise<WriteResult>;

export interface RegisterWriteOpts {
  classify?: Classifier;
  schema?: { params?: ZodType; body?: ZodType; querystring?: ZodType };
}

const OP_KEYS = new Set(['id', 'method', 'path', 'scope', 'rateClass', 'action', 'never']);
const NEVER_KEYS = new Set(['forbiddenFields', 'targetCodes', 'where']);
const OPTS_KEYS = new Set(['classify', 'schema']);

let testOperations: Record<string, PublicApiOperation> | null = null;

/**
 * Test only: adds operations to the table for the routes a test registers. An operation with a denied action is
 * refused here too. Returns the function that removes them again.
 */
export function withTestOperations(ops: PublicApiOperation[]): () => void {
  for (const op of ops)
    if (op.action && DENIED_ACTIONS[op.action])
      throw new WriteRouteError(`operation ${op.id}: action ${op.action} is on the never-list`);
  const prev = testOperations;
  testOperations = { ...(prev ?? {}), ...Object.fromEntries(ops.map((o) => [o.id, o])) };
  return () => {
    testOperations = prev;
  };
}

/** `METHOD /router/path` of every row (and the test rows), for the registration guard. */
export function operationRoutes(): Set<string> {
  return new Set(
    [...Object.values(PUBLIC_API_OPERATIONS), ...Object.values(testOperations ?? {})].map(
      (o) => `${o.method} ${toRouterPath(o.path)}`,
    ),
  );
}

function operationOf(opId: string): PublicApiOperation | undefined {
  return PUBLIC_API_OPERATIONS[opId] ?? testOperations?.[opId];
}

/** Checks a write operation at registration time; a route that fails cannot exist. */
export function assertWriteOperation(op: PublicApiOperation | undefined, opts: RegisterWriteOpts = {}): void {
  if (!op) throw new WriteRouteError('unknown operation: a write route needs a row in PUBLIC_API_OPERATIONS');
  const where = `operation ${op.id}`;
  for (const k of Object.keys(op))
    if (!OP_KEYS.has(k)) throw new WriteRouteError(`${where}: unknown property ${k}`);
  for (const k of Object.keys(op.never ?? {}))
    if (!NEVER_KEYS.has(k)) throw new WriteRouteError(`${where}: unknown never property ${k}`);
  for (const k of Object.keys(opts))
    if (!OPTS_KEYS.has(k)) throw new WriteRouteError(`${where}: unknown option ${k}`);
  if (!PUBLIC_API_WRITE_METHODS.has(op.method))
    throw new WriteRouteError(`${where}: ${op.method} is not a write`);
  if (op.rateClass !== 'write') throw new WriteRouteError(`${where}: a write counts in the write rate class`);
  if (typeof op.action !== 'string' || op.action.trim() === '')
    throw new WriteRouteError(`${where}: a write route must declare an action`);
  if (DENIED_ACTIONS[op.action])
    throw new WriteRouteError(
      `${where}: action ${op.action} is on the never-list (${DENIED_ACTIONS[op.action]})`,
    );
  if (!op.scope || !(API_SCOPES as readonly string[]).includes(op.scope))
    throw new WriteRouteError(`${where}: a write route must name a known scope`);
  const seg = /^\/api\/v1\/([^/]+)/.exec(op.path)?.[1];
  if (!seg || !(PUBLIC_API_SEGMENTS as readonly string[]).includes(seg))
    throw new WriteRouteError(`${where}: ${op.path} is not under an /api/v1 segment of the public API`);
  for (const [field, code] of Object.entries(op.never?.forbiddenFields ?? {}))
    if (!isNeverByKeyCode(code))
      throw new WriteRouteError(`${where}: field ${field} names unknown code ${code}`);
  const targets = op.never?.targetCodes ?? [];
  for (const code of targets)
    if (!isNeverByKeyCode(code)) throw new WriteRouteError(`${where}: unknown never-list code ${code}`);
  if (targets.length > 0 && typeof opts.classify !== 'function')
    throw new WriteRouteError(`${where}: declares target codes, so it needs a classify function`);
  if (targets.length === 0 && opts.classify)
    throw new WriteRouteError(`${where}: a classify function needs declared target codes`);
}

/** The 403 `never_by_key` refusal. */
export function neverByKey(code: NeverByKeyCode, where?: string): HttpError {
  return new HttpError(
    403,
    PUBLIC_API_ERROR.neverByKey,
    where ? `${NEVER_BY_KEY_MESSAGE[code]}, ${where}` : NEVER_BY_KEY_MESSAGE[code],
    { reason: code },
  );
}

function hasPasskeyField(v: unknown, depth = 0): boolean {
  if (depth > 32 || v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some((x) => hasPasskeyField(x, depth + 1));
  return Object.entries(v).some(([k, x]) => k.toLowerCase() === 'passkey' || hasPasskeyField(x, depth + 1));
}

/** The checks that need no stored row. They read the operation and the body only, never a flag of the request. */
export function runStaticNeverChecks(op: PublicApiOperation, body: unknown): void {
  const denied = op.action ? DENIED_ACTIONS[op.action] : undefined;
  if (denied) throw neverByKey(denied, op.never?.where);
  if (body && typeof body === 'object' && !Array.isArray(body))
    for (const [field, code] of Object.entries(op.never?.forbiddenFields ?? {}))
      if (Object.hasOwn(body, field)) throw neverByKey(code, op.never?.where);
  if (hasPasskeyField(body))
    throw new HttpError(400, PUBLIC_API_ERROR.passkeyNotAccepted, 'a key never answers a passkey challenge');
}

function sendReplay(reply: FastifyReply, status: number, body: string) {
  void reply.code(status);
  void reply.header(IDEMPOTENT_REPLAYED_HEADER.toLowerCase(), 'true');
  void reply.header('content-type', 'application/json; charset=utf-8');
  return reply.send(body);
}

/** Registers one `/api/v1` write. Throws `WriteRouteError` (so `createApp` fails) when the operation is not sound. */
export function registerWrite(
  fastify: FastifyInstance,
  ctx: Ctx,
  opId: string,
  handler: WriteHandler,
  opts: RegisterWriteOpts = {},
): void {
  const op = operationOf(opId);
  assertWriteOperation(op, opts);
  const o = op as PublicApiOperation;
  const url = toRouterPath(o.path);
  typed(fastify).route({
    method: o.method,
    url,
    ...(opts.schema ? { schema: opts.schema } : {}),
    config: { [PUBLIC_API_WRITE_MARK]: { opId: o.id, action: o.action, scope: o.scope } },
    // On the route, not the plugin: a plugin-level hook does not reach routes registered in another plugin.
    onSend: async (req, reply, payload) => {
      await finishIdempotency(ctx, req, reply.statusCode, payload);
      await logOrgApiRequest(ctx, req, reply.statusCode);
      return payload;
    },
    handler: async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply, {
        operation: o.id,
        scope: o.scope,
        rateClass: 'write',
      });
      try {
        runStaticNeverChecks(o, req.body);
        const reason = opts.classify ? await opts.classify({ ctx, req, key }) : null;
        if (reason) throw neverByKey(reason, o.never?.where);
        const idemKey = idempotencyKeyOf(req);
        const claim = await claimIdempotency(
          ctx,
          req,
          key.keyId,
          idemKey,
          requestHash(o.method, url, req.params, req.body),
        );
        if (claim.kind === 'replay') {
          markOrgApiCode(req, PUBLIC_API_ERROR.idempotentReplay);
          return sendReplay(reply, claim.status, claim.body);
        }
        const operator = await operatorOf(ctx, key);
        const out = await handler({ ctx, req, key, operator });
        if (out.location) void reply.header('location', out.location);
        void reply.code(out.status ?? 200);
        return out.body;
      } catch (e) {
        if (e instanceof HttpError) {
          markOrgApiCode(req, e.code);
          if (e.code === PUBLIC_API_ERROR.idempotencyInProgress) void reply.header('retry-after', '1');
        }
        throw e;
      }
    },
  });
}
