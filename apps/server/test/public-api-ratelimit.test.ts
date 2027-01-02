import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;

beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const mint = async (scopes: string[]) => {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name: `rl-${randomUUID().slice(0, 8)}`, scopes, projectIds: [w.projectId] },
  });
  expect(r.status).toBe(201);
  return r.body as { key: { id: string }; secret: string };
};
const call = (secret: string, method: string, url: string, body?: unknown) =>
  w.t.req(method, url, {
    headers: { authorization: `Bearer ${secret}`, 'idempotency-key': `rl-${randomUUID()}` },
    ...(body ? { body } : {}),
  });

/** Fills a key's window with successful log rows, so the next call is the 429. */
const fill = (keyId: string, rateClass: 'read' | 'write', n: number) =>
  q(
    `INSERT INTO org_api_log (key_id, org_id, at, method, route, operation, rate_class, status, ip)
     SELECT k.id, k.org_id, now(), 'GET', '/x', 'x', $2, 200, '127.0.0.1' FROM org_api_keys k, generate_series(1, $3) WHERE k.id=$1`,
    [keyId, rateClass, n],
  );

describe('RateLimit headers', () => {
  it('a successful read carries the same RateLimit headers as the 429, counting this request', async () => {
    const { key, secret } = await mint(['projects:read']);
    const first = await call(secret, 'GET', '/api/v1/projects');
    expect(first.status).toBe(200);
    expect(first.headers['ratelimit-limit']).toBe('120');
    expect(first.headers['ratelimit-remaining']).toBe('119');
    const second = await call(secret, 'GET', '/api/v1/projects');
    expect(second.headers['ratelimit-remaining']).toBe('118');

    await fill(key.id, 'read', 118);
    const over = await call(secret, 'GET', '/api/v1/projects');
    expect(over.status).toBe(429);
    expect(over.headers['ratelimit-limit']).toBe('120');
    expect(over.headers['ratelimit-remaining']).toBe('0');
    expect(Object.keys(first.headers).filter((h) => h.startsWith('ratelimit-'))).toEqual(
      Object.keys(over.headers).filter((h) => h.startsWith('ratelimit-')),
    );
  });

  it('a successful write reports the write window nearest its limit', async () => {
    const { key, secret } = await mint(['backlog:write']);
    const r = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, {
      title: 'Rate limited?',
    });
    expect(r.status).toBe(201);
    expect(r.headers['ratelimit-limit']).toBe('30');
    expect(r.headers['ratelimit-remaining']).toBe('29');

    // Many writes an hour ago: the hourly window is now the tighter one.
    await q(
      `INSERT INTO org_api_log (key_id, org_id, at, method, route, operation, rate_class, status, ip)
       SELECT k.id, k.org_id, now() - interval '30 minutes', 'POST', '/x', 'x', 'write', 201, '127.0.0.1'
         FROM org_api_keys k, generate_series(1, 490) WHERE k.id=$1`,
      [key.id],
    );
    const tight = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'Again' });
    expect(tight.status).toBe(201);
    expect(tight.headers['ratelimit-limit']).toBe('500');
    expect(tight.headers['ratelimit-remaining']).toBe('8');

    await fill(key.id, 'write', 28);
    const over = await call(secret, 'POST', `/api/v1/projects/${w.projectId}/backlog`, { title: 'Too many' });
    expect(over.status).toBe(429);
    expect(over.headers['ratelimit-limit']).toBe('30');
    expect(over.headers['ratelimit-remaining']).toBe('0');
  });
});
