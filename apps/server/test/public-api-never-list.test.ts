import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CARD_GOVERNANCE_FIELDS,
  DENIED_ACTIONS,
  NEVER_BY_KEY_CODES,
  PUBLIC_API_OPERATIONS,
  type PublicApiOperation,
} from '@aom/shared';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { describe, expect, it } from 'vitest';
import { canonicalJson, requestHash, storesResponse } from '../src/api-keys/idempotency.ts';
import type { Ctx } from '../src/context.ts';
import { HttpError } from '../src/errors.ts';
import {
  BLOG_V1_WRITE_ROUTES,
  checkApiV1Route,
  guardApiV1Writes,
  KEY_WRITES_PENDING_PIPELINE,
} from '../src/routes/public-api-guard.ts';
import {
  assertWriteOperation,
  neverByKey,
  registerWrite,
  runStaticNeverChecks,
  WriteRouteError,
  withTestOperations,
} from '../src/routes/public-api-write.ts';

const op = (o: Partial<PublicApiOperation> = {}): PublicApiOperation => ({
  id: 'test.op',
  method: 'POST',
  path: '/api/v1/cards/{card}/thing',
  scope: 'cards:write',
  rateClass: 'write',
  action: 'cards.thing',
  ...o,
});

const refusal = (f: () => unknown): HttpError => {
  try {
    f();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error('not refused');
};

describe('registering a write', () => {
  it('accepts a sound operation', () => {
    expect(() => assertWriteOperation(op())).not.toThrow();
    expect(() =>
      assertWriteOperation(op({ never: { targetCodes: ['owner_reserved'] } }), { classify: () => null }),
    ).not.toThrow();
  });

  it.each([
    ['no row in the table', undefined, {}],
    ['no action', op({ action: undefined }), {}],
    ['an empty action', op({ action: '  ' }), {}],
    ['a denied action', op({ action: 'delivery.recipe.approve' }), {}],
    ['a production action', op({ action: 'deploy.release' }), {}],
    ['a key-management action', op({ action: 'keys.create' }), {}],
    ['no scope', op({ scope: null }), {}],
    ['an unknown scope', op({ scope: 'admin' as never }), {}],
    ['a read method', op({ method: 'GET' }), {}],
    ['a read rate class', op({ rateClass: 'read' }), {}],
    ['a Blog path', op({ path: '/api/v1/blog/posts/x' }), {}],
    ['a social path', op({ path: '/api/v1/social/x' }), {}],
    ['an unknown first segment', op({ path: '/api/v1/admin/x' }), {}],
    ['target codes without classify', op({ never: { targetCodes: ['production'] } }), {}],
    ['classify without target codes', op(), { classify: () => null }],
    ['an unknown target code', op({ never: { targetCodes: ['nope' as never] } }), { classify: () => null }],
    ['an unknown option (bypassNever)', op(), { bypassNever: true }],
    ['an unknown never property (disabled)', op({ never: { disabled: true } as never }), {}],
    ['an unknown operation property', { ...op(), skipNever: true } as never, {}],
  ])('fails with %s', (_name, o, opts) => {
    expect(() => assertWriteOperation(o as PublicApiOperation | undefined, opts as never)).toThrow(
      WriteRouteError,
    );
  });

  it('refuses a test operation with a denied action', () => {
    expect(() => withTestOperations([op({ action: 'ceo.corrections' })])).toThrow(WriteRouteError);
  });

  it('refuses registerWrite with an unknown operation or a bypass option', () => {
    const app = Fastify();
    const ctx = {} as Ctx;
    expect(() => registerWrite(app, ctx, 'no.such.op', async () => ({ body: {} }))).toThrow(WriteRouteError);
    const restore = withTestOperations([op({ id: 'test.bypass' })]);
    try {
      expect(() =>
        registerWrite(app, ctx, 'test.bypass', async () => ({ body: {} }), { bypassNever: true } as never),
      ).toThrow(WriteRouteError);
    } finally {
      restore();
    }
  });

  it('every write row of the operations table declares an action', () => {
    for (const o of Object.values(PUBLIC_API_OPERATIONS))
      if (o.method !== 'GET')
        expect(() =>
          assertWriteOperation(o, o.never?.targetCodes?.length ? { classify: () => null } : {}),
        ).not.toThrow();
  });

  it('the Desk writes declare the Desk target codes; the backlog writes declare no never-list item', () => {
    for (const id of ['desk.answer', 'desk.resolve', 'desk.dismiss']) {
      const o = PUBLIC_API_OPERATIONS[id];
      expect(o?.never?.targetCodes).toEqual([
        'owner_reserved',
        'involvement_owner',
        'recipe_approval',
        'security_approval',
        'passkey_level',
        'plan_approval',
        'budget_extension',
      ]);
      expect(o?.scope).toBe('desk:answer:environment');
    }
    for (const id of ['backlog.add', 'backlog.edit', 'backlog.drop']) {
      const o = PUBLIC_API_OPERATIONS[id];
      expect(o?.scope).toBe('backlog:write');
      expect(o?.never).toBeUndefined();
      expect(() => assertWriteOperation(o)).not.toThrow();
    }
    expect(Object.values(KEY_WRITES_PENDING_PIPELINE)).not.toContain('API-4c');
  });
});

describe('the /api/v1 write guard', () => {
  it('pins the allow-lists (they may only shrink)', () => {
    expect([...BLOG_V1_WRITE_ROUTES]).toEqual([
      'POST /api/v1/blog/posts',
      'PATCH /api/v1/blog/posts/:slug',
      'POST /api/v1/blog/posts/:slug/publish',
      'POST /api/v1/blog/posts/:slug/share',
    ]);
    expect({ ...KEY_WRITES_PENDING_PIPELINE }).toEqual({});
    expect(Object.isFrozen(BLOG_V1_WRITE_ROUTES)).toBe(true);
    expect(Object.isFrozen(KEY_WRITES_PENDING_PIPELINE)).toBe(true);
  });

  it('lets reads, other prefixes, allow-listed and pipeline routes through', () => {
    expect(() => checkApiV1Route({ method: 'GET', url: '/api/v1/cards/:card' })).not.toThrow();
    expect(() => checkApiV1Route({ method: 'GET', url: '/api/v1/blog/posts' })).not.toThrow();
    expect(() => checkApiV1Route({ method: 'POST', url: '/api/cards' })).not.toThrow();
    expect(() => checkApiV1Route({ method: 'POST', url: '/api/v1/blog/posts' })).not.toThrow();
    expect(() => checkApiV1Route({ method: 'POST', url: '/api/v1/cards/:card/comments' })).toThrow(
      WriteRouteError,
    );
    expect(() => checkApiV1Route({ method: 'POST', url: '/api/v1/desk/:itemId/answer' })).toThrow(
      WriteRouteError,
    );
    expect(() =>
      checkApiV1Route({
        method: 'POST',
        url: '/api/v1/cards/x',
        config: { publicApiWrite: { opId: 'x' } } as never,
      }),
    ).not.toThrow();
  });

  it('refuses a key route with no row in PUBLIC_API_OPERATIONS, also a read', () => {
    expect(() => checkApiV1Route({ method: 'GET', url: '/api/v1/nope' })).toThrow(
      'GET /api/v1/nope has no row in PUBLIC_API_OPERATIONS',
    );
    expect(() => checkApiV1Route({ method: 'HEAD', url: '/api/v1/events' })).not.toThrow();
    expect(() => checkApiV1Route({ method: 'GET', url: '/api/v1/webhooks/:id/deliveries' })).not.toThrow();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses a hand-written %s under /api/v1', (method) => {
    expect(() => checkApiV1Route({ method, url: '/api/v1/cards/x' })).toThrow(WriteRouteError);
    expect(() => checkApiV1Route({ method: ['GET', method], url: '/api/v1/cards/x' } as never)).toThrow(
      WriteRouteError,
    );
  });

  it('makes app start-up fail for a write registered without the helper, also in a late plugin', async () => {
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    guardApiV1Writes(app);
    await expect(
      app.register(async (p) => {
        p.post('/api/v1/cards/raw', async () => ({ ok: true }));
      }),
    ).rejects.toThrow(/must be registered with registerWrite/);
  });
});

describe('static never-list checks', () => {
  it('refuses a denied action at request time too', () => {
    const e = refusal(() => runStaticNeverChecks(op({ action: 'deploy.rollback' }), {}));
    expect(e.status).toBe(403);
    expect(e.code).toBe('never_by_key');
    expect(e.details).toEqual({ reason: 'production' });
  });

  it.each(Object.entries(CARD_GOVERNANCE_FIELDS))('refuses the governance field %s', (field, code) => {
    const e = refusal(() =>
      runStaticNeverChecks(op({ never: { forbiddenFields: CARD_GOVERNANCE_FIELDS } }), { [field]: null }),
    );
    expect(e.code).toBe('never_by_key');
    expect(e.details).toEqual({ reason: code });
  });

  it('refuses a passkey field anywhere in the body', () => {
    for (const body of [{ passkey: {} }, { a: { b: [{ PassKey: 'x' }] } }]) {
      const e = refusal(() => runStaticNeverChecks(op(), body));
      expect(e.status).toBe(400);
      expect(e.code).toBe('passkey_not_accepted');
    }
    expect(() => runStaticNeverChecks(op(), { title: 'fine' })).not.toThrow();
  });

  it('builds the refusal with the code and where', () => {
    for (const code of NEVER_BY_KEY_CODES) {
      const e = neverByKey(code, 'on the Desk');
      expect(e.status).toBe(403);
      expect(e.details).toEqual({ reason: code });
      expect(e.message).toMatch(/^Only the owner can do this, in Guildwise.*, on the Desk$/);
    }
    expect(Object.keys(DENIED_ACTIONS).length).toBeGreaterThan(0);
  });
});

describe('idempotency hashing', () => {
  it('hashes key order the same and other requests differently', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }] })).toBe('{"a":[{"c":null,"d":2}],"b":1}');
    const h = requestHash('POST', '/api/v1/cards/:card', { card: 'X' }, { a: 1, b: 2 });
    expect(requestHash('post', '/api/v1/cards/:card', { card: 'X' }, { b: 2, a: 1 })).toBe(h);
    expect(requestHash('POST', '/api/v1/cards/:card', { card: 'Y' }, { a: 1, b: 2 })).not.toBe(h);
    expect(requestHash('POST', '/api/v1/cards/:card/x', { card: 'X' }, { a: 1, b: 2 })).not.toBe(h);
    expect(requestHash('POST', '/api/v1/cards/:card', { card: 'X' }, { a: 1, b: 3 })).not.toBe(h);
  });

  it('keeps 2xx and 4xx except 401, 429 and 409 in progress', () => {
    expect(storesResponse(201, '{}')).toBe(true);
    expect(storesResponse(404, '{}')).toBe(true);
    expect(storesResponse(422, '{}')).toBe(true);
    expect(storesResponse(409, '{"error":{"code":"concurrency_conflict"}}')).toBe(true);
    expect(storesResponse(409, '{"error":{"code":"idempotency_in_progress"}}')).toBe(false);
    expect(storesResponse(401, '{}')).toBe(false);
    expect(storesResponse(429, '{}')).toBe(false);
    expect(storesResponse(500, '{}')).toBe(false);
  });
});

describe('write handlers call commands only', () => {
  it('the pipeline module never writes to the database itself', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../src/routes/public-api-write.ts', import.meta.url)),
      'utf8',
    );
    for (const banned of [
      /ctx\.pool/,
      /(^|[^.\w])exec\(/m,
      /(^|[^.\w])one\(/m,
      /(^|[^.\w])rows\(/m,
      /store\.append/,
    ])
      expect(banned.test(src), String(banned)).toBe(false);
  });
});
