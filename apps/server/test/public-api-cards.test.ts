import { randomUUID } from 'node:crypto';
import { CARD_GOVERNANCE_FIELDS, PUBLIC_API_OPERATIONS } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KEY_WRITES_PENDING_PIPELINE } from '../src/routes/public-api-guard.ts';
import { assertWriteOperation } from '../src/routes/public-api-write.ts';
import { cardUntrustedOf, outsideLabelOf } from '../src/runner-gateway/brief.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let writer: { secret: string; name: string; id: string };
let reader: { secret: string };
let otherProject: string;
let otherRepo: string;
let secondRepo: string;

async function mint(scopes: string[], projectIds: string[], cardAccess?: 'own' | 'all') {
  const name = `k-${Math.random().toString(36).slice(2, 8)}`;
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name, scopes, projectIds, ...(cardAccess ? { cardAccess } : {}) },
  });
  expect(r.status).toBe(201);
  return { secret: r.body.secret as string, name, id: r.body.key.id as string };
}

const send = (
  secret: string,
  method: string,
  url: string,
  body?: unknown,
  idem: string | null = randomUUID(),
) =>
  w.t.req(method, url, {
    headers: { authorization: `Bearer ${secret}`, ...(idem ? { 'idempotency-key': idem } : {}) },
    ...(body !== undefined ? { body } : {}),
  });
const get = (secret: string, url: string) =>
  w.t.req('GET', url, { headers: { authorization: `Bearer ${secret}` } });

const count = async (sql: string, args: unknown[] = []) =>
  (await q(`SELECT count(*)::int AS n FROM ${sql}`, args))[0]?.n as number;

async function addRepo(projectId: string, name: string): Promise<string> {
  const r = await ok<any>(
    w.t.req('POST', `/api/projects/${projectId}/repos`, {
      cookie: w.owner.cookie,
      body: { name, remoteUrl: `https://github.com/acme/${name}.git` },
    }),
    201,
  );
  return r.repos.find((x: any) => x.name === name).id as string;
}

beforeAll(async () => {
  w = await createWorld();
  secondRepo = await addRepo(w.projectId, 'second');
  otherProject = (
    await ok<any>(
      w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'OTH', name: 'Other' } }),
      201,
    )
  ).project.id;
  otherRepo = await addRepo(otherProject, 'elsewhere');
  reader = await mint(['board:read'], [w.projectId]);
});
// A fresh key per test: each key has its own write rate limit (30 a minute).
beforeEach(async () => {
  writer = await mint(['cards:write', 'cards:comment'], [w.projectId]);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const fullBody = (dep: string) => ({
  projectId: w.projectId,
  title: 'Made through the API',
  type: 'feature',
  description: 'the context',
  requirements: 'the requirements',
  acceptanceCriteria: ['one', 'two'],
  affectedAreas: 'src/',
  constraints: 'none',
  testPlan: 'unit tests',
  fields: { externalRef: 'EXT-1', reportPath: 'docs/report.md' },
  priority: 3,
  docsNeeded: true,
  mergeMainFirst: true,
  dependencies: [dep],
  repoId: secondRepo,
});

describe('POST /api/v1/cards', () => {
  it('creates a card with every public field, reads it back the same and shows it on the board', async () => {
    const dep = await w.card({ title: 'Dependency' });
    const r = await send(writer.secret, 'POST', '/api/v1/cards', fullBody(dep.id));
    expect(r.status).toBe(201);
    const card = r.body.card;
    expect(r.headers.location).toBe(`/api/v1/cards/${card.ref}`);
    expect(r.body.specified).toBe(false);

    const back = await get(writer.secret, `/api/v1/cards/${card.ref}`);
    expect(back.status).toBe(200);
    expect(back.body).toEqual(card);
    expect(back.body).toMatchObject({
      title: 'Made through the API',
      type: 'feature',
      description: 'the context',
      requirements: 'the requirements',
      acceptanceCriteria: ['one', 'two'],
      affectedAreas: 'src/',
      constraints: 'none',
      testPlan: 'unit tests',
      fields: { externalRef: 'EXT-1', reportPath: 'docs/report.md' },
      priority: 3,
      docsNeeded: true,
      mergeMainFirst: true,
      repoId: secondRepo,
      outsideContent: { fields: true, title: true },
    });
    expect(back.body.dependencies.map((d: any) => d.cardId)).toEqual([dep.id]);

    const board = await get(writer.secret, `/api/v1/projects/${w.projectId}/board`);
    const ids = board.body.columns.flatMap((c: any) => c.cards.map((x: any) => x.id));
    expect(ids).toContain(card.id);

    const operator = (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [writer.id]))[0]
      ?.operator_user_id;
    const ev = (
      await q(`SELECT actor_id FROM events WHERE type='CardCreated' AND stream_id LIKE $1`, [`%${card.id}`])
    )[0];
    expect(ev?.actor_id).toBe(operator);
    expect(card.createdBy).toBe(operator);
  });

  it('marks the text it wrote as outside content from the key, and briefs label it with the key name', async () => {
    const r = await send(writer.secret, 'POST', '/api/v1/cards', {
      projectId: w.projectId,
      title: 'Outside',
      description: 'from a key',
    });
    expect(r.status).toBe(201);
    const row = (
      await q('SELECT source, key_id, fields, title FROM card_untrusted WHERE card_id=$1', [r.body.card.id])
    )[0];
    expect(row).toMatchObject({ source: 'api_key', key_id: writer.id, fields: ['context'], title: true });
    const orgId = (await q('SELECT org_id FROM cards WHERE id=$1', [r.body.card.id]))[0]?.org_id;
    const mark = await cardUntrustedOf(w.t.app.ctx, r.body.card.id, orgId);
    expect(mark).toMatchObject({ source: 'api_key', label: `API key "${writer.name}"`, fields: ['context'] });

    // A later patch widens the mark with what it changed, and only that.
    const p = await send(writer.secret, 'PATCH', `/api/v1/cards/${r.body.card.id}`, {
      testPlan: 'new plan',
      description: 'from a key',
    });
    expect(p.status).toBe(200);
    const after = (await q('SELECT fields FROM card_untrusted WHERE card_id=$1', [r.body.card.id]))[0];
    expect(after?.fields).toEqual(['context', 'testPlan']);
  });

  it('refuses a repository of another project with invalid_repo and creates nothing', async () => {
    const before = await count('cards');
    const r = await send(writer.secret, 'POST', '/api/v1/cards', {
      projectId: w.projectId,
      title: 'Wrong repo',
      repoId: otherRepo,
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('invalid_repo');
    expect(await count('cards')).toBe(before);
  });

  it('refuses a project outside the key with 404, an unknown key with 400 and a not-public field with 400', async () => {
    const out = await send(writer.secret, 'POST', '/api/v1/cards', { projectId: otherProject, title: 'x' });
    expect(out.status).toBe(404);
    expect(out.body.error.code).toBe('project_not_found');
    for (const extra of [{ stage: 'done' }, { status: 'queued' }, { risk: 'small' }]) {
      const r = await send(writer.secret, 'POST', '/api/v1/cards', {
        projectId: w.projectId,
        title: 'x',
        ...extra,
      });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    const mock = await send(writer.secret, 'POST', '/api/v1/cards', {
      projectId: w.projectId,
      title: 'x',
      fields: { mock: { steps: [] } },
    });
    expect(mock.status).toBe(400);
    expect(mock.body.error.code).toBe('validation_error');
    expect(mock.body.error.details.fields).toEqual(['mock']);
  });
});

describe('PATCH /api/v1/cards/{card}', () => {
  const cases: Array<[string, Record<string, unknown>, (c: any) => unknown, unknown]> = [
    ['title', { title: 'Renamed' }, (c) => c.title, 'Renamed'],
    ['description', { description: 'new ctx' }, (c) => c.description, 'new ctx'],
    ['requirements', { requirements: 'new reqs' }, (c) => c.requirements, 'new reqs'],
    ['acceptanceCriteria', { acceptanceCriteria: ['a'] }, (c) => c.acceptanceCriteria, ['a']],
    ['affectedAreas', { affectedAreas: 'lib/' }, (c) => c.affectedAreas, 'lib/'],
    ['constraints', { constraints: 'fast' }, (c) => c.constraints, 'fast'],
    ['testPlan', { testPlan: 'e2e' }, (c) => c.testPlan, 'e2e'],
    ['fields', { fields: { externalRef: 'EXT-9' } }, (c) => c.fields.externalRef, 'EXT-9'],
    ['priority', { priority: 7 }, (c) => c.priority, 7],
    ['docsNeeded', { docsNeeded: true }, (c) => c.docsNeeded, true],
    ['mergeMainFirst', { mergeMainFirst: false }, (c) => c.mergeMainFirst, false],
    ['integrationTests', { integrationTests: true }, (c) => c.integrationTests, true],
    ['repoId', { repoId: 'SECOND' }, (c) => c.repoId, 'SECOND'],
    ['description cleared', { description: null }, (c) => c.description, null],
  ];

  it.each(cases)('updates %s and reads it back', async (_name, patch, pick, want) => {
    const created = await send(writer.secret, 'POST', '/api/v1/cards', {
      projectId: w.projectId,
      title: 'To patch',
      description: 'ctx',
    });
    const id = created.body.card.id;
    // The integration tests switch starts at the project default: the case flips it.
    const flip = !(created.body.card.integrationTests === true);
    const body =
      patch.repoId === 'SECOND'
        ? { repoId: secondRepo }
        : patch.integrationTests !== undefined
          ? { integrationTests: flip }
          : patch;
    const expected = want === 'SECOND' ? secondRepo : patch.integrationTests !== undefined ? flip : want;
    const before = await count(`events WHERE type='CardUpdated' AND stream_id LIKE $1`, [`%${id}`]);
    const r = await send(writer.secret, 'PATCH', `/api/v1/cards/${id}`, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(pick(r.body)).toEqual(expected);
    expect(pick((await get(writer.secret, `/api/v1/cards/${id}`)).body)).toEqual(expected);
    expect(await count(`events WHERE type='CardUpdated' AND stream_id LIKE $1`, [`%${id}`])).toBe(before + 1);
  });

  it('refuses a repository outside the project and changes nothing', async () => {
    const created = await send(writer.secret, 'POST', '/api/v1/cards', {
      projectId: w.projectId,
      title: 'Keep',
    });
    const id = created.body.card.id;
    const before = (await get(writer.secret, `/api/v1/cards/${id}`)).body;
    const r = await send(writer.secret, 'PATCH', `/api/v1/cards/${id}`, {
      repoId: otherRepo,
      title: 'Changed',
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('invalid_repo');
    expect((await get(writer.secret, `/api/v1/cards/${id}`)).body).toEqual(before);
    expect(await count(`events WHERE type='CardUpdated' AND stream_id LIKE $1`, [`%${id}`])).toBe(0);
  });

  it('answers 404 for a card outside the key', async () => {
    const outside = await mint(['cards:write'], [otherProject]);
    const card = await w.card({ title: 'Not yours' });
    const r = await send(outside.secret, 'PATCH', `/api/v1/cards/${card.id}`, { title: 'x' });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('card_not_found');
  });
});

describe("what cardAccess 'all' and 'own' allow (docs/api/README.md)", () => {
  it.each(['all', 'own'] as const)('a %s key', async (access) => {
    const k = await mint(
      ['cards:write', 'cards:comment', 'board:read', 'projects:read'],
      [w.projectId],
      access,
    );
    const own = (await send(k.secret, 'POST', '/api/v1/cards', { projectId: w.projectId, title: 'Mine' }))
      .body.card.id as string;
    const persons = await w.card({ title: `A person's card ${access}` });
    const op = (await q('SELECT operator_user_id FROM org_api_keys WHERE id=$1', [k.id]))[0]
      ?.operator_user_id;
    const role = (
      await q('SELECT role, status FROM project_members WHERE project_id=$1 AND user_id=$2', [
        w.projectId,
        op,
      ])
    )[0];
    expect(role).toMatchObject({ status: 'active' });
    const elsewhere = await w
      .card({ title: 'Elsewhere', projectId: otherProject } as never)
      .catch(() => null);

    expect((await send(k.secret, 'PATCH', `/api/v1/cards/${own}`, { title: 'Mine 2' })).status).toBe(200);
    const other = await send(k.secret, 'PATCH', `/api/v1/cards/${persons.id}`, { title: 'Changed by a key' });
    if (access === 'all') expect(other.status, JSON.stringify(other.body)).toBe(200);
    else {
      expect(other.status).toBe(403);
      expect(other.body.error.code).toBe('forbidden');
    }
    // Reading and commenting are the same for both values.
    expect((await get(k.secret, `/api/v1/cards/${persons.id}`)).status).toBe(200);
    expect(
      (await send(k.secret, 'POST', `/api/v1/cards/${persons.id}/comments`, { body: 'hi' })).status,
    ).toBe(201);
    // Never outside the key's projects.
    const projects = (await get(k.secret, '/api/v1/projects')).body.data.map((p: { id: string }) => p.id);
    expect(projects).toEqual([w.projectId]);
    if (elsewhere) {
      const r = await send(k.secret, 'PATCH', `/api/v1/cards/${elsewhere.id}`, { title: 'x' });
      expect(r.status).toBe(404);
    }
  });
});

describe('POST /api/v1/cards/{card}/comments', () => {
  it('adds a comment by the key operator, marked as outside text, and starts no mention', async () => {
    const card = await w.card({ title: 'Talk' });
    const before = await count(`thread_messages WHERE thread_id=$1`, [card.id]);
    const r = await send(writer.secret, 'POST', `/api/v1/cards/${card.id}/comments`, {
      body: '@Ada please look',
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      kind: 'comment',
      authorKind: 'user',
      body: '@Ada please look',
      outside: true,
    });
    expect(r.body.authorName).toContain(writer.name);
    const thread = await get(writer.secret, `/api/v1/cards/${card.id}/thread`);
    expect(thread.body.data.find((m: any) => m.id === r.body.id)).toEqual(r.body);
    const row = (await q('SELECT data FROM thread_messages WHERE id=$1', [r.body.id]))[0];
    expect(row?.data.outside).toEqual({ source: 'api_key', keyId: writer.id });
    expect(outsideLabelOf(row?.data)).toBe('API key comment');
    // A processed mention leaves a system reply (started or refused); a key's comment leaves none.
    expect(await count(`thread_messages WHERE thread_id=$1 AND id<>$2`, [card.id, r.body.id])).toBe(before);
  });

  it('answers 404 for a card outside the key and has no edit or delete route', async () => {
    const outside = await mint(['cards:comment'], [otherProject]);
    const card = await w.card({ title: 'Closed door' });
    const r = await send(outside.secret, 'POST', `/api/v1/cards/${card.id}/comments`, { body: 'hi' });
    expect(r.status).toBe(404);
    const c = await send(writer.secret, 'POST', `/api/v1/cards/${card.id}/comments`, { body: 'mine' });
    for (const m of ['PATCH', 'DELETE'])
      expect(
        (await send(writer.secret, m, `/api/v1/cards/${card.id}/comments/${c.body.id}`, {})).status,
      ).toBe(404);
  });
});

describe('scope, idempotency and the never-list', () => {
  it('refuses a key without the scope on all three and changes nothing', async () => {
    const card = await w.card({ title: 'Read only' });
    const cards = await count('cards');
    const msgs = await count('thread_messages');
    const calls: Array<[string, string, unknown, string]> = [
      ['POST', '/api/v1/cards', { projectId: w.projectId, title: 'x' }, 'cards:write'],
      ['PATCH', `/api/v1/cards/${card.id}`, { title: 'x' }, 'cards:write'],
      ['POST', `/api/v1/cards/${card.id}/comments`, { body: 'x' }, 'cards:comment'],
    ];
    for (const [m, url, body, scope] of calls) {
      const r = await send(reader.secret, m, url, body);
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('insufficient_scope');
      expect(r.body.error.details.required).toBe(scope);
    }
    expect(await count('cards')).toBe(cards);
    expect(await count('thread_messages')).toBe(msgs);
  });

  it('creates exactly one card and one comment for a repeated Idempotency-Key', async () => {
    const idem = randomUUID();
    const body = { projectId: w.projectId, title: 'Once' };
    const a = await send(writer.secret, 'POST', '/api/v1/cards', body, idem);
    const b = await send(writer.secret, 'POST', '/api/v1/cards', body, idem);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body).toEqual(a.body);
    expect(await count(`cards WHERE title='Once'`)).toBe(1);
    const reused = await send(writer.secret, 'POST', '/api/v1/cards', { ...body, title: 'Twice' }, idem);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('idempotency_key_reused');

    const card = a.body.card;
    const cIdem = randomUUID();
    const c1 = await send(
      writer.secret,
      'POST',
      `/api/v1/cards/${card.id}/comments`,
      { body: 'once' },
      cIdem,
    );
    const c2 = await send(
      writer.secret,
      'POST',
      `/api/v1/cards/${card.id}/comments`,
      { body: 'once' },
      cIdem,
    );
    expect(c2.body).toEqual(c1.body);
    expect(await count(`thread_messages WHERE thread_id=$1 AND body='once'`, [card.id])).toBe(1);

    const none = await send(writer.secret, 'POST', '/api/v1/cards', body, null);
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('idempotency_key_required');
  });

  it('refuses every card governance field, at the top level and inside fields, with never_by_key', async () => {
    const card = await w.card({ title: 'Governed' });
    const cards = await count('cards');
    const events = await count(`events WHERE stream_id LIKE $1`, [`%${card.id}`]);
    for (const field of Object.keys(CARD_GOVERNANCE_FIELDS)) {
      const bodies = [{ [field]: null }, { fields: { [field]: 'x' } }];
      for (const extra of bodies) {
        const create = await send(writer.secret, 'POST', '/api/v1/cards', {
          projectId: w.projectId,
          title: 'x',
          ...extra,
        });
        const patch = await send(writer.secret, 'PATCH', `/api/v1/cards/${card.id}`, extra);
        for (const r of [create, patch]) {
          expect(r.status, `${field} ${JSON.stringify(extra)}`).toBe(403);
          expect(r.body.error.code).toBe('never_by_key');
          expect(r.body.error.details.reason).toBe('card_governance');
        }
      }
    }
    expect(await count('cards')).toBe(cards);
    expect(await count(`events WHERE stream_id LIKE $1`, [`%${card.id}`])).toBe(events);
  });

  it('registers the three rows soundly and leaves no comment route outside the pipeline', () => {
    for (const id of ['cards.create', 'cards.update', 'cards.comment'])
      expect(() =>
        assertWriteOperation(
          PUBLIC_API_OPERATIONS[id],
          id === 'cards.comment' ? {} : { classify: () => null },
        ),
      ).not.toThrow();
    expect(Object.keys(KEY_WRITES_PENDING_PIPELINE)).not.toContain('POST /api/v1/cards/:card/comments');
  });
});
