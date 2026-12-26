import { randomUUID } from 'node:crypto';
import { PUBLIC_API_OPERATIONS, PublicAdaReportSchema } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, fullFields, ok, type World } from './helpers/world.ts';

let a: World;
let bOwner: { cookie: string };
let bProjectId: string;
let all: string;
let noscope: string;
let narrow: string;
let secondProject: string;
const cards: any[] = [];

const hdr = (secret: string) => ({ authorization: `Bearer ${secret}` });
const get = (secret: string, url: string) => a.t.req('GET', url, { headers: hdr(secret) });
const READ_SCOPES = [
  'projects:read',
  'board:read',
  'desk:read',
  'backlog:read',
  'ci:read',
  'deploy:read',
  'ada:read',
];

async function key(w: World, scopes: string[], projectIds: string[]): Promise<string> {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name: `k${Math.random().toString(36).slice(2, 8)}`, scopes, projectIds },
  });
  expect(r.status).toBe(201);
  return r.body.secret as string;
}

beforeAll(async () => {
  a = await createWorld();
  bOwner = await a.t.userSession(uniqueEmail('bowner'));
  bProjectId = (
    await ok<any>(
      a.t.req('POST', '/api/projects', { cookie: bOwner.cookie, body: { key: 'BEE', name: 'Bee' } }),
      201,
    )
  ).project.id;
  const second = await ok<any>(
    a.t.req('POST', '/api/projects', { cookie: a.owner.cookie, body: { key: 'TWO', name: 'Two' } }),
    201,
  );
  secondProject = second.project.id;
  for (let i = 0; i < 3; i++) cards.push(await a.card({ title: `Card ${i}`, fields: fullFields() }));
  all = await key(a, READ_SCOPES, [a.projectId, secondProject]);
  narrow = await key(a, READ_SCOPES, [a.projectId]);
  noscope = await key(a, ['projects:read'], [a.projectId]);
});
afterAll(async () => {
  await a.t.close();
  await closeAdminPool();
});

describe('public API reads: contract', () => {
  it('has a route for every operation of the table, and reads are GET only', () => {
    for (const op of Object.values(PUBLIC_API_OPERATIONS)) {
      const url = op.path.replace(/\{(\w+)\}/g, ':$1');
      expect(a.t.app.hasRoute({ method: op.method, url }), `${op.method} ${url}`).toBe(true);
      if (op.rateClass === 'read') expect(op.method).toBe('GET');
    }
  });

  it('refuses no key, a bad key and a key without the scope', async () => {
    expect((await a.t.req('GET', '/api/v1/projects')).status).toBe(401);
    expect((await get('gwo_nope', '/api/v1/projects')).status).toBe(401);
    const r = await get(noscope, `/api/v1/projects/${a.projectId}/board`);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('insufficient_scope');
    expect(r.body.error.details.required).toBe('board:read');
  });

  it('changes nothing: no write method is routed on a read path, and a read leaves an audit row with status 200', async () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect((await a.t.req(m, '/api/v1/projects', { headers: hdr(all), body: {} })).status).toBe(404);
    const before = (await q('SELECT count(*)::int AS n FROM cards'))[0]?.n;
    await get(all, `/api/v1/projects/${a.projectId}/board`);
    expect((await q('SELECT count(*)::int AS n FROM cards'))[0]?.n).toBe(before);
    const row = (
      await q(`SELECT status FROM org_api_log WHERE operation='board.get' ORDER BY at DESC LIMIT 1`)
    )[0];
    expect(row?.status).toBe(200);
  });
});

describe('public API reads: projects, board, cards', () => {
  it('lists only the key projects and gets one', async () => {
    const list = await get(narrow, '/api/v1/projects');
    expect(list.status).toBe(200);
    expect(list.body.data.map((p: any) => p.id)).toEqual([a.projectId]);
    expect(list.body.nextCursor).toBeNull();
    expect(Object.keys(list.body.data[0]).sort()).toEqual([
      'id',
      'key',
      'name',
      'repos',
      'status',
      'workingBranch',
    ]);
    const one = await get(narrow, `/api/v1/projects/${a.projectId}`);
    expect(one.status).toBe(200);
    expect(one.body.board.stages.length).toBeGreaterThan(0);
  });

  it('never shows another organization or a project outside the key', async () => {
    expect((await get(all, `/api/v1/projects/${bProjectId}`)).status).toBe(404);
    expect((await get(narrow, `/api/v1/projects/${secondProject}`)).status).toBe(404);
    expect((await get(narrow, `/api/v1/projects/${secondProject}/board`)).body.error.code).toBe(
      'project_not_found',
    );
    const bcard = (
      await ok<any>(
        a.t.req('POST', '/api/cards', {
          cookie: bOwner.cookie,
          body: {
            projectId: bProjectId,
            title: 'B card',
            cardType: 'feature',
            fields: fullFields(),
            completionAction: 'merge',
            specify: true,
          },
        }),
        201,
      )
    ).card;
    const r = await get(all, `/api/v1/cards/${bcard.id}`);
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('card_not_found');
    expect(JSON.stringify(r.body)).not.toContain('B card');
  });

  it('returns the board and a card by id and by ref', async () => {
    const board = await get(all, `/api/v1/projects/${a.projectId}/board`);
    expect(board.status).toBe(200);
    const flat = board.body.columns.flatMap((c: any) => c.cards);
    expect(flat.length).toBe(3);
    expect(Object.keys(flat[0]).sort()).toEqual(
      [
        'assignee',
        'blocked',
        'id',
        'priority',
        'ref',
        'repoId',
        'stage',
        'status',
        'title',
        'updatedAt',
      ].sort(),
    );
    const byId = await get(all, `/api/v1/cards/${cards[0].id}`);
    expect(byId.status).toBe(200);
    expect(byId.body.description).toBe('ctx');
    expect(byId.body.acceptanceCriteria).toEqual(['it works']);
    expect(byId.body.pullRequestUrl).toBeNull();
    expect(byId.body.outsideContent).toEqual({ fields: false, title: false });
    const byRef = await get(all, `/api/v1/cards/${cards[0].ref}`);
    expect(byRef.body.id).toBe(cards[0].id);
  });

  it('pages the card list without repeats, clamps the limit and refuses a foreign cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r: any = await get(
        all,
        `/api/v1/projects/${a.projectId}/cards?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(r.status).toBe(200);
      seen.push(...r.body.data.map((c: any) => c.id));
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(3);
    expect(seen.length).toBe(3);
    const first = await get(all, `/api/v1/projects/${a.projectId}/cards?limit=2`);
    const other = await get(
      all,
      `/api/v1/projects/${a.projectId}/cards?limit=2&status=queued&cursor=${first.body.nextCursor}`,
    );
    expect(other.status).toBe(400);
    expect(other.body.error.code).toBe('invalid_cursor');
    expect((await get(all, `/api/v1/projects/${a.projectId}/cards?cursor=garbage`)).body.error.code).toBe(
      'invalid_cursor',
    );
    const big = await get(all, `/api/v1/projects/${a.projectId}/cards?limit=500`);
    expect(big.status).toBe(200);
    expect(big.body.data.length).toBeLessThanOrEqual(200);
    const empty = await get(all, `/api/v1/projects/${a.projectId}/cards?q=zzzzzz-nothing`);
    expect(empty.body).toEqual({ data: [], nextCursor: null });
  });
});

describe('public API reads: thread, handoffs, diff', () => {
  it('pages a thread forward, bounds a long body and marks operator text as outside', async () => {
    const id = cards[0].id as string;
    const key2 = await key(a, ['board:read', 'cards:comment'], [a.projectId]);
    for (const body of ['one', 'two', 'x'.repeat(20000)])
      expect(
        (
          await a.t.req('POST', `/api/v1/cards/${id}/comments`, {
            headers: { ...hdr(key2), 'idempotency-key': randomUUID() },
            body: { body },
          })
        ).status,
      ).toBe(201);
    await q(`UPDATE thread_messages SET body = repeat('x', 30000) WHERE thread_id=$1 AND body LIKE 'xxx%'`, [
      id,
    ]);
    const p1 = await get(key2, `/api/v1/cards/${id}/thread?limit=2`);
    expect(p1.status).toBe(200);
    expect(p1.body.data.map((m: any) => m.body.slice(0, 3))).toEqual(['one', 'two']);
    expect(p1.body.data[0].outside).toBe(true);
    expect(p1.body.nextCursor).not.toBeNull();
    const p2 = await get(key2, `/api/v1/cards/${id}/thread?limit=2&cursor=${p1.body.nextCursor}`);
    const last = p2.body.data[p2.body.data.length - 1];
    expect(last.body.length).toBe(20000);
    expect(last.truncated).toBe(true);
    expect(last.bodyLength).toBe(30000);
    expect(p2.body.nextCursor).toBeNull();
  });

  it('returns handoffs and a bounded diff, 404 without a diff', async () => {
    const id = cards[1].id as string;
    expect((await get(all, `/api/v1/cards/${id}/handoffs`)).body).toEqual({ data: [], nextCursor: null });
    const none = await get(all, `/api/v1/cards/${id}/diff`);
    expect(none.status).toBe(404);
    expect(none.body.error.code).toBe('no_diff');
    const body = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,2 @@',
      '-old',
      '+new',
      ' same',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1 +1,2 @@',
      ' keep',
      '+added',
    ].join('\n');
    await q(
      `INSERT INTO card_diffs (card_id, sha, base, body, bytes, truncated, files, created_at) VALUES ($1,'abc','base',$2,$3,true,2,now())`,
      [id, body, body.length],
    );
    const stat = await get(all, `/api/v1/cards/${id}/diff`);
    expect(stat.body.truncated).toBe(true);
    expect(stat.body.files).toEqual([
      { path: 'a.ts', additions: 1, deletions: 1 },
      { path: 'b.ts', additions: 1, deletions: 0 },
    ]);
    const unified = await get(all, `/api/v1/cards/${id}/diff?format=unified`);
    expect(unified.body.files[0].patch).toContain('+new');
  });
});

describe('public API reads: desk, backlog, delivery, Ada', () => {
  it('lists the Desk, backlog, CI and deploy views inside the key', async () => {
    const desk = await get(all, '/api/v1/desk');
    expect(desk.status).toBe(200);
    expect(Array.isArray(desk.body.data)).toBe(true);
    expect((await get(all, '/api/v1/desk/history')).status).toBe(200);
    expect((await get(narrow, `/api/v1/desk?projectId=${secondProject}`)).status).toBe(404);
    expect((await get(all, '/api/v1/desk/00000000-0000-4000-8000-000000000000')).body.error.code).toBe(
      'desk_item_not_found',
    );

    const wkey = await key(a, ['backlog:write'], [a.projectId]);
    const added = await a.t.req('POST', `/api/v1/projects/${a.projectId}/backlog`, {
      headers: { ...hdr(wkey), 'idempotency-key': 'read-test-backlog-add' },
      body: { title: 'From a key' },
    });
    expect(added.status).toBe(201);
    const list = await get(all, `/api/v1/projects/${a.projectId}/backlog`);
    expect(list.body.data.map((i: any) => i.title)).toContain('From a key');
    const item = await get(all, `/api/v1/backlog/${added.body.id}`);
    expect(item.body.source.operatorName).toBeTruthy();
    expect((await get(all, `/api/v1/projects/${a.projectId}/backlog?status=parked`)).body.data).toEqual([]);
    expect((await get(narrow, `/api/v1/projects/${secondProject}/backlog`)).status).toBe(404);

    expect((await get(all, `/api/v1/projects/${a.projectId}/ci`)).status).toBe(200);
    expect((await get(all, `/api/v1/projects/${a.projectId}/ci/runs`)).body).toEqual({
      data: [],
      nextCursor: null,
    });
    expect((await get(all, `/api/v1/projects/${a.projectId}/environments`)).status).toBe(200);
    expect((await get(all, `/api/v1/projects/${a.projectId}/deploys`)).body).toEqual({
      data: [],
      nextCursor: null,
    });
  });

  it('keeps Desk history to the key projects, walks it and shows the real keyMayAct facts', async () => {
    const mk = async (
      cardId: string,
      title: string,
      status: string,
      data: unknown,
      subkind: string | null = null,
    ) => {
      await q(`UPDATE cards SET decision_policy='any_manager' WHERE id=$1`, [cardId]);
      const r = await q(
        `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, subkind, status, title, data, answered_at, created_at, updated_at)
         SELECT gen_random_uuid(), org_id, project_id, id, 'question', $5, $3, $2, $4::jsonb, CASE WHEN $3='open' THEN NULL ELSE now() END, now(), now()
         FROM cards WHERE id=$1 RETURNING id`,
        [cardId, title, status, JSON.stringify(data), subkind],
      );
      return r[0]?.id as string;
    };
    const ownIds: string[] = [];
    for (let i = 0; i < 3; i++)
      ownIds.push(await mk((await a.card({ title: `Hist ${i}` })).id, `Own ${i}`, 'dismissed', {}));
    const foreignCard = (
      await ok<any>(
        a.t.req('POST', '/api/cards', {
          cookie: a.owner.cookie,
          body: {
            projectId: secondProject,
            title: 'Two card',
            cardType: 'feature',
            fields: fullFields(),
            completionAction: 'merge',
            specify: true,
          },
        }),
        201,
      )
    ).card;
    const foreign = await mk(foreignCard.id, 'Other project', 'dismissed', {});

    // A key limited to project A whose operator can nevertheless see project TWO (a stale membership).
    const limited = await key(a, ['desk:read'], [a.projectId]);
    await q(
      `INSERT INTO project_members (project_id, user_id, role, status, joined_at)
       SELECT $1, operator_user_id, 'manager', 'active', now() FROM org_api_keys ORDER BY created_at DESC LIMIT 1`,
      [secondProject],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 8; i++) {
      const r: any = await get(limited, `/api/v1/desk/history?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeLessThanOrEqual(2);
      seen.push(...r.body.data.map((e: any) => e.id));
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).not.toContain(foreign);
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of ownIds) expect(seen).toContain(id);
    const wide = await get(all, '/api/v1/desk/history?limit=200');
    expect(wide.body.data.map((e: any) => e.id)).toContain(foreign);
    expect((await get(limited, '/api/v1/desk/history?cursor=garbage')).body.error.code).toBe(
      'invalid_cursor',
    );
    expect((await get(limited, `/api/v1/desk/history?projectId=${secondProject}`)).status).toBe(404);

    const answerKey = await key(a, ['desk:read', 'desk:answer:all'], [a.projectId]);
    const plain = await mk((await a.card({ title: 'Plain open' })).id, 'Plain open', 'open', {});
    const decided = await mk(
      (await a.card({ title: 'CEO open' })).id,
      'CEO open',
      'open',
      { ceoDecision: { class: 'x' } },
      'ceo_decision',
    );
    const list = await get(answerKey, '/api/v1/desk?limit=200');
    const byId = new Map(list.body.data.map((d: any) => [d.id, d]));
    expect((byId.get(plain) as any).keyMayAct).toBe(true);
    expect((byId.get(decided) as any).keyMayAct).toBe(false);
    expect((await get(answerKey, `/api/v1/desk/${decided}`)).body.keyMayAct).toBe(false);
    // Desk list paging: no repeats, and another organization's items never appear
    const pages: string[] = [];
    let c: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: any = await get(answerKey, `/api/v1/desk?limit=1${c ? `&cursor=${c}` : ''}`);
      pages.push(...r.body.data.map((d: any) => d.id));
      c = r.body.nextCursor;
      if (!c) break;
    }
    expect(new Set(pages).size).toBe(pages.length);
    expect(pages).toContain(plain);
    expect(pages).toContain(decided);
    expect((await get(narrow, `/api/v1/desk/${foreign}`)).body.error.code).toBe('desk_item_not_found');
  });

  it('reports a deploy run on a production target as production, one on another target as not', async () => {
    const orgOfProject = (await q(`SELECT org_id FROM projects WHERE id=$1`, [a.projectId]))[0]
      ?.org_id as string;
    const mkTarget = async (name: string, production: boolean): Promise<string> =>
      (
        await q(
          `INSERT INTO deploy_targets (id, org_id, project_id, name, kind, production, created_by, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, 'local_docker', $4, $1, now(), now()) RETURNING id`,
          [orgOfProject, a.projectId, name, production],
        )
      )[0]?.id as string;
    const mkRun = async (targetId: string, name: string, env: string): Promise<string> =>
      (
        await q(
          `INSERT INTO deploy_runs (id, org_id, project_id, recipe_id, env, target_id, target_name, hash, trigger, requested_by, status, trial, dry_run,
             released_by_policy, summary, log_tail, created_at, finished_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), $5, $3, $4, 'h', 'request', '{"kind":"owner","id":null}', 'succeeded', false, false,
             'owner', 'ok', 'SECRET-LOG', now(), now(), now()) RETURNING id`,
          [orgOfProject, a.projectId, targetId, name, env],
        )
      )[0]?.id as string;
    const prodRun = await mkRun(await mkTarget('prod-t', true), 'prod-t', 'live');
    const stagingRun = await mkRun(await mkTarget('stage-t', false), 'stage-t', 'staging');
    const res = await get(all, `/api/v1/projects/${a.projectId}/deploys`);
    expect(res.status).toBe(200);
    const byId = new Map(res.body.data.map((r: any) => [r.id, r]));
    expect((byId.get(prodRun) as any).production).toBe(true);
    expect((byId.get(stagingRun) as any).production).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('SECRET-LOG');
  });

  it('walks closed Desk items past the first hundred, with no repeat and no gap', async () => {
    const card = await a.card({ title: 'Closed walk' });
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, status, title, data, answered_at, created_at, updated_at)
       SELECT gen_random_uuid(), org_id, project_id, id, 'question', 'dismissed', 'Closed ' || g, '{}'::jsonb, now(), now(),
              timestamp '2026-01-01 00:00:00' + (g / 3) * interval '1 second'
       FROM cards, generate_series(1, 130) g WHERE id=$1`,
      [card.id],
    );
    const expected = (
      await q(`SELECT id FROM desk_items WHERE card_id=$1 AND title LIKE 'Closed %'`, [card.id])
    ).map((r) => r.id as string);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const r: any = await get(
        all,
        `/api/v1/desk?status=closed&limit=50${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(r.status).toBe(200);
      seen.push(...r.body.data.map((d: any) => d.id));
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of expected) expect(seen).toContain(id);
    expect((await get(all, '/api/v1/desk?status=closed&cursor=garbage')).body.error.code).toBe(
      'invalid_cursor',
    );
  });

  it('walks CI runs with equal timestamps exactly once and never shows logs, commands or secrets', async () => {
    const at = new Date('2026-01-01T00:00:00Z');
    const jobs = [
      {
        name: 'build',
        status: 'failed',
        durationMs: 5,
        summary: 's',
        failingStep: { index: 1, name: 'Test', command: 'SECRET-COMMAND' },
        steps: [],
        logTail: ['SECRET-LOG'],
        logPath: null,
        services: [],
        secrets: [{ name: 'TOKEN', supplied: true }],
      },
    ];
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await q(
        `INSERT INTO ci_runs (id, project_id, repo_id, repo_name, path, commit, definition_sha256, trigger, status, jobs, requested_at, deadline_at, org_id)
         SELECT gen_random_uuid(), $1, $2, 'toy', 'delivery/ci/toy.yml', repeat('a',40), repeat('b',64), 'manual', 'failed', $3::jsonb, $4, $4, org_id FROM projects WHERE id=$1 RETURNING id`,
        [a.projectId, a.repoId, JSON.stringify(jobs), at],
      );
      ids.push(r[0]?.id as string);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r: any = await get(
        all,
        `/api/v1/projects/${a.projectId}/ci/runs?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toContain('SECRET-');
      seen.push(...r.body.data.map((x: any) => x.id));
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    expect([...seen].sort()).toEqual([...ids].sort());
    const status = await get(all, `/api/v1/projects/${a.projectId}/ci`);
    expect(JSON.stringify(status.body)).not.toContain('SECRET-');
  });

  it('serves Ada only to keys covering every active project', async () => {
    const adaKey = await key(a, ['ada:read'], [a.projectId, secondProject]);
    const narrowAda = await key(a, ['ada:read'], [a.projectId]);
    const denied = await get(narrowAda, '/api/v1/ada/report');
    expect(denied.status).toBe(403);
    expect(denied.body.error.details.reason).toBe('ada_read_needs_all_projects');
    expect((await get(adaKey, '/api/v1/ada/report')).body.error.code).toBe('report_not_found');
    expect((await get(adaKey, '/api/v1/ada/decided-for-you')).body).toEqual({ data: [], nextCursor: null });
  });

  it('serves the Ada report: its date, what needs you, what Ada decided and what the team handled', async () => {
    const adaKey = await key(a, ['ada:read'], [a.projectId, secondProject]);
    const orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [a.projectId]))[0]?.org_id as string;
    const decidedId = randomUUID();
    const recommendedId = randomUUID();
    await q(
      `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, confidence, idem_key, result, created_at, event_seq)
       VALUES ($1,$2,'desk.triage','x','decided','done',1,$3,'{}'::jsonb,now(),
         (SELECT COALESCE(max(event_seq),0)+1 FROM ceo_actions))`,
      [decidedId, orgId, `k:${decidedId}`],
    );
    const report = async (localDate: string, body: string, at: string) => {
      const id = randomUUID();
      await q(
        `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, body, data, created_at, updated_at)
         VALUES ($1,$2,NULL,'alert','ceo_report',$3,$4,$5,$6,$6)`,
        [
          id,
          orgId,
          `Daily report ${localDate}`,
          body,
          JSON.stringify({
            digest: { localDate, resolvedByBa: [{ id: 'b1', title: 'Old card', how: 'closed as done' }] },
            ceo: {
              actions: [
                {
                  id: recommendedId,
                  class: 'desk.answer',
                  mode: 'recommended',
                  subject: 'Pick a release day',
                },
                { id: decidedId, class: 'desk.triage', mode: 'decided', subject: null },
              ],
            },
          }),
          at,
        ],
      );
      return id;
    };
    const older = await report('2026-12-01', 'The first report.', '2026-12-01T18:00:00Z');
    const newer = await report('2026-12-02', 'The second report.', '2026-12-02T18:00:00Z');

    const latest = await get(adaKey, '/api/v1/ada/report');
    expect(latest.status).toBe(200);
    const body = PublicAdaReportSchema.strict().parse(latest.body);
    expect(body).toMatchObject({
      id: newer,
      date: '2026-12-02',
      fallback: false,
      body: 'The second report.',
      bodyTruncated: false,
      needsYou: [{ actionId: recommendedId, class: 'desk.answer', subject: 'Pick a release day' }],
      handledByTheTeam: [{ id: 'b1', title: 'Old card', outcome: 'closed as done' }],
    });
    expect(body.decidedForYou.map((d) => d.id)).toEqual([decidedId]);

    const byDate = await get(adaKey, '/api/v1/ada/report?date=2026-12-01');
    expect(byDate.status).toBe(200);
    expect(byDate.body).toMatchObject({ id: older, date: '2026-12-01', body: 'The first report.' });
    expect((await get(adaKey, '/api/v1/ada/report?date=2026-11-30')).body.error.code).toBe(
      'report_not_found',
    );
  });
});
