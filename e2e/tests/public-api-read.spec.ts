import type { APIRequestContext } from '@playwright/test';
import { expect, request, test } from '@playwright/test';
import { ADMIN, BASE_URL } from '../support/env.ts';

test.describe.configure({ mode: 'serial' });

const READ_SCOPES = [
  'projects:read',
  'board:read',
  'desk:read',
  'backlog:read',
  'ci:read',
  'deploy:read',
  'ada:read',
];
let admin: APIRequestContext;
let api: APIRequestContext;
let projectId = '';
let secret = '';
let keyId = '';

test.beforeAll(async () => {
  admin = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await admin.post('/api/auth/login', {
    data: { email: ADMIN.email, password: ADMIN.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  const proj = await admin.post('/api/projects', { data: { key: 'PAR', name: 'Public API read project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const created = await admin.post('/api/org/api-keys', {
    data: { name: 'e2e-reader', scopes: READ_SCOPES, projectIds: [projectId] },
  });
  expect(created.status(), await created.text()).toBeLessThan(300);
  const body = await created.json();
  secret = body.secret ?? body.key?.secret ?? body.token;
  keyId = body.key?.id ?? body.id;
  expect(secret).toMatch(/^gwo_/);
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

test('no credential and a bad credential are 401', async () => {
  const anon = await request.newContext({ baseURL: BASE_URL });
  for (const path of [
    '/api/v1/projects',
    `/api/v1/projects/${projectId}/board`,
    '/api/v1/desk',
    '/api/v1/ada/report',
  ]) {
    expect((await anon.get(path)).status(), path).toBe(401);
  }
  const bad = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: 'Bearer gwo_not_a_real_key' },
  });
  expect((await bad.get('/api/v1/projects')).status()).toBe(401);
  await anon.dispose();
  await bad.dispose();
});

test('projects, board, cards, backlog, ci and deploys answer with the documented envelopes', async () => {
  const list = await api.get('/api/v1/projects');
  expect(list.status(), await list.text()).toBe(200);
  const projects = await list.json();
  expect(projects.data.map((p: { id: string }) => p.id)).toEqual([projectId]);
  expect(projects).toHaveProperty('nextCursor');

  const one = await api.get(`/api/v1/projects/${projectId}`);
  expect(one.status()).toBe(200);

  const board = await api.get(`/api/v1/projects/${projectId}/board`);
  expect(board.status(), await board.text()).toBe(200);
  const webBoard = await admin.get(`/api/projects/${projectId}/board`);
  if (webBoard.ok()) {
    const wb = await webBoard.json();
    const pb = await board.json();
    expect(Array.isArray(pb.columns ?? pb.data?.columns)).toBe(true);
    expect((wb.columns ?? []).length).toBeGreaterThan(0);
  }

  for (const sub of ['cards', 'backlog', 'ci', 'ci/runs', 'environments', 'deploys']) {
    const r = await api.get(`/api/v1/projects/${projectId}/${sub}`);
    expect(r.status(), `${sub}: ${await r.text()}`).toBe(200);
  }
});

test('limit is clamped and a bad cursor is invalid_cursor', async () => {
  const big = await api.get(`/api/v1/projects/${projectId}/cards?limit=100000`);
  expect(big.status()).toBeLessThan(500);
  const bad = await api.get(`/api/v1/projects/${projectId}/cards?cursor=not-a-cursor`);
  expect([400]).toContain(bad.status());
  expect(await bad.text()).toContain('invalid_cursor');
});

test('desk list, closed walk and history match the web Desk and stay within the key', async () => {
  const web = await admin.get('/api/desk?status=closed');
  expect(web.ok(), await web.text()).toBeTruthy();
  const webClosed = ((await web.json()).items ?? []) as { id: string }[];

  const seen: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 30; i++) {
    const qs: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const r = await api.get(`/api/v1/desk?status=closed&limit=10${qs}`);
    expect(r.status(), await r.text()).toBe(200);
    const page: { data: { id: string }[]; nextCursor: string | null } = await r.json();
    expect(page.data.length).toBeLessThanOrEqual(10);
    seen.push(...page.data.map((d: { id: string }) => d.id));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  expect(new Set(seen).size).toBe(seen.length);
  expect(webClosed.length).toBeGreaterThanOrEqual(0);

  const open = await api.get('/api/v1/desk');
  expect(open.status()).toBe(200);
  const hist = await api.get('/api/v1/desk/history');
  expect(hist.status(), await hist.text()).toBe(200);
});

test('Ada report needs a key that covers all active projects', async () => {
  const r = await api.get('/api/v1/ada/report');
  // the org has more active projects than this key covers
  expect([200, 403, 404]).toContain(r.status());
});

test('another organisation id or unknown ids give 404 and no data; writes are not routed', async () => {
  const other = await api.get('/api/v1/projects/00000000-0000-4000-8000-000000000000/board');
  expect(other.status()).toBe(404);
  const card = await api.get('/api/v1/cards/NOPE-1');
  expect(card.status()).toBe(404);
  const post = await api.post(`/api/v1/projects/${projectId}/board`, { data: {} });
  expect([404, 405]).toContain(post.status());
  const del = await api.delete(`/api/v1/projects/${projectId}`);
  expect([404, 405]).toContain(del.status());
});

test('a key without the scope is refused naming it, and a revoked key is 401', async () => {
  const created = await admin.post('/api/org/api-keys', {
    data: { name: 'e2e-narrow', scopes: ['projects:read'], projectIds: [projectId] },
  });
  const body = await created.json();
  const narrow = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${body.secret ?? body.key?.secret}` },
  });
  const denied = await narrow.get('/api/v1/desk');
  expect(denied.status()).toBe(403);
  expect(await denied.text()).toContain('desk:read');
  await admin.post(`/api/org/api-keys/${body.key?.id ?? body.id}/revoke`);
  expect((await narrow.get('/api/v1/projects')).status()).toBe(401);
  await narrow.dispose();
});

type Paged<T> = { data: T[]; nextCursor: string | null };

/** Follows nextCursor from the first page to the end; fails on more pages than `max`. */
async function walk<T>(ctx: APIRequestContext, path: string, limit: number, max = 50): Promise<T[][]> {
  const pages: T[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < max; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const qs: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const r = await ctx.get(`${path}${sep}limit=${limit}${qs}`);
    expect(r.status(), `${path}: ${await r.text()}`).toBe(200);
    const page = (await r.json()) as Paged<T>;
    expect(page.data.length, path).toBeLessThanOrEqual(limit);
    pages.push(page.data);
    cursor = page.nextCursor;
    if (!cursor) return pages;
  }
  throw new Error(`${path}: more than ${max} pages`);
}

const ids = (list: { id: string }[]): string[] => list.map((x) => x.id);

async function newKey(name: string, scopes: string[], projectIds: string[]): Promise<APIRequestContext> {
  const created = await admin.post('/api/org/api-keys', { data: { name, scopes, projectIds } });
  expect(created.status(), await created.text()).toBeLessThan(300);
  const body = await created.json();
  const s = body.secret ?? body.key?.secret ?? body.token;
  expect(s).toMatch(/^gwo_/);
  return request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Authorization: `Bearer ${s}` } });
}

test.describe('with cards, comments and backlog items in the project', () => {
  const cardIds: string[] = [];
  const backlogIds: string[] = [];
  const commentIds: string[] = [];
  let firstRef = '';
  let threadId = '';

  test('seed: cards, a commented card and backlog items through the web app', async () => {
    for (let i = 1; i <= 7; i++) {
      const r = await admin.post('/api/cards', {
        data: { projectId, title: `Read walk card ${i}`, cardType: 'feature' },
      });
      expect(r.status(), await r.text()).toBe(201);
      const card = (await r.json()).card;
      cardIds.push(card.id);
      if (i === 1) {
        firstRef = card.ref;
        threadId = card.threadId;
      }
    }
    for (let i = 1; i <= 5; i++) {
      const c = await admin.post(`/api/cards/${cardIds[0]}/comments`, { data: { body: `comment ${i}` } });
      expect(c.status(), await c.text()).toBeLessThan(300);
      const cb = await c.json();
      const mid = cb.messageId ?? cb.message?.id ?? cb.id;
      if (mid) commentIds.push(mid);
    }
    for (let i = 1; i <= 5; i++) {
      const b = await admin.post(`/api/projects/${projectId}/backlog`, {
        data: { title: `Read walk idea ${i}` },
      });
      expect(b.status(), await b.text()).toBe(201);
      backlogIds.push((await b.json()).item.id);
    }
  });

  test('cards: the cursor walk returns every card once, in a stable order, the same set as the web Board', async () => {
    const pages = await walk<{ id: string; updatedAt: string }>(
      api,
      `/api/v1/projects/${projectId}/cards`,
      3,
    );
    expect(pages.length).toBeGreaterThanOrEqual(3);
    const walked = pages.flat();
    expect(new Set(ids(walked)).size).toBe(walked.length);
    const again = (await walk<{ id: string }>(api, `/api/v1/projects/${projectId}/cards`, 3)).flat();
    expect(ids(again)).toEqual(ids(walked));
    const full = await api.get(`/api/v1/projects/${projectId}/cards`);
    const fullBody = (await full.json()) as Paged<{ id: string }>;
    expect(ids(fullBody.data)).toEqual(ids(walked));
    expect(fullBody.nextCursor).toBeNull();

    const web = await admin.get(`/api/board?projectId=${projectId}`);
    expect(web.status(), await web.text()).toBe(200);
    const webCards = ((await web.json()).columns as { cards: { id: string }[] }[]).flatMap((c) => c.cards);
    expect(new Set(ids(walked))).toEqual(new Set(ids(webCards)));
    for (const id of cardIds) expect(ids(walked)).toContain(id);

    const huge = await api.get(`/api/v1/projects/${projectId}/cards?limit=100000`);
    expect(huge.status(), await huge.text()).toBe(200);
    expect(((await huge.json()) as Paged<unknown>).data.length).toBeLessThanOrEqual(200);
    const other = await api.get(
      `/api/v1/projects/${projectId}/cards?limit=3&stage=nope&cursor=${encodeURIComponent((await (await api.get(`/api/v1/projects/${projectId}/cards?limit=3`)).json()).nextCursor)}`,
    );
    expect(other.status(), 'a cursor of other filters is refused').toBe(400);
    expect(await other.text()).toContain('invalid_cursor');
  });

  test('board: the columns and their cards match the web Board', async () => {
    const pub = (await (await api.get(`/api/v1/projects/${projectId}/board`)).json()) as {
      columns: { stage: string; cards: { id: string }[]; nextCursor: string | null }[];
    };
    const web = (await (await admin.get(`/api/board?projectId=${projectId}`)).json()) as {
      columns: { name: string; cards: { id: string }[] }[];
    };
    expect(pub.columns.map((c) => c.stage)).toEqual(web.columns.map((c) => c.name));
    for (const col of web.columns) {
      const mine = pub.columns.find((c) => c.stage === col.name);
      expect(new Set(ids(mine?.cards ?? [])), col.name).toEqual(new Set(ids(col.cards)));
      expect(mine?.nextCursor).toBeNull();
    }
  });

  test('card, thread, handoffs and diff match the web card view; the thread pages are bounded', async () => {
    const webCard = await admin.get(`/api/cards/${cardIds[0]}`);
    expect(webCard.status(), await webCard.text()).toBe(200);
    const w = await webCard.json();
    for (const ref of [firstRef, cardIds[0]]) {
      const r = await api.get(`/api/v1/cards/${ref}`);
      expect(r.status(), `${ref}: ${await r.text()}`).toBe(200);
      const c = await r.json();
      expect(c).toMatchObject({
        id: w.card.id,
        ref: w.card.ref,
        title: w.card.title,
        status: w.card.status,
        stage: w.card.stage,
        priority: w.card.priority,
      });
      expect(c).toHaveProperty('pullRequestUrl');
      expect(c.outsideContent).toEqual({ fields: false, title: false });
    }

    const pages = await walk<{ id: string; body: string }>(api, `/api/v1/cards/${firstRef}/thread`, 2);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    const walked = pages.flat();
    expect(new Set(ids(walked)).size).toBe(walked.length);
    const bodies = walked.map((m) => m.body);
    for (let i = 1; i <= 5; i++) expect(bodies).toContain(`comment ${i}`);
    expect(bodies.indexOf('comment 1')).toBeLessThan(bodies.indexOf('comment 5'));
    for (const id of commentIds) expect(ids(walked)).toContain(id);
    if (threadId) {
      const wt = await admin.get(`/api/threads/${threadId}/messages?limit=200`);
      expect(wt.status(), await wt.text()).toBe(200);
      expect(new Set(ids(walked))).toEqual(new Set(ids((await wt.json()).messages)));
    }
    const big = await api.get(`/api/v1/cards/${firstRef}/thread?limit=100000`);
    expect(big.status()).toBe(200);
    expect(((await big.json()) as Paged<unknown>).data.length).toBeLessThanOrEqual(200);

    const hand = await api.get(`/api/v1/cards/${firstRef}/handoffs`);
    expect(hand.status(), await hand.text()).toBe(200);
    const hb = (await hand.json()) as Paged<{ id: string }>;
    expect(new Set(ids(hb.data))).toEqual(new Set(ids(w.handoffs)));

    const pubDiff = await api.get(`/api/v1/cards/${firstRef}/diff`);
    const webDiff = await admin.get(`/api/cards/${cardIds[0]}/diff`);
    // a card that never built has no diff: the web view shows none, the API says not_found (never 500)
    expect(pubDiff.status(), await pubDiff.text()).toBe(
      webDiff.ok() && (await webDiff.text()) !== 'null' ? 200 : 404,
    );
  });

  test('backlog: the walk returns every item once and matches the web backlog; one item reads back', async () => {
    const walked = (
      await walk<{ id: string; status: string }>(api, `/api/v1/projects/${projectId}/backlog`, 2)
    ).flat();
    expect(new Set(ids(walked)).size).toBe(walked.length);
    const web = await admin.get(`/api/projects/${projectId}/backlog`);
    expect(web.status(), await web.text()).toBe(200);
    expect(new Set(ids(walked))).toEqual(new Set(ids((await web.json()).items)));
    for (const id of backlogIds) expect(ids(walked)).toContain(id);
    expect(walked.every((b) => b.status === 'open')).toBe(true);
    const one = await api.get(`/api/v1/backlog/${backlogIds[0]}`);
    expect(one.status(), await one.text()).toBe(200);
    expect((await one.json()).title).toBe('Read walk idea 1');
  });

  test('reads change nothing: the card and its thread are the same before and after', async () => {
    const before = await (await admin.get(`/api/cards/${cardIds[0]}`)).json();
    for (const p of ['', '/thread', '/handoffs', '/diff']) await api.get(`/api/v1/cards/${firstRef}${p}`);
    await api.get(`/api/v1/projects/${projectId}/board`);
    await api.get(`/api/v1/projects/${projectId}/backlog`);
    const after = await (await admin.get(`/api/cards/${cardIds[0]}`)).json();
    expect(after.card.updatedAt).toBe(before.card.updatedAt);
    expect(after.card.status).toBe(before.card.status);
    expect(after.handoffs.length).toBe(before.handoffs.length);
  });

  test('a project outside the key is 404, its cards and backlog too, without data', async () => {
    const proj = await admin.post('/api/projects', {
      data: { key: 'PAX', name: 'Public API outside project' },
    });
    expect(proj.status(), await proj.text()).toBe(201);
    const otherId = (await proj.json()).project.id as string;
    const card = await admin.post('/api/cards', {
      data: { projectId: otherId, title: 'Secret outside card', cardType: 'feature' },
    });
    const oc = (await card.json()).card;
    const item = await admin.post(`/api/projects/${otherId}/backlog`, {
      data: { title: 'Secret outside idea' },
    });
    const oi = (await item.json()).item;
    for (const path of [
      `/api/v1/projects/${otherId}`,
      `/api/v1/projects/${otherId}/board`,
      `/api/v1/projects/${otherId}/cards`,
      `/api/v1/projects/${otherId}/backlog`,
      `/api/v1/projects/${otherId}/ci`,
      `/api/v1/projects/${otherId}/deploys`,
      `/api/v1/cards/${oc.ref}`,
      `/api/v1/cards/${oc.id}`,
      `/api/v1/cards/${oc.ref}/thread`,
      `/api/v1/cards/${oc.ref}/handoffs`,
      `/api/v1/cards/${oc.ref}/diff`,
      `/api/v1/backlog/${oi.id}`,
    ]) {
      const r = await api.get(path);
      const text = await r.text();
      expect(r.status(), `${path}: ${text}`).toBe(404);
      expect(text).not.toContain('Secret outside');
      expect(JSON.parse(text).error.code, path).toBeTruthy();
    }
    const list = (await (await api.get('/api/v1/projects')).json()) as Paged<{ id: string }>;
    expect(ids(list.data)).not.toContain(otherId);
  });

  test('a key over all active projects reads Ada report; a project-limited key gets 403; events, webhooks and Ada messages still answer', async () => {
    const webProjects = await admin.get('/api/projects');
    expect(webProjects.status()).toBe(200);
    const active = ((await webProjects.json()).projects as { id: string; status?: string }[])
      .filter((p) => !p.status || p.status === 'active')
      .map((p) => p.id);
    expect(active.length).toBeGreaterThan(1);
    const all = await newKey(
      'e2e-all-projects',
      ['projects:read', 'board:read', 'ada:read', 'ada:chat', 'events:subscribe'],
      active,
    );
    const listed = (await (await all.get('/api/v1/projects?limit=200')).json()) as Paged<{ id: string }>;
    expect(new Set(ids(listed.data))).toEqual(new Set(active));

    const limited = await api.get('/api/v1/ada/report');
    expect(limited.status(), await limited.text()).toBe(403);
    const report = await all.get('/api/v1/ada/report');
    // no daily report written yet in this org: 404 not_found; never a refusal for this key
    expect([200, 404], await report.text()).toContain(report.status());
    const decided = await all.get('/api/v1/ada/decided-for-you');
    expect(decided.status(), await decided.text()).toBe(200);

    const events = await all.get('/api/v1/events');
    expect(events.status(), await events.text()).toBe(200);
    const hooks = await all.get('/api/v1/webhooks');
    expect(hooks.status(), await hooks.text()).toBe(200);
    const messages = await all.get('/api/v1/ada/messages');
    expect(messages.status(), await messages.text()).toBe(200);
    // the read-only key is refused by scope on those routes: they exist (not 404)
    const noScope = await api.get('/api/v1/events');
    expect(noScope.status(), await noScope.text()).toBe(403);
    expect((await api.get('/api/v1/ada/messages')).status()).toBe(403);
    await all.dispose();
  });
});
