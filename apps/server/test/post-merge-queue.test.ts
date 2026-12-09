import { randomUUID } from 'node:crypto';
import { POST_MERGE_UNITS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyPostMergeRunResult,
  postMergeRunOutcome,
  postMergeRunsOf,
  queuePostMergeRun,
} from '../src/commands/post-merge-suites.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember } from './helpers/members.ts';
import { cardRow, eventsOfType, hireTeam, pipeline, testPass } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['runs:1', POST_MERGE_UNITS_CAPABILITY] });
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const suites = () => [
  {
    name: 'server',
    repoId: w.repoId,
    cwd: 'apps/server',
    cmd: ['pnpm', 'test'],
    handoffCmd: ['npx', 'vitest', 'related', '--run', '{files}'],
    kind: 'unit',
    timeoutMin: 30,
    destructive: false,
    confirmed: true,
  },
  {
    name: 'unconfirmed',
    repoId: w.repoId,
    cwd: '.',
    cmd: ['pnpm', 'x'],
    kind: 'unit',
    timeoutMin: 5,
    destructive: false,
    confirmed: false,
  },
];
const setSuites = (list: unknown[]) =>
  q(
    `UPDATE projects SET integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb)
      WHERE id=$1`,
    [w.projectId, JSON.stringify(list)],
  );
const setSetting = (enabled: boolean, cookie = w.owner.cookie, status = 200) =>
  ok<any>(
    w.t.req('PUT', `/api/projects/${w.projectId}/post-merge-units`, { cookie, body: { enabled } }),
    status,
  );
const project = () => ok<any>(w.t.req('GET', `/api/projects/${w.projectId}`, { cookie: w.owner.cookie }));
const runsRows = () =>
  q('SELECT * FROM post_merge_runs WHERE project_id=$1 ORDER BY requested_at', [w.projectId]);
const pmCommands = () => r.of('command').filter((f) => f.command === 'postmerge.run');

beforeEach(async () => {
  await freshState();
  await q('DELETE FROM post_merge_runs');
  await q('DELETE FROM test_suite_results WHERE post_merge_run_id IS NOT NULL');
  await setSuites(suites());
  await q('UPDATE projects SET post_merge_units=true WHERE id=$1', [w.projectId]);
});

async function finalizeOne(title: string) {
  await hireTeam(w);
  const card = await w.card({ title });
  await p.toTest('Bea', ['Rex']);
  await p.run('Tess', testPass());
  const from = r.received.length;
  await ok(w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }));
  const cmd = await r.waitFor('command', (f) => f.command === 'finalize.execute', 5000, from);
  r.send('command.result', {
    commandId: cmd.commandId,
    ok: true,
    result: { ok: true, action: 'merge', mergeCommit: 'a1b2c3d4e5' },
  });
  await until(async () => (await cardRow(card.id)).status === 'done', 3000, 'finalized');
  return card;
}

const merge = async (cardId: string, commit: string) =>
  queuePostMergeRun(ctx(), {
    orgId: (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id,
    projectId: w.projectId,
    repoId: w.repoId,
    branch: 'development',
    cardId,
    commit,
    workstationId: w.workstationId,
  });

describe('project setting: run the full unit suites after each merge', () => {
  it('is on by default; only the project Owner or an organization Owner/Admin changes it', async () => {
    expect((await project()).project.postMergeUnits).toBe(true);
    const manager = await addMember(w, `mgr-${randomUUID().slice(0, 6)}`);
    await setSetting(false, manager.cookie, 403);
    expect((await project()).project.postMergeUnits).toBe(true);
    expect((await setSetting(false)).project.postMergeUnits).toBe(false);
    expect((await setSetting(false)).project.postMergeUnits).toBe(false);
    expect((await setSetting(true)).project.postMergeUnits).toBe(true);
    expect((await eventsOfType('ProjectPostMergeUnitsSet')).length).toBeGreaterThanOrEqual(2);
  });
});

describe('a merge queues the post-merge unit run', () => {
  it('a card merged by finalize queues exactly one run with the full cmd of every confirmed unit suite', async () => {
    const before = pmCommands().length;
    const card = await finalizeOne('Merged with units');
    await until(async () => (await runsRows()).length === 1, 3000, 'the run queued');
    const [run] = await runsRows();
    expect(run).toMatchObject({ status: 'running', card_id: card.id, commit: 'a1b2c3d4e5', branch: 'main' });
    const cmd = (await r.waitFor('command', (f) => f.command === 'postmerge.run', 3000)) as any;
    expect(pmCommands().length).toBe(before + 1);
    expect(cmd.payload.runId).toBe(run.id);
    expect(cmd.payload.commit).toBe('a1b2c3d4e5');
    expect(cmd.payload.suites.map((s: any) => s.name)).toEqual(['server']);
    expect(cmd.payload.suites[0].cmd).toEqual(['pnpm', 'test']);
  });

  it('with the setting off nothing is queued', async () => {
    await setSetting(false);
    await finalizeOne('Merged, setting off');
    expect(await runsRows()).toHaveLength(0);
    await setSetting(true);
  });

  it('a repository without confirmed unit suites queues nothing', async () => {
    await setSuites([]);
    await merge(randomUUID(), 'c0ffee');
    expect(await runsRows()).toHaveLength(0);
  });

  it('three merges during a running run fold into exactly one more run, on the newest head', async () => {
    const [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const from = r.received.length;
    await merge(a, 'aaaa1111');
    const first = (await r.waitFor('command', (f) => f.command === 'postmerge.run', 3000, from)) as any;
    await merge(b, 'bbbb2222');
    await merge(c, 'cccc3333');
    await merge(d, 'dddd4444');
    let rs = await runsRows();
    expect(rs.map((x) => x.status)).toEqual(['running', 'waiting']);
    expect(rs[1]).toMatchObject({ card_id: d, commit: 'dddd4444', card_ids: [b, c, d] });

    await applyPostMergeRunResult(ctx(), w.workstationId, first.commandId, first.payload, true, {
      runId: first.payload.runId,
      status: 'done',
      commit: 'aaaa1111',
      reason: null,
      reasonKind: null,
      durationMs: 1000,
      suites: [
        {
          name: 'server',
          outcome: 'failed',
          reason: '1 test file failing',
          passed: 10,
          failed: 2,
          skipped: 1,
          durationMs: 900,
          failing: [
            { file: 'apps/server/test/a.test.ts', name: 'x > y' },
            { file: 'apps/server/test/b.test.ts', name: '' },
          ],
          outputTail: 'FAIL ...',
        },
      ],
    });
    rs = await runsRows();
    expect(rs.map((x) => x.status)).toEqual(['done', 'running']);
    expect(rs[1].commit).toBe('dddd4444');
    await r.waitFor(
      'command',
      (f) => f.command === 'postmerge.run' && f.payload.commit === 'dddd4444',
      3000,
      from,
    );
    const all = r.received
      .slice(from)
      .filter((f: any) => f.type === 'command' && f.command === 'postmerge.run');
    expect(all).toHaveLength(2);

    // results recorded per suite, against the merged card, marked post-merge
    const res = await q('SELECT * FROM test_suite_results WHERE post_merge_run_id=$1', [first.payload.runId]);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      card_id: a,
      shift_id: null,
      kind: 'unit',
      commit: 'aaaa1111',
      status: 'failed',
      outcome: 'failed',
      passed: 10,
      failed: 2,
      skipped: 1,
    });
    expect(res[0].failures).toEqual(['apps/server/test/a.test.ts > x > y', 'apps/server/test/b.test.ts']);

    const outcome = await postMergeRunOutcome(ctx().pool, first.payload.runId);
    expect(outcome).toMatchObject({
      cardId: a,
      cardIds: [a],
      commit: 'aaaa1111',
      runError: null,
      workstationId: w.workstationId,
    });
    expect(outcome?.suites[0]?.failing).toHaveLength(2);

    const page = await postMergeRunsOf(ctx().pool, w.projectId);
    const dev = page.repos.find((x) => x.branch === 'development');
    expect(dev?.latest).toMatchObject({ verdict: 'failed', shortCommit: 'aaaa111' });
    expect(dev?.latest?.suites[0]?.failing).toEqual([
      { label: 'apps/server/test/a.test.ts > x > y', known: null },
      { label: 'apps/server/test/b.test.ts', known: null },
    ]);
    expect(dev?.current).toMatchObject({ status: 'running', commit: 'dddd4444' });
  });

  it('a suite that could not run is recorded as such; the page says could not run', async () => {
    const from = r.received.length;
    await merge(randomUUID(), 'eeee5555');
    const cmd = (await r.waitFor('command', (f) => f.command === 'postmerge.run', 3000, from)) as any;
    await applyPostMergeRunResult(ctx(), w.workstationId, cmd.commandId, cmd.payload, true, {
      runId: cmd.payload.runId,
      status: 'done',
      commit: 'eeee5555',
      reason: null,
      reasonKind: null,
      durationMs: 10,
      suites: [
        {
          name: 'server',
          outcome: 'could_not_run',
          reason: 'the test service postgres did not accept a connection',
          passed: 0,
          failed: 0,
          skipped: 0,
          durationMs: 10,
          failing: [],
          outputTail: null,
        },
      ],
    });
    const res = await q('SELECT status, outcome, note FROM test_suite_results WHERE post_merge_run_id=$1', [
      cmd.payload.runId,
    ]);
    expect(res[0]).toMatchObject({ status: 'skipped', outcome: 'could_not_run' });
    expect(res[0].note).toContain('could not run');
    const page = await postMergeRunsOf(ctx().pool, w.projectId);
    expect(page.repos.find((x) => x.branch === 'development')?.latest?.verdict).toBe('could_not_run');
  });

  it('a repository with no run yet shows not run yet on the page', async () => {
    const page = await postMergeRunsOf(ctx().pool, w.projectId);
    expect(page.enabled).toBe(true);
    expect(page.repos[0]).toMatchObject({ repoId: w.repoId, latest: null, current: null });
  });
});
