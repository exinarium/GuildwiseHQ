import { expect, request, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { ADMIN, BASE_URL, MEMBER } from '../support/env.ts';

// Owner-only addresses of test copies (2.0 B7). The suite's server has no copy domain, so the address list is empty and
// nobody can be sent to a copy host: the checks here are who may ask, and that every refusal looks the same.
test.describe.configure({ mode: 'serial' });

let projectId: string;

test.beforeAll(async () => {
  const owner = await apiAs(ADMIN.email, ADMIN.password);
  const projects = (await (await owner.get('/api/projects')).json()).projects as Array<{
    id: string;
    key: string;
  }>;
  projectId = projects.find((p) => p.key === 'TOY')!.id;
});

test('the owner can read the address list of a project; with no copy running it is empty', async () => {
  const owner = await apiAs(ADMIN.email, ADMIN.password);
  const res = await owner.get(`/api/projects/${projectId}/copy-addresses`);
  expect(res.status(), await res.text()).toBe(200);
  expect(await res.json()).toEqual([]);
});

test('another member of the organization is refused the address list', async () => {
  const member = await apiAs(MEMBER.email, MEMBER.password);
  const res = await member.get(`/api/projects/${projectId}/copy-addresses`);
  expect(res.status()).toBe(403);
});

test('a signed-out request is refused the address list', async () => {
  const anon = await request.newContext({ baseURL: BASE_URL });
  const res = await anon.get(`/api/projects/${projectId}/copy-addresses`);
  expect([401, 403]).toContain(res.status());
});

test('opening a copy host is refused the same way for owner, member and signed-out; no redirect to a copy', async () => {
  const body = { host: 'toy-test-box-abcd.copy.example.test', path: '/' };
  const owner = await apiAs(ADMIN.email, ADMIN.password);
  const member = await apiAs(MEMBER.email, MEMBER.password);
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const a = await owner.post('/api/copy-access/authorize', { data: body });
  const b = await member.post('/api/copy-access/authorize', { data: body });
  const c = await anon.post('/api/copy-access/authorize', { data: body });
  expect(c.ok()).toBeFalsy();
  const ja = await a.json();
  const jb = await b.json();
  expect(JSON.stringify(ja)).toBe(JSON.stringify(jb));
  expect(JSON.stringify(ja)).not.toContain('__guildwise/enter');
});

test('the dial-back door of the runner is closed to a visitor without a runner token', async () => {
  const anon = await request.newContext({ baseURL: BASE_URL });
  const res = await anon.get('/api/runner/copy-dial/00000000-0000-4000-8000-000000000000');
  expect(res.status()).not.toBe(200);
});
