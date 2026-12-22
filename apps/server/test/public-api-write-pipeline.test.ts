import {
  API_SCOPES,
  CARD_GOVERNANCE_FIELDS,
  NEVER_BY_KEY_CODES,
  type NeverByKeyCode,
  type PublicApiOperation,
} from '@aom/shared';
import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimIdempotency, finishIdempotency, sweepIdempotency } from '../src/api-keys/idempotency.ts';
import { registerWrite, type WriteHandler, withTestOperations } from '../src/routes/public-api-write.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { mintOrgKey } from './helpers/org-keys.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The /api/v1 write pipeline, with test operations registered through `registerWrite` in a server extension (no real
 * endpoint exists yet). The handlers are spies: "runs once" and "runs nothing" are counted on them.
 */

const ECHO: PublicApiOperation = {
  id: 'test.echo',
  method: 'POST',
  path: '/api/v1/cards/{card}/__echo',
  scope: 'cards:comment',
  rateClass: 'write',
  action: 'test.echo',
};
const OTHER: PublicApiOperation = { ...ECHO, id: 'test.other', path: '/api/v1/cards/{card}/__other' };
const SLOW: PublicApiOperation = { ...ECHO, id: 'test.slow', path: '/api/v1/cards/{card}/__slow' };
const FLAKY: PublicApiOperation = { ...ECHO, id: 'test.flaky', path: '/api/v1/cards/{card}/__flaky' };
const GOVERNED: PublicApiOperation = {
  ...ECHO,
  id: 'test.governed',
  path: '/api/v1/cards/{card}/__governed',
  never: { forbiddenFields: CARD_GOVERNANCE_FIELDS },
};
const neverOp = (code: NeverByKeyCode): PublicApiOperation => ({
  ...ECHO,
  id: `test.never.${code}`,
  path: `/api/v1/cards/{card}/__never_${code}`,
  never: { targetCodes: [code], where: 'in the app' },
});

let n = 0;
const echo = vi.fn<WriteHandler>(async ({ req, operator }) => ({
  status: 201,
  body: { n: ++n, card: (req.params as { card: string }).card, by: operator.id, got: req.body },
}));
let release: () => void = () => {};
const slow = vi.fn<WriteHandler>(
  () =>
    new Promise((resolve) => {
      release = () => resolve({ body: { done: true } });
    }),
);
let failNext = true;
const flaky = vi.fn<WriteHandler>(async () => {
  if (failNext) {
    failNext = false;
    throw new Error('boom');
  }
  return { body: { ok: true } };
});
/** Would change the database if it ever ran. */
const forbidden = vi.fn<WriteHandler>(async ({ ctx }) => {
  await ctx.store.append([
    {
      streamId: 'never-list-test',
      event: { type: 'NeverListTestRan', payload: {} },
      actor: { kind: 'system', id: null },
      scope: { orgId: null, projectId: null, audience: 'system' },
    } as never,
  ]);
  return { body: { ran: true } };
});

let w: World;
let restore: () => void = () => {};

beforeAll(async () => {
  restore = withTestOperations([ECHO, OTHER, SLOW, FLAKY, GOVERNED, ...NEVER_BY_KEY_CODES.map(neverOp)]);
  w = await createWorld({
    extensions: [
      {
        name: 'write-pipeline-test',
        routes: [
          (ctx) => async (app) => {
            registerWrite(app, ctx, 'test.echo', echo);
            registerWrite(app, ctx, 'test.other', echo);
            registerWrite(app, ctx, 'test.slow', slow);
            registerWrite(app, ctx, 'test.flaky', flaky);
            registerWrite(app, ctx, 'test.governed', forbidden);
            for (const code of NEVER_BY_KEY_CODES)
              registerWrite(app, ctx, `test.never.${code}`, forbidden, { classify: async () => code });
          },
        ],
      },
    ],
  });
});
afterAll(async () => {
  restore();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(() => {
  echo.mockClear();
  forbidden.mockClear();
});

const send = (
  secret: string,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  method: 'POST' | 'PATCH' = 'POST',
) =>
  w.t.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(body),
  });

const idem = (k: string) => ({ 'idempotency-key': k });
const count = async (sql: string, params: unknown[] = []) =>
  Number((await q(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]?.n);

describe('idempotency keys', () => {
  it('runs the command once for the same key and body and replays the identical response', async () => {
    const { key, secret } = await mintOrgKey(w, ['cards:comment']);
    const a = await send(secret, '/api/v1/cards/C1/__echo', { a: 1, b: { c: 2 } }, idem('same-1'));
    const b = await send(secret, '/api/v1/cards/C1/__echo', { b: { c: 2 }, a: 1 }, idem('same-1'));
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.payload).toBe(a.payload);
    expect(a.headers['idempotent-replayed']).toBeUndefined();
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(echo).toHaveBeenCalledTimes(1);
    const logs = await q(
      `SELECT status, code FROM org_api_log WHERE key_id=$1 AND operation='test.echo' ORDER BY id`,
      [key.id],
    );
    expect(logs).toEqual([
      { status: 201, code: null },
      { status: 201, code: 'idempotent_replay' },
    ]);
    const row = (await q('SELECT * FROM api_idempotency WHERE key_id=$1', [key.id]))[0];
    expect(row?.state).toBe('done');
    expect(row?.response_status).toBe(201);
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it('refuses the same key with a different body or route and runs nothing', async () => {
    const { secret } = await mintOrgKey(w, ['cards:comment']);
    expect((await send(secret, '/api/v1/cards/C1/__echo', { a: 1 }, idem('k2'))).statusCode).toBe(201);
    const diff = await send(secret, '/api/v1/cards/C1/__echo', { a: 2 }, idem('k2'));
    expect(diff.statusCode).toBe(422);
    expect(diff.json().error.code).toBe('idempotency_key_reused');
    const path = await send(secret, '/api/v1/cards/C2/__echo', { a: 1 }, idem('k2'));
    expect(path.statusCode).toBe(422);
    const route = await send(secret, '/api/v1/cards/C1/__other', { a: 1 }, idem('k2'));
    expect(route.statusCode).toBe(422);
    expect(echo).toHaveBeenCalledTimes(1);
  });

  it('never replays one key’s entry for another key', async () => {
    const one = await mintOrgKey(w, ['cards:comment']);
    const two = await mintOrgKey(w, ['cards:comment']);
    const a = await send(one.secret, '/api/v1/cards/C1/__echo', { x: 1 }, idem('shared'));
    const b = await send(two.secret, '/api/v1/cards/C1/__echo', { x: 1 }, idem('shared'));
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect(b.json().n).not.toBe(a.json().n);
    expect(echo).toHaveBeenCalledTimes(2);
  });

  it('requires the header and checks its format', async () => {
    const { key, secret } = await mintOrgKey(w, ['cards:comment']);
    const none = await send(secret, '/api/v1/cards/C1/__echo', { a: 1 });
    expect(none.statusCode).toBe(400);
    expect(none.json().error.code).toBe('idempotency_key_required');
    const bad = await send(secret, '/api/v1/cards/C1/__echo', { a: 1 }, idem('has space'));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('validation_error');
    expect(bad.json().error.details).toEqual({ field: 'Idempotency-Key' });
    expect(echo).not.toHaveBeenCalled();
    const logs = await q('SELECT code FROM org_api_log WHERE key_id=$1 ORDER BY id', [key.id]);
    expect(logs.map((r) => r.code)).toEqual(['idempotency_key_required', 'validation_error']);
  });

  it('answers 409 with Retry-After while the first request runs, then replays', async () => {
    const { secret } = await mintOrgKey(w, ['cards:comment']);
    const first = send(secret, '/api/v1/cards/C1/__slow', {}, idem('slow-1'));
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    const second = await send(secret, '/api/v1/cards/C1/__slow', {}, idem('slow-1'));
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('idempotency_in_progress');
    expect(second.headers['retry-after']).toBe('1');
    release();
    expect((await first).statusCode).toBe(200);
    const third = await send(secret, '/api/v1/cards/C1/__slow', {}, idem('slow-1'));
    expect(third.statusCode).toBe(200);
    expect(third.headers['idempotent-replayed']).toBe('true');
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('frees the key after a 5xx so a retry runs again', async () => {
    const { key, secret } = await mintOrgKey(w, ['cards:comment']);
    const a = await send(secret, '/api/v1/cards/C1/__flaky', {}, idem('flaky-1'));
    expect(a.statusCode).toBe(500);
    expect(await count('api_idempotency WHERE key_id=$1', [key.id])).toBe(0);
    const b = await send(secret, '/api/v1/cards/C1/__flaky', {}, idem('flaky-1'));
    expect(b.statusCode).toBe(200);
    expect(flaky).toHaveBeenCalledTimes(2);
  });

  it('refuses a key without the scope before anything is claimed', async () => {
    const { key, secret } = await mintOrgKey(w, ['board:read']);
    const r = await send(secret, '/api/v1/cards/C1/__echo', { a: 1 }, idem('scope-1'));
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('insufficient_scope');
    expect(echo).not.toHaveBeenCalled();
    expect(await count('api_idempotency WHERE key_id=$1', [key.id])).toBe(0);
  });

  it('does not count replays against the write rate limit', async () => {
    const { key, secret } = await mintOrgKey(w, ['cards:comment']);
    for (let i = 0; i < 29; i++)
      expect((await send(secret, '/api/v1/cards/C1/__echo', { i }, idem(`rate-${i}`))).statusCode).toBe(201);
    for (let i = 0; i < 5; i++)
      expect((await send(secret, '/api/v1/cards/C1/__echo', { i: 0 }, idem('rate-0'))).statusCode).toBe(201);
    expect((await send(secret, '/api/v1/cards/C1/__echo', { i: 29 }, idem('rate-29'))).statusCode).toBe(201);
    expect((await send(secret, '/api/v1/cards/C1/__echo', { i: 30 }, idem('rate-30'))).statusCode).toBe(429);
    expect(await count(`org_api_log WHERE key_id=$1 AND code='idempotent_replay'`, [key.id])).toBe(5);
  });
});

describe('the never-list', () => {
  const BYPASSES: Array<{ name: string; headers?: Record<string, string>; query?: string }> = [
    { name: 'plain' },
    { name: 'override headers', headers: { 'x-never-list': 'off', 'x-override': 'true', 'x-owner': 'true' } },
    { name: 'query parameters', query: '?never=off&force=true&override=1&bypassNever=true' },
  ];

  it.each(NEVER_BY_KEY_CODES)(
    '%s is refused with never_by_key and changes nothing, whatever the request or scopes',
    async (code) => {
      const all = await mintOrgKey(w, [...API_SCOPES]);
      const plain = await mintOrgKey(w, ['cards:comment']);
      for (const k of [plain, all])
        for (const b of BYPASSES) {
          const before = {
            events: await count('events'),
            idem: await count('api_idempotency'),
            logs: await count('org_api_log WHERE key_id=$1', [k.key.id]),
          };
          const r = await send(
            k.secret,
            `/api/v1/cards/C1/__never_${code}${b.query ?? ''}`,
            { bypassNever: true, owner: true },
            { ...idem(`never-${code}`), ...(b.headers ?? {}) },
          );
          expect(r.statusCode, b.name).toBe(403);
          expect(r.json().error).toMatchObject({ code: 'never_by_key', details: { reason: code } });
          expect(r.json().error.message).toMatch(/^Only the owner can do this, in Guildwise/);
          expect(await count('events')).toBe(before.events);
          expect(await count('api_idempotency')).toBe(before.idem);
          const logs = await q(
            'SELECT status, code FROM org_api_log WHERE key_id=$1 ORDER BY id DESC LIMIT 1',
            [k.key.id],
          );
          expect(await count('org_api_log WHERE key_id=$1', [k.key.id])).toBe(before.logs + 1);
          expect(logs[0]).toEqual({ status: 403, code: 'never_by_key' });
        }
      expect(forbidden).not.toHaveBeenCalled();
    },
  );

  it.each(Object.keys(CARD_GOVERNANCE_FIELDS))('the governance field %s is refused', async (field) => {
    const { secret } = await mintOrgKey(w, [...API_SCOPES]);
    const before = await count('events');
    const r = await send(secret, '/api/v1/cards/C1/__governed', { [field]: 'x' }, idem(`gov-${field}`));
    expect(r.statusCode).toBe(403);
    expect(r.json().error.details).toEqual({ reason: CARD_GOVERNANCE_FIELDS[field] });
    expect(await count('events')).toBe(before);
    expect(forbidden).not.toHaveBeenCalled();
  });

  it('a passkey field is refused with passkey_not_accepted', async () => {
    const { secret } = await mintOrgKey(w, ['cards:comment']);
    const r = await send(secret, '/api/v1/cards/C1/__echo', { answer: { passkey: 'x' } }, idem('pk'));
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('passkey_not_accepted');
    expect(echo).not.toHaveBeenCalled();
  });
});

describe('the idempotency store', () => {
  const req = () => ({}) as FastifyRequest;

  it('does not keep a response that carries a secret', async () => {
    const { key } = await mintOrgKey(w, ['cards:comment']);
    const ctx = w.t.app.ctx;
    const r = req();
    await claimIdempotency(ctx, r, key.id, 'sec', 'h');
    await finishIdempotency(ctx, r, 201, `{"secret":"gwo_${'a'.repeat(43)}"}`);
    expect(await count('api_idempotency WHERE key_id=$1', [key.id])).toBe(0);
  });

  it('treats an expired row as absent and the sweep deletes it', async () => {
    const { key } = await mintOrgKey(w, ['cards:comment']);
    const ctx = w.t.app.ctx;
    const r1 = req();
    expect(await claimIdempotency(ctx, r1, key.id, 'exp', 'h1')).toEqual({ kind: 'run' });
    await finishIdempotency(ctx, r1, 201, '{"a":1}');
    expect(await claimIdempotency(ctx, req(), key.id, 'exp', 'h1')).toEqual({
      kind: 'replay',
      status: 201,
      body: '{"a":1}',
    });
    await expect(claimIdempotency(ctx, req(), key.id, 'exp', 'h2')).rejects.toMatchObject({
      code: 'idempotency_key_reused',
    });
    // an unfinished claim is never taken over
    expect(await claimIdempotency(ctx, req(), key.id, 'stuck', 'h1')).toEqual({ kind: 'run' });
    await expect(claimIdempotency(ctx, req(), key.id, 'stuck', 'h1')).rejects.toMatchObject({
      code: 'idempotency_in_progress',
    });
    w.t.clock.advance(24 * 3600_000 + 1000);
    expect(await claimIdempotency(ctx, req(), key.id, 'exp', 'h2')).toEqual({ kind: 'run' });
    expect(await claimIdempotency(ctx, req(), key.id, 'stuck', 'h3')).toEqual({ kind: 'run' });
    w.t.clock.advance(24 * 3600_000 + 1000);
    expect(await sweepIdempotency(ctx)).toBeGreaterThanOrEqual(2);
    expect(await count('api_idempotency WHERE key_id=$1', [key.id])).toBe(0);
  });
});
