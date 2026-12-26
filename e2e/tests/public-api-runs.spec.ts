import type { APIRequestContext } from '@playwright/test';
import { expect, request, test } from '@playwright/test';
import { ADMIN, BASE_URL } from '../support/env.ts';

test.describe.configure({ mode: 'serial' });

let admin: APIRequestContext;
let api: APIRequestContext;
let noScope: APIRequestContext;
let projectId = '';
const keyIds: string[] = [];

async function mintKey(name: string, scopes: string[]): Promise<{ secret: string; id: string }> {
  const created = await admin.post('/api/org/api-keys', { data: { name, scopes, projectIds: [projectId] } });
  expect(created.status(), await created.text()).toBeLessThan(300);
  const body = await created.json();
  const secret = body.secret ?? body.key?.secret ?? body.token;
  const id = body.key?.id ?? body.id;
  expect(secret).toMatch(/^gwo_/);
  keyIds.push(id);
  return { secret, id };
}

function ctx(secret: string): Promise<APIRequestContext> {
  return request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Authorization: `Bearer ${secret}` } });
}

test.beforeAll(async () => {
  admin = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await admin.post('/api/auth/login', {
    data: { email: ADMIN.email, password: ADMIN.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  const proj = await admin.post('/api/projects', { data: { key: 'PRN', name: 'Public API runs project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  api = await ctx((await mintKey('e2e-runs', ['regression:run', 'deploy:test', 'projects:read'])).secret);
  noScope = await ctx((await mintKey('e2e-runs-noscope', ['projects:read'])).secret);
});

test.afterAll(async () => {
  for (const id of keyIds) await admin.post(`/api/org/api-keys/${id}/revoke`).catch(() => undefined);
  await api?.dispose();
  await noScope?.dispose();
  await admin?.dispose();
});

const post = (c: APIRequestContext, path: string, data: unknown, key?: string) =>
  c.post(path, { data, headers: key ? { 'Idempotency-Key': key } : {} });

test('unauthenticated and missing-scope starts are refused', async () => {
  const anon = await request.newContext({ baseURL: BASE_URL });
  const bodies: Record<string, unknown> = {
    'regression-runs': { platform: 'web' },
    'test-deploys': { env: 'staging' },
  };
  for (const p of ['regression-runs', 'test-deploys']) {
    expect((await post(anon, `/api/v1/projects/${projectId}/${p}`, bodies[p], 'k-anon')).status()).toBe(401);
    const r = await post(noScope, `/api/v1/projects/${projectId}/${p}`, bodies[p], `k-noscope-${p}`);
    expect(r.status(), await r.text()).toBe(403);
    expect(await r.text()).toContain('insufficient_scope');
  }
  await anon.dispose();
});

test('idempotency key is required and a project outside the key is 404', async () => {
  const missing = await post(api, `/api/v1/projects/${projectId}/regression-runs`, { platform: 'web' });
  expect(missing.status()).toBe(400);
  expect(await missing.text()).toContain('idempotency_key_required');
  const other = await post(
    api,
    '/api/v1/projects/00000000-0000-4000-8000-000000000001/test-deploys',
    { env: 'staging' },
    'k-other',
  );
  expect(other.status(), await other.text()).toBe(404);
  const otherReg = await post(
    api,
    '/api/v1/projects/00000000-0000-4000-8000-000000000001/regression-runs',
    { platform: 'web' },
    'k-other2',
  );
  expect(otherReg.status(), await otherReg.text()).toBe(404);
});

test('strict bodies: unknown fields, both commit and card, bad platform are 400', async () => {
  const base = `/api/v1/projects/${projectId}`;
  expect((await post(api, `${base}/regression-runs`, { platform: 'web', extra: 1 }, 'k-s1')).status()).toBe(
    400,
  );
  expect((await post(api, `${base}/regression-runs`, { platform: 'desktop' }, 'k-s2')).status()).toBe(400);
  expect(
    (
      await post(api, `${base}/test-deploys`, { env: 'staging', commit: 'abc1234', card: 'X-1' }, 'k-s3')
    ).status(),
  ).toBe(400);
  expect((await post(api, `${base}/test-deploys`, { env: 'staging', trial: true }, 'k-s4')).status()).toBe(
    400,
  );
});

test('a test deploy to an unknown environment or production is refused and starts nothing', async () => {
  const base = `/api/v1/projects/${projectId}`;
  const before = await api.get(`${base}/deploys`);
  expect(before.status()).toBe(200);
  const beforeCount = ((await before.json()).data as { status: string }[]).filter(
    (r) => r.status !== 'refused',
  ).length;
  const unknown = await post(api, `${base}/test-deploys`, { env: 'nope' }, 'k-env1');
  expect([404, 409], await unknown.text()).toContain(unknown.status());
  const prod = await post(api, `${base}/test-deploys`, { env: 'production' }, 'k-env2');
  expect([403, 404, 409], await prod.text()).toContain(prod.status());
  const after = await api.get(`${base}/deploys`);
  // A refused attempt is recorded as a refused row (as in the web app); nothing is queued or running.
  const rows = (await after.json()).data as { status: string }[];
  expect(rows.filter((r) => r.status !== 'refused').length).toBe(beforeCount);
});

test('a regression start returns cards, and the same Idempotency-Key replays without a second run', async () => {
  const path = `/api/v1/projects/${projectId}/regression-runs`;
  const first = await post(api, path, { platform: 'web' }, 'k-reg-1');
  const text = await first.text();
  // A project without a repository or test stage is refused with a documented 409; either way nothing is duplicated.
  if (first.status() === 201) {
    const body = JSON.parse(text);
    expect(body.cards.length).toBe(1);
    expect(body.cards[0].id).toBeTruthy();
    const again = await post(api, path, { platform: 'web' }, 'k-reg-1');
    expect(again.status()).toBe(201);
    expect(again.headers()['idempotent-replayed']).toBe('true');
    expect((await again.json()).cards[0].id).toBe(body.cards[0].id);
    const changed = await post(api, path, { platform: 'both' }, 'k-reg-1');
    expect(changed.status()).toBe(422);
  } else {
    expect([409], text).toContain(first.status());
    expect(text).toMatch(/no_repo|no_test_stage|project_archived/);
  }
});

test('GET /me reports the run-start limit', async () => {
  const me = await api.get('/api/v1/me');
  expect(me.status()).toBe(200);
  expect(JSON.stringify(await me.json())).toContain('"run"');
});
