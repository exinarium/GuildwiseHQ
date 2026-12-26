import type { APIRequestContext } from '@playwright/test';
import { expect, request, test } from '@playwright/test';
import { ADMIN, BASE_URL } from '../support/env.ts';

test.describe.configure({ mode: 'serial' });

let admin: APIRequestContext;
let api: APIRequestContext;
let projectId = '';
let keyId = '';
let n = 0;
const idem = () => ({ 'Idempotency-Key': `e2e-pw-${Date.now()}-${++n}` });

test.beforeAll(async () => {
  admin = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await admin.post('/api/auth/login', {
    data: { email: ADMIN.email, password: ADMIN.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  const proj = await admin.post('/api/projects', { data: { key: 'PAW', name: 'Public API writes project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const created = await admin.post('/api/org/api-keys', {
    data: {
      name: 'e2e-writer',
      scopes: ['projects:read', 'backlog:read', 'backlog:write', 'desk:read', 'desk:answer:environment'],
      projectIds: [projectId],
    },
  });
  expect(created.status(), await created.text()).toBeLessThan(300);
  const body = await created.json();
  const secret = body.secret ?? body.key?.secret ?? body.token;
  keyId = body.key?.id ?? body.id;
  api = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${secret}` },
  });
});

test.afterAll(async () => {
  if (keyId) await admin.post(`/api/org/api-keys/${keyId}/revoke`).catch(() => undefined);
  await api?.dispose();
  await admin?.dispose();
});

test('backlog: add, edit priority, replay with the same key acts once, drop; each visible in the web backlog', async () => {
  const addKey = idem();
  const add = await api.post(`/api/v1/projects/${projectId}/backlog`, {
    headers: addKey,
    data: { title: 'API added idea', description: 'from a key' },
  });
  expect(add.status(), await add.text()).toBe(201);
  const item = await add.json();
  const id = item.id ?? item.item?.id;
  expect(id).toBeTruthy();

  const replay = await api.post(`/api/v1/projects/${projectId}/backlog`, {
    headers: addKey,
    data: { title: 'API added idea', description: 'from a key' },
  });
  expect(replay.status(), await replay.text()).toBe(201);
  expect((await replay.json()).id ?? undefined).toBe(item.id);

  const web = async () => {
    const r = await admin.get(`/api/projects/${projectId}/backlog`);
    expect(r.ok()).toBeTruthy();
    return ((await r.json()).items ?? []) as {
      id: string;
      title: string;
      status: string;
      priority?: string;
    }[];
  };
  let items = await web();
  expect(items.filter((i) => i.title === 'API added idea')).toHaveLength(1);

  const edit = await api.patch(`/api/v1/backlog/${id}`, {
    headers: idem(),
    data: { priority: 'high', title: 'API edited idea' },
  });
  expect(edit.status(), await edit.text()).toBe(200);
  items = await web();
  const edited = items.find((i) => i.id === id);
  expect(edited?.title).toBe('API edited idea');
  expect(edited?.priority).toBe('high');

  const noKey = await api.post(`/api/v1/backlog/${id}/drop`, { data: {} });
  expect(noKey.status()).toBe(400);

  const drop = await api.post(`/api/v1/backlog/${id}/drop`, {
    headers: idem(),
    data: { reason: 'not needed' },
  });
  expect(drop.status(), await drop.text()).toBe(200);
  const again = await api.post(`/api/v1/backlog/${id}/drop`, { headers: idem(), data: {} });
  expect(again.status()).toBe(409);
  const one = await admin.get(`/api/backlog/${id}`);
  expect(one.ok()).toBeTruthy();
  expect((await one.json()).item.status).toBe('dropped');
});

test('backlog: a project outside the key is 404 and a read-only key cannot write', async () => {
  const other = await admin.post('/api/projects', { data: { key: 'PAX', name: 'Other project' } });
  expect(other.status(), await other.text()).toBe(201);
  const otherId = (await other.json()).project.id;
  const r = await api.post(`/api/v1/projects/${otherId}/backlog`, {
    headers: idem(),
    data: { title: 'nope' },
  });
  expect(r.status()).toBe(404);
  const created = await admin.post('/api/org/api-keys', {
    data: { name: 'e2e-ro', scopes: ['backlog:read'], projectIds: [projectId] },
  });
  const body = await created.json();
  const ro = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${body.secret ?? body.key?.secret ?? body.token}` },
  });
  const w = await ro.post(`/api/v1/projects/${projectId}/backlog`, { headers: idem(), data: { title: 'x' } });
  expect(w.status()).toBe(403);
  await ro.dispose();
  await admin.post(`/api/org/api-keys/${body.key?.id ?? body.id}/revoke`).catch(() => undefined);
});

test('desk: an unknown item is 404 and nothing is answered', async () => {
  const r = await api.post('/api/v1/desk/00000000-0000-4000-8000-000000000000/answer', {
    headers: idem(),
    data: { answer: 'yes' },
  });
  expect(r.status()).toBe(404);
});
