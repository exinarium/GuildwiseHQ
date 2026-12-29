import { randomUUID } from 'node:crypto';
import type { APIRequestContext } from '@playwright/test';
import { expect, request, test } from '@playwright/test';
import { pool, q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL } from '../support/env.ts';
import { appendEvents } from '../support/server-events.ts';

// GWP-406: the API journey of the guide (4.34, example 3). One scoped key files a card with a repository, answers an
// environment question and receives the events; the same key is refused on the never-list; a read-only key cannot
// write; a revoked key is 401. The spec makes its own project, repository, key and Desk item.
test.describe.configure({ mode: 'serial' });

let admin: APIRequestContext;
let api: APIRequestContext;
let readOnly: APIRequestContext;
let projectId = '';
let repoId = '';
let orgId = '';
let keyId = '';
let roKeyId = '';
let cardId = '';
let cardRef = '';
let seq0 = 0;
const deskId = randomUUID();
const tag = `J${Date.now().toString(36)}`;
let n = 0;
const idem = () => ({ 'Idempotency-Key': `e2e-journey-${tag}-${++n}` });

async function makeKey(name: string, scopes: string[]) {
  const created = await admin.post('/api/org/api-keys', { data: { name, scopes, projectIds: [projectId] } });
  expect(created.status(), await created.text()).toBeLessThan(300);
  const body = await created.json();
  const secret = body.secret ?? body.key?.secret ?? body.token;
  expect(secret).toMatch(/^gwo_/);
  const ctx = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${secret}` },
  });
  return { ctx, id: (body.key?.id ?? body.id) as string, secret: secret as string };
}

let secret = '';

test.beforeAll(async () => {
  admin = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await admin.post('/api/auth/login', {
    data: { email: ADMIN.email, password: ADMIN.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  const key = `J${Math.floor(Math.random() * 90 + 10)}${tag
    .slice(-3)
    .toUpperCase()
    .replace(/[^A-Z]/g, 'X')}`;
  const proj = await admin.post('/api/projects', {
    data: { key: key.slice(0, 6), name: `API journey ${tag}` },
  });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const add = await admin.post(`/api/projects/${projectId}/repos`, {
    data: {
      name: 'journey-repo',
      remoteUrl: 'https://example.invalid/journey-repo.git',
      workingBranch: 'main',
    },
  });
  expect(add.status(), await add.text()).toBe(201);
  const repos = (await add.json()).repos as { id: string; name: string }[];
  repoId = repos.find((r) => r.name === 'journey-repo')?.id ?? (repos[0]?.id as string);
  orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]!.org_id;
  const k = await makeKey('devbox', [
    'projects:read',
    'cards:write',
    'desk:answer:environment',
    'backlog:write',
    'ci:read',
    'deploy:read',
    'events:subscribe',
  ]);
  api = k.ctx;
  keyId = k.id;
  secret = k.secret;
  const ro = await makeKey('journey-readonly', ['projects:read', 'board:read']);
  readOnly = ro.ctx;
  roKeyId = ro.id;
});

test.afterAll(async () => {
  for (const id of [keyId, roKeyId]) {
    if (id) await admin.post(`/api/org/api-keys/${id}/revoke`).catch(() => undefined);
  }
  await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1 AND status='open'`, [deskId]).catch(
    () => undefined,
  );
  await api?.dispose();
  await readOnly?.dispose();
  await admin?.dispose();
  await pool.end();
});

test('the key acts as its own operator and sees its project and repository', async () => {
  const me = await api.get('/api/v1/me');
  expect(me.status(), await me.text()).toBe(200);
  const body = await me.json();
  expect(body.operator.name).toBe('api-key:devbox');
  const projects = (await (await api.get('/api/v1/projects')).json()).data as {
    id: string;
    repos: { id: string }[];
  }[];
  const p = projects.find((x) => x.id === projectId);
  expect(p?.repos.map((r) => r.id)).toContain(repoId);
  // a cursor to start the event stream from
  const ev = await api.get('/api/v1/events?limit=200');
  expect(ev.status(), await ev.text()).toBe(200);
  const rows = (await ev.json()).data as { seq: number }[];
  seq0 = rows.reduce((m, e) => Math.max(m, e.seq), 0);
});

test('the key files a card with a repository', async () => {
  const res = await api.post('/api/v1/cards', {
    headers: idem(),
    data: {
      projectId,
      title: `Journey card ${tag}`,
      description: 'Filed through the key',
      repoId,
      specify: false,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  cardId = body.card.id;
  cardRef = body.card.ref;
  expect(body.card.repoId).toBe(repoId);
  const web = await admin.get(`/api/cards/${cardId}`);
  expect(web.status()).toBe(200);
  const flat = JSON.stringify(await web.json());
  expect(flat).toContain(`Journey card ${tag}`);
  expect(flat).toContain(repoId);
  // an open environment question on the Desk for the card the key filed, as an agent shift raises it
  appendEvents(
    [
      {
        streamId: `desk-${deskId}`,
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId: deskId,
            cardId,
            projectId,
            askedBy: { kind: 'system' },
            question: `The test database is not reachable ${tag}`,
            subkind: 'environment_problem',
            blocking: false,
            options: [{ id: 'fixed', label: 'It is fixed: re-run' }],
          },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId, projectId, audience: 'project' },
      },
    ],
    'public-api-events',
  );
  await waitFor(
    'the environment question is on the Desk',
    () => q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [deskId]),
    (r) => r[0]?.status === 'open',
    20_000,
  );
});

test('the key answers the open environment question', async () => {
  const res = await api.post(`/api/v1/desk/${deskId}/answer`, {
    headers: idem(),
    data: { answer: 'Fixed on the devbox', optionId: 'fixed' },
  });
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).item.status).toBe('answered');
  const rows = await q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [deskId]);
  expect(rows[0]?.status).toBe('answered');
});

test('the stream delivers the card and Desk events with the documented envelope', async () => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20_000);
  const frames: { id: string; event: string; data: Record<string, unknown> }[] = [];
  try {
    const res = await fetch(`${BASE_URL}/api/v1/events/stream?types=card.*,desk.*&after=${seq0}`, {
      headers: { Authorization: `Bearer ${secret}`, Accept: 'text/event-stream' },
      signal: ctl.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const seen = () => {
      const types = frames.map((f) => f.event);
      return types.some((t) => t.startsWith('card.')) && types.some((t) => t.startsWith('desk.'));
    };
    while (!seen()) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      // biome-ignore lint/suspicious/noAssignInExpressions: frame loop
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const f: { id: string; event: string; data: string } = { id: '', event: '', data: '' };
        for (const line of raw.split('\n')) {
          if (line.startsWith('id: ')) f.id = line.slice(4);
          else if (line.startsWith('event: ')) f.event = line.slice(7);
          else if (line.startsWith('data: ')) f.data += line.slice(6);
        }
        if (f.event) frames.push({ id: f.id, event: f.event, data: JSON.parse(f.data) });
      }
    }
  } catch (e) {
    if (!ctl.signal.aborted) throw e;
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
  const card = frames.find((f) => f.event.startsWith('card.') && JSON.stringify(f.data).includes(cardId));
  const desk = frames.find((f) => f.event.startsWith('desk.') && JSON.stringify(f.data).includes(deskId));
  expect(card, `frames: ${frames.map((f) => f.event).join(', ')}`).toBeTruthy();
  expect(desk, `frames: ${frames.map((f) => f.event).join(', ')}`).toBeTruthy();
  for (const f of [card!, desk!]) {
    expect(Number(f.id)).toBeGreaterThan(seq0);
    expect(f.data.type).toBe(f.event);
    expect(f.data.apiVersion).toBe('v1');
    expect(f.data.orgId).toBe(orgId);
    expect(f.data.projectId).toBe(projectId);
    expect(f.data.seq).toBe(Number(f.id));
    for (const k of ['id', 'occurredAt', 'subject', 'actor', 'data']) expect(f.data).toHaveProperty(k);
  }
  // the replay list shows the same events
  const replay = await api.get(`/api/v1/events?after=${seq0}&types=card.*,desk.*`);
  expect(replay.status(), await replay.text()).toBe(200);
  const flat = JSON.stringify((await replay.json()).data);
  expect(flat).toContain(cardId);
  expect(flat).toContain(deskId);
});

test('the guide reads of example 3 answer for CI, deploys and backlog', async () => {
  const ci = await api.get(`/api/v1/projects/${projectId}/ci`);
  expect(ci.status(), await ci.text()).toBe(200);
  expect(await ci.json()).toHaveProperty('repos');
  const dep = await api.get(`/api/v1/projects/${projectId}/deploys`);
  expect(dep.status(), await dep.text()).toBe(200);
  expect(await dep.json()).toHaveProperty('data');
  const add = await api.post(`/api/v1/projects/${projectId}/backlog`, {
    headers: idem(),
    data: { title: `Journey idea ${tag}` },
  });
  expect(add.status(), await add.text()).toBe(201);
  const id = (await add.json()).id;
  const drop = await api.post(`/api/v1/backlog/${id}/drop`, {
    headers: idem(),
    data: { reason: 'Not needed' },
  });
  expect(drop.status(), await drop.text()).toBe(200);
  expect((await drop.json()).status).toBe('dropped');
});

test('a never-list action is 403 never_by_key and the card is unchanged', async () => {
  const before = JSON.stringify((await (await admin.get(`/api/cards/${cardId}`)).json()).card ?? {});
  const res = await api.patch(`/api/v1/cards/${cardRef}`, {
    headers: idem(),
    data: { completionAction: 'merge' },
  });
  const text = await res.text();
  expect(res.status(), text).toBe(403);
  const err = JSON.parse(text).error;
  expect(err.code).toBe('never_by_key');
  expect(err.details.reason).toBe('card_governance');
  expect(err.message).toContain('Only the owner can do this');
  const after = JSON.stringify((await (await admin.get(`/api/cards/${cardId}`)).json()).card ?? {});
  expect(after).toBe(before);
  const rows = await q<{ completion_action: string | null }>(
    'SELECT completion_action FROM cards WHERE id=$1',
    [cardId],
  ).catch(() => []);
  if (rows[0]) expect(rows[0].completion_action).not.toBe('merge');
});

test('a key without the scope is refused for a write and nothing is created', async () => {
  const res = await readOnly.post('/api/v1/cards', {
    headers: idem(),
    data: { projectId, title: `Must not exist ${tag}` },
  });
  const text = await res.text();
  expect(res.status(), text).toBe(403);
  const err = JSON.parse(text).error;
  expect(err.code).toBe('insufficient_scope');
  expect(err.details.required).toBe('cards:write');
  const n2 = await q('SELECT 1 FROM cards WHERE title=$1', [`Must not exist ${tag}`]);
  expect(n2).toHaveLength(0);
});

test('a revoked key is 401 on the next request', async () => {
  const rev = await admin.post(`/api/org/api-keys/${keyId}/revoke`);
  expect(rev.status(), await rev.text()).toBeLessThan(300);
  const res = await api.get('/api/v1/me');
  expect(res.status()).toBe(401);
  expect((await res.json()).error.code).toBe('key_revoked');
});
