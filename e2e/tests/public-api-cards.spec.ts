import type { APIRequestContext } from '@playwright/test';
import { expect, request, test } from '@playwright/test';
import { ADMIN, BASE_URL } from '../support/env.ts';

test.describe.configure({ mode: 'serial' });

let admin: APIRequestContext;
let api: APIRequestContext;
let noWrite: APIRequestContext;
let projectId = '';
let otherProjectId = '';
let repoId = '';
let otherRepoId = '';
let keyId = '';
let noWriteKeyId = '';
let cardId = '';
let cardRef = '';
let n = 0;
const run = Date.now().toString(36);
const idem = () => ({ 'Idempotency-Key': `e2e-${run}-${++n}` });

async function makeKey(name: string, scopes: string[]) {
  const created = await admin.post('/api/org/api-keys', {
    data: { name, scopes, projectIds: [projectId, otherProjectId] },
  });
  expect(created.status(), await created.text()).toBeLessThan(300);
  const body = await created.json();
  const secret = body.secret ?? body.key?.secret ?? body.token;
  expect(secret).toMatch(/^gwo_/);
  const ctx = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${secret}` },
  });
  return { ctx, id: (body.key?.id ?? body.id) as string };
}

async function addRepo(project: string, name: string) {
  const add = await admin.post(`/api/projects/${project}/repos`, {
    data: { name, remoteUrl: `https://example.invalid/${name}.git`, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  const repos = (await add.json()).repos as { id: string; name: string }[];
  return repos.find((r) => r.name === name)?.id ?? (repos[0]?.id as string);
}

test.beforeAll(async () => {
  admin = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await admin.post('/api/auth/login', {
    data: { email: ADMIN.email, password: ADMIN.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  const p1 = await admin.post('/api/projects', { data: { key: 'PAW', name: 'Public API write' } });
  expect(p1.status(), await p1.text()).toBe(201);
  projectId = (await p1.json()).project.id;
  const p2 = await admin.post('/api/projects', { data: { key: 'PAX', name: 'Public API write other' } });
  expect(p2.status(), await p2.text()).toBe(201);
  otherProjectId = (await p2.json()).project.id;
  repoId = await addRepo(projectId, 'paw-repo');
  otherRepoId = await addRepo(otherProjectId, 'pax-repo');
  const k = await makeKey('e2e-writer', ['projects:read', 'board:read', 'cards:write', 'cards:comment']);
  api = k.ctx;
  keyId = k.id;
  const k2 = await makeKey('e2e-readonly', ['projects:read', 'board:read']);
  noWrite = k2.ctx;
  noWriteKeyId = k2.id;
});

test.afterAll(async () => {
  for (const id of [keyId, noWriteKeyId]) {
    if (id) await admin.post(`/api/org/api-keys/${id}/revoke`).catch(() => undefined);
  }
  await api?.dispose();
  await noWrite?.dispose();
  await admin?.dispose();
});

test('create a card with fields and a repository; it reads back and is on the board', async () => {
  const res = await api.post('/api/v1/cards', {
    headers: idem(),
    data: {
      projectId,
      title: 'Created through the key',
      description: 'Why this card exists',
      acceptanceCriteria: ['It reads back'],
      testPlan: 'Open it',
      repoId,
      priority: 3,
      docsNeeded: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  cardId = body.card.id;
  cardRef = body.card.ref;
  expect(res.headers().location).toContain('/api/v1/cards/');
  const read = await api.get(`/api/v1/cards/${cardRef}`);
  expect(read.status()).toBe(200);
  const card = (await read.json()).card ?? (await read.json());
  const flat = JSON.stringify(card);
  expect(flat).toContain('Created through the key');
  expect(flat).toContain(repoId);
  const web = await admin.get(`/api/cards/${cardId}`);
  expect(web.status()).toBe(200);
  expect(JSON.stringify(await web.json())).toContain('Created through the key');
  const board = await api.get(`/api/v1/projects/${projectId}/board`);
  expect(JSON.stringify(await board.json())).toContain(cardRef);
});

test('idempotent create: same key creates exactly one card', async () => {
  const headers = idem();
  const data = { projectId, title: 'Idempotent card' };
  const a = await api.post('/api/v1/cards', { headers, data });
  const b = await api.post('/api/v1/cards', { headers, data });
  expect(a.status()).toBe(201);
  expect(b.status()).toBe(201);
  expect(b.headers()['idempotent-replayed']).toBe('true');
  expect((await b.json()).card.id).toBe((await a.json()).card.id);
  const reused = await api.post('/api/v1/cards', { headers, data: { ...data, title: 'Different' } });
  expect(reused.status()).toBe(422);
  expect((await reused.json()).error.code).toBe('idempotency_key_reused');
  const board = JSON.stringify(await (await api.get(`/api/v1/projects/${projectId}/board`)).json());
  expect(board.split('Idempotent card').length - 1).toBe(1);
  const missing = await api.post('/api/v1/cards', { data });
  expect(missing.status()).toBe(400);
  expect((await missing.json()).error.code).toBe('idempotency_key_required');
});

test('patch each field; repository outside the project is refused and changes nothing', async () => {
  const patches: Record<string, unknown>[] = [
    { title: 'Retitled' },
    { description: 'New description' },
    { requirements: 'New requirements' },
    { acceptanceCriteria: ['one', 'two'] },
    { affectedAreas: 'apps/server' },
    { constraints: 'None' },
    { testPlan: 'New plan' },
    { priority: 5 },
    { fields: { externalRef: 'JIRA-9' } },
    { designNeeded: true },
  ];
  for (const data of patches) {
    const r = await api.patch(`/api/v1/cards/${cardRef}`, { headers: idem(), data });
    expect(r.status(), `${JSON.stringify(data)}: ${await r.text()}`).toBe(200);
  }
  const clear = await api.patch(`/api/v1/cards/${cardRef}`, { headers: idem(), data: { repoId: null } });
  expect(clear.status(), await clear.text()).toBe(200);
  const set = await api.patch(`/api/v1/cards/${cardRef}`, { headers: idem(), data: { repoId } });
  expect(set.status(), await set.text()).toBe(200);
  const before = JSON.stringify(await (await admin.get(`/api/cards/${cardId}`)).json());
  expect(before).toContain('Retitled');
  const bad = await api.patch(`/api/v1/cards/${cardRef}`, {
    headers: idem(),
    data: { repoId: otherRepoId, title: 'Must not stick' },
  });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).error.code).toBe('invalid_repo');
  const after = JSON.stringify(await (await admin.get(`/api/cards/${cardId}`)).json());
  expect(after).not.toContain('Must not stick');
  expect(after).toContain(repoId);
  const badCreate = await api.post('/api/v1/cards', {
    headers: idem(),
    data: { projectId, title: 'Wrong repo', repoId: otherRepoId },
  });
  expect(badCreate.status()).toBe(400);
  expect((await badCreate.json()).error.code).toBe('invalid_repo');
});

test('comment shows in the thread with the operator as author; replay creates one', async () => {
  const headers = idem();
  const data = { body: 'Comment from the key @agent' };
  const a = await api.post(`/api/v1/cards/${cardRef}/comments`, { headers, data });
  expect(a.status(), await a.text()).toBe(201);
  const b = await api.post(`/api/v1/cards/${cardRef}/comments`, { headers, data });
  expect(b.headers()['idempotent-replayed']).toBe('true');
  const msg = await a.json();
  expect(msg.body ?? msg.message?.body).toBe(data.body);
  const thread = await api.get(`/api/v1/cards/${cardRef}/thread`);
  const text = JSON.stringify(await thread.json());
  expect(text.split(data.body).length - 1).toBe(1);
  const web = JSON.stringify(await (await admin.get(`/api/cards/${cardId}`)).json());
  expect(web).toContain(data.body);
  const none = await api.post(`/api/v1/cards/${cardRef}/comments`, { data });
  expect(none.status()).toBe(400);
});

test('a key without the write scopes is refused', async () => {
  const c = await noWrite.post('/api/v1/cards', { headers: idem(), data: { projectId, title: 'nope' } });
  expect(c.status()).toBe(403);
  expect((await c.json()).error.code).toBe('insufficient_scope');
  const p = await noWrite.patch(`/api/v1/cards/${cardRef}`, { headers: idem(), data: { title: 'nope' } });
  expect(p.status()).toBe(403);
  const m = await noWrite.post(`/api/v1/cards/${cardRef}/comments`, {
    headers: idem(),
    data: { body: 'nope' },
  });
  expect(m.status()).toBe(403);
});

test('never-list: governance keys are refused at the top level and inside fields', async () => {
  const keys = [
    'completionAction',
    'decisionPolicy',
    'designGate',
    'ownerUserId',
    'riskTier',
    'riskTierOverridden',
    'manualQa',
  ];
  for (const k of keys) {
    const top = await api.patch(`/api/v1/cards/${cardRef}`, { headers: idem(), data: { [k]: 'x' } });
    expect(top.status(), k).toBe(403);
    expect((await top.json()).error.code).toBe('never_by_key');
    const inner = await api.patch(`/api/v1/cards/${cardRef}`, {
      headers: idem(),
      data: { fields: { [k]: 'x' } },
    });
    expect(inner.status(), `fields.${k}`).toBe(403);
    expect((await inner.json()).error.code).toBe('never_by_key');
  }
  const create = await api.post('/api/v1/cards', {
    headers: idem(),
    data: { projectId, title: 'gov', riskTier: 'large' },
  });
  expect(create.status()).toBe(403);
  const move = await api.post(`/api/v1/cards/${cardRef}/move`, { headers: idem(), data: { stage: 'done' } });
  expect([403, 404, 405]).toContain(move.status());
});

test('cards of a project outside the key are 404', async () => {
  const k = await admin.post('/api/org/api-keys', {
    data: {
      name: 'e2e-scoped',
      scopes: ['cards:write', 'cards:comment', 'board:read'],
      projectIds: [otherProjectId],
    },
  });
  const body = await k.json();
  const scoped = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${body.secret ?? body.key?.secret ?? body.token}` },
  });
  try {
    expect(
      (await scoped.post('/api/v1/cards', { headers: idem(), data: { projectId, title: 'x' } })).status(),
    ).toBe(404);
    expect(
      (await scoped.patch(`/api/v1/cards/${cardRef}`, { headers: idem(), data: { title: 'x' } })).status(),
    ).toBe(404);
  } finally {
    await admin.post(`/api/org/api-keys/${body.key?.id ?? body.id}/revoke`).catch(() => undefined);
    await scoped.dispose();
  }
});
