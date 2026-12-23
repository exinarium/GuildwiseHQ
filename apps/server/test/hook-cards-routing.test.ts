import { MIN_RUNNER_FOR_REPO_SCOPING } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baTaskPass } from '../src/dispatcher/ba-tasks.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Cards from an incoming webhook: the repository is mapped by name, list fields become items, a card that lacks what
 * planning needs (or names an unknown repository) starts as a draft that the BA completes or reviews.
 */
let w: World;
let r: FakeRunner;
let apiId = '';
let toyName = '';

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await q(`UPDATE workstations SET runner_version=$2 WHERE id=$1`, [
    w.workstationId,
    MIN_RUNNER_FOR_REPO_SCOPING,
  ]);
  const added = await ok<any>(
    w.t.req('POST', `/api/projects/${w.projectId}/repos`, {
      cookie: w.owner.cookie,
      body: { name: 'api', remoteUrl: 'https://github.com/acme/api.git' },
    }),
    201,
  );
  apiId = added.repos.find((x: any) => x.name === 'api').id;
  toyName = (await q('SELECT name FROM project_repos WHERE id=$1', [w.repoId]))[0]?.name as string;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const cardsOf = (id: string) => q('SELECT * FROM cards WHERE schedule_id=$1 ORDER BY number', [id]);
const runsOf = (id: string) =>
  q('SELECT * FROM schedule_runs WHERE schedule_id=$1 ORDER BY started_at, id', [id]);
const tasksOf = (cardId: string) => q('SELECT * FROM ba_tasks WHERE card_id=$1', [cardId]);

const FULL_MAPPING = {
  title: '{hook.title}',
  context: '{hook.body}',
  repo: '{hook.repo}',
  requirements: '{hook.requirements}',
  acceptanceCriteria: '{hook.acceptanceCriteria}',
  affectedAreas: '{hook.affectedAreas}',
  constraints: '{hook.constraints}',
  testPlan: '{hook.testPlan}',
};

const make = async (allowQueued: boolean, mapping: Record<string, string> = FULL_MAPPING) =>
  ok<any>(
    owner('POST', '/api/schedules', {
      name: `Hook ${Math.random().toString(36).slice(2, 8)}`,
      trigger: { kind: 'webhook_in', ...(allowQueued ? { allowQueued: true } : {}) },
      action: {
        kind: 'create_card',
        projectId: w.projectId,
        template: { title: 'Hook', fields: {}, mapping, ...(allowQueued ? { start: 'queued' } : {}) },
      },
    }),
    201,
  );

const call = (s: any, payload: unknown) =>
  w.t.app.inject({
    method: 'POST',
    url: `/api/hooks/${s.id}/${s.webhookSecret}`,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });

const activeRepoNames = async (): Promise<string[]> =>
  (await q('SELECT name FROM project_repos WHERE project_id=$1 AND removed_at IS NULL', [w.projectId])).map(
    (x: any) => x.name as string,
  );

/** The public answer must not name any of the project's repositories (case-sensitive: the project key is in card refs). */
const expectNoRepoNames = (res: Awaited<ReturnType<typeof call>>, names: string[]) => {
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    expect(res.body).not.toContain(name);
    expect(JSON.stringify(res.json())).not.toContain(name);
    expect(JSON.stringify(res.headers)).not.toContain(name);
  }
};

const COMPLETE = (repo: string) => ({
  title: 'Add a retry to the sync job',
  body: 'The sync job gives up on the first timeout.',
  repo,
  requirements: 'Retry the sync call up to three times.',
  acceptanceCriteria: ['It retries three times', 'It logs each retry'],
  affectedAreas: 'sync job',
  constraints: 'No new dependencies.',
  testPlan: 'Unit test with a failing client.',
});

describe('a webhook card with a repository name', () => {
  it('(a) two repositories, a matching name, every field: queued for planning with that repository', async () => {
    const s = await make(true);
    const res = await call(s, COMPLETE('API'));
    expect(res.statusCode).toBe(202);
    const [card] = await cardsOf(s.id);
    expect(card).toMatchObject({ status: 'queued', repo_id: apiId });
    expect(card?.fields.acceptanceCriteria).toEqual(['It retries three times', 'It logs each retry']);
    expect(await tasksOf(card?.id)).toHaveLength(0);
    const u = (await q('SELECT fields FROM card_untrusted WHERE card_id=$1', [card?.id]))[0];
    expect(u?.fields).not.toContain('repo');
    expect(u?.fields).toContain('requirements');
    // A matched name answers as before: the public text is the run's own summary.
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['cardIds', 'ok', 'runId', 'status', 'summary']);
    expect(body).toMatchObject({ ok: true, status: 'ok', cardIds: [card?.id] });
    const [run] = await runsOf(s.id);
    expect(body.runId).toBe(run?.id);
    expect(body.summary).toBe(run?.summary);
    expect(body.summary).toMatch(/^Created [A-Z]+-\d+ from a webhook call$/);
  });

  it('(f) no BA hired: a card that lacks a field stays a draft, the call still answers 202 and the run says so', async () => {
    const s = await make(true);
    const res = await call(s, { ...COMPLETE(toyName), requirements: '' });
    expect(res.statusCode).toBe(202);
    const [card] = await cardsOf(s.id);
    expect(card?.status).toBe('draft');
    expect(await tasksOf(card?.id)).toHaveLength(0);
    expect((await runsOf(s.id))[0]?.summary).toContain('Recommend hiring a BA');
  });

  it('(b) a missing required field goes to the BA, not to planning', async () => {
    await w.hire('Ben', 'ba', 'senior');
    const s = await make(true);
    const res = await call(s, { ...COMPLETE(toyName), requirements: '' });
    expect(res.statusCode).toBe(202);
    const [card] = await cardsOf(s.id);
    expect(card).toMatchObject({ status: 'draft', repo_id: w.repoId });
    const [task] = await tasksOf(card?.id);
    expect(task).toMatchObject({ kind: 'spec_card', status: 'queued' });
    expect((await runsOf(s.id))[0]?.summary).toContain('sent to the BA to complete');
  });

  it('(c) an unknown name sets no repository, goes to the BA and the run says so without the name', async () => {
    const s = await make(true);
    const res = await call(s, COMPLETE('secret-internal-name'));
    expect(res.statusCode).toBe(202);
    const [card] = await cardsOf(s.id);
    expect(card).toMatchObject({ status: 'draft', repo_id: null });
    expect(await tasksOf(card?.id)).toHaveLength(1);
    const summary = String((await runsOf(s.id))[0]?.summary);
    expect(summary).toContain('matches none of the project');
    expect(summary).toContain('api');
    expect(JSON.stringify((await runsOf(s.id))[0])).not.toContain('secret-internal-name');

    // The public 202 answer says only that the name did not match; the run record keeps every candidate.
    const names = await activeRepoNames();
    expect([...names].sort()).toEqual(['api', toyName].sort());
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['cardIds', 'ok', 'runId', 'status', 'summary']);
    expect(body.summary).toContain('matches none of the project');
    expect(body.summary).not.toBe(summary);
    expectNoRepoNames(res, names);
    for (const name of names) expect(summary).toContain(name);
  });

  it('(d) a complete draft (queued not allowed) is reviewed by the BA, who confirms it into planning', async () => {
    const s = await make(false);
    await call(s, COMPLETE('api'));
    const [card] = await cardsOf(s.id);
    expect(card).toMatchObject({ status: 'draft', repo_id: apiId });
    expect((await runsOf(s.id))[0]?.summary).toContain('sent to the BA to review');
    expect(await tasksOf(card?.id)).toHaveLength(1);

    // Earlier tests left tasks of other cards in the queue: only this card's task is dispatched here.
    await q(`UPDATE ba_tasks SET status='cancelled' WHERE card_id<>$1 AND status='queued'`, [card?.id]);
    await keepOnline(w);
    const from = r.received.length;
    await baTaskPass(w.t.app.ctx);
    const start = (await r.waitFor(
      'shift.start',
      (f: any) => f.kind === 'ba_task' && f.baTask?.specCard?.cardId === card?.id,
      8000,
      from,
    )) as any;
    expect(start.baTask.specCard.review).toBe(true);
    expect(start.baTask.specCard.missing).toEqual([]);
    r.accepted(start.shiftId);
    r.started(start.shiftId);
    const sent = r.report(start.shiftId, {
      kind: 'outcome',
      outcomeId: 'spec_card_done',
      note: 'ok',
      data: { confirm: true },
    });
    const result = (await r.waitFor('shift.report.result', (f: any) => f.reportId === sent.reportId)) as any;
    expect(result.accepted).toBe(true);
    expect((await q('SELECT status FROM cards WHERE id=$1', [card?.id]))[0]?.status).toBe('queued');
  });
});

describe('a project with one repository', () => {
  it('(e) keeps its only repository, also for an unknown name, which is still sent to the BA', async () => {
    await q(`UPDATE project_repos SET removed_at=now() WHERE id=$1`, [apiId]);
    try {
      const plain = await make(true, { ...FULL_MAPPING, repo: '' });
      await call(plain, COMPLETE(''));
      const [a] = await cardsOf(plain.id);
      expect(a).toMatchObject({ status: 'queued', repo_id: w.repoId });

      const odd = await make(true);
      const res = await call(odd, COMPLETE('nope'));
      expect(res.statusCode).toBe(202);
      const [b] = await cardsOf(odd.id);
      expect(b).toMatchObject({ status: 'draft', repo_id: w.repoId });
      const summary = String((await runsOf(odd.id))[0]?.summary);
      expect(summary).toContain('matches none');
      expect(summary).toContain(toyName);
      expect(await activeRepoNames()).toEqual([toyName]);
      expect(res.json().summary).toContain('matches none');
      expectNoRepoNames(res, [toyName]);
    } finally {
      await q(`UPDATE project_repos SET removed_at=NULL WHERE id=$1`, [apiId]);
    }
  });
});

describe('list fields from a call', () => {
  it('a text for acceptanceCriteria becomes items (lines, bullets) and never fails the call', async () => {
    const s = await make(false, { title: '{hook.title}', acceptanceCriteria: '{hook.title}' });
    expect((await call(s, { title: 'One thing' })).statusCode).toBe(202);
    const [card] = await cardsOf(s.id);
    expect(card?.fields.acceptanceCriteria).toEqual(['One thing']);
    const t = await make(false, { title: '{hook.title}', acceptanceCriteria: '{hook.ac}' });
    expect((await call(t, { title: 'x', ac: '- first\n- second\n' })).statusCode).toBe(202);
    expect((await cardsOf(t.id))[0]?.fields.acceptanceCriteria).toEqual(['first', 'second']);
  });
});
