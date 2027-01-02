import { randomUUID } from 'node:crypto';
import { POST_MERGE_UNITS_CAPABILITY, unitSuiteKey } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mergeCheckCoverage } from '../src/commands/merge-check-coverage.ts';
import { queuePostMergeRun } from '../src/commands/post-merge-suites.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember } from './helpers/members.ts';
import { eventsOfType } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['runs:1', POST_MERGE_UNITS_CAPABILITY] });
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const suite = (name: string, cmd = ['pnpm', 'test']) => ({
  name,
  repoId: w.repoId,
  cwd: `apps/${name}`,
  cmd,
  kind: 'unit',
  timeoutMin: 30,
  destructive: false,
  confirmed: true,
});
const setSuites = (list: unknown[]) =>
  q(
    `UPDATE projects SET integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb)
      WHERE id=$1`,
    [w.projectId, JSON.stringify(list)],
  );
const setMergeCheck = (enabled: boolean, cookie = w.owner.cookie, status = 200) =>
  ok<any>(w.t.req('PUT', `/api/projects/${w.projectId}/merge-check`, { cookie, body: { enabled } }), status);
const project = () => ok<any>(w.t.req('GET', `/api/projects/${w.projectId}`, { cookie: w.owner.cookie }));
const runsRows = () =>
  q('SELECT * FROM post_merge_runs WHERE project_id=$1 ORDER BY requested_at', [w.projectId]);
const orgId = async () =>
  (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0].org_id as string;

/** A merge-check entry of a card, as GWP-592's queue leaves it while the card lands. */
async function entry(cardId: string, covered: Array<{ name: string; key: string; passed: boolean }> | null) {
  const id = randomUUID();
  await q(
    `INSERT INTO merge_check_entries (id, org_id, project_id, repo_id, branch, card_id, card_ref, workstation_id, card_sha,
        action, status, position, queued_at, covered_suites)
     VALUES ($1,$2,$3,$4,'development',$5,'TOY-1',$6,$7,'merge','landing',1,now(),$8::jsonb)`,
    [
      id,
      await orgId(),
      w.projectId,
      w.repoId,
      cardId,
      w.workstationId,
      'a'.repeat(40),
      covered ? JSON.stringify(covered) : null,
    ],
  );
  return id;
}
const covers = (...names: string[]) =>
  names.map((n) => ({ name: n, key: unitSuiteKey(suite(n)), passed: true }));

const suiteNames = (payload: unknown): string[] =>
  ((payload as { suites: Array<{ name: string }> }).suites ?? []).map((s) => s.name);

const merge = async (cardId: string, commit: string) =>
  queuePostMergeRun(ctx(), {
    orgId: await orgId(),
    projectId: w.projectId,
    repoId: w.repoId,
    branch: 'development',
    cardId,
    commit,
    workstationId: w.workstationId,
  });

beforeEach(async () => {
  await freshState();
  await q('DELETE FROM post_merge_runs');
  await q('DELETE FROM merge_check_entries');
  await setSuites([suite('server'), suite('web')]);
  await q('UPDATE projects SET post_merge_units=true, merge_check_enabled=true WHERE id=$1', [w.projectId]);
});

describe('project setting: test before the merge (the merge check)', () => {
  it('is on for a new project and for a project that never set it', async () => {
    expect((await project()).project.mergeCheck).toBe(true);
    const cols = await q(
      `SELECT column_default, is_nullable FROM information_schema.columns
        WHERE table_name='projects' AND column_name='merge_check_enabled'`,
    );
    expect(cols[0]).toMatchObject({ column_default: 'true', is_nullable: 'NO' });
  });

  it('only the project owner changes it; the same value again records nothing', async () => {
    const manager = await addMember(w, `mgr-${randomUUID().slice(0, 6)}`);
    await setMergeCheck(false, manager.cookie, 403);
    expect((await project()).project.mergeCheck).toBe(true);
    const before = (await eventsOfType('ProjectMergeCheckSet')).length;
    expect((await setMergeCheck(false)).project.mergeCheck).toBe(false);
    expect((await setMergeCheck(false)).project.mergeCheck).toBe(false);
    expect((await eventsOfType('ProjectMergeCheckSet')).length).toBe(before + 1);
    await setMergeCheck(true, manager.cookie, 403);
    expect((await project()).project.mergeCheck).toBe(false);
    expect((await setMergeCheck(true)).project.mergeCheck).toBe(true);
    expect((await eventsOfType('ProjectMergeCheckSet')).length).toBe(before + 2);
  });
});

describe('the run after a merge skips what the merge check covered', () => {
  it('reads the coverage of a card still landing, and nothing for a card that did not go through the check', async () => {
    const card = randomUUID();
    await entry(card, covers('server'));
    expect([
      ...(await mergeCheckCoverage(ctx().pool, { repoId: w.repoId, cardId: card, commit: 'c1' })),
    ]).toEqual([unitSuiteKey(suite('server'))]);
    expect(
      (await mergeCheckCoverage(ctx().pool, { repoId: w.repoId, cardId: randomUUID(), commit: 'c1' })).size,
    ).toBe(0);
  });

  it('starts no run when the merge check covered every suite', async () => {
    const card = randomUUID();
    await entry(card, covers('server', 'web'));
    await merge(card, 'c1');
    expect(await runsRows()).toHaveLength(0);
  });

  it('still runs the suites the merge check did not cover', async () => {
    const card = randomUUID();
    await entry(card, covers('server'));
    await merge(card, 'c1');
    const runs = await runsRows();
    expect(runs).toHaveLength(1);
    expect(runs[0].skip_suites).toEqual([unitSuiteKey(suite('server'))]);
    const cmd = await r.waitFor(
      'command',
      (f) => f.command === 'postmerge.run' && f.payload.runId === runs[0].id,
    );
    expect(suiteNames(cmd.payload)).toEqual(['web']);
  });

  it('runs a suite whose command changed since the merge check ran it', async () => {
    const card = randomUUID();
    await entry(card, covers('server', 'web'));
    await setSuites([suite('server', ['pnpm', 'test:all']), suite('web')]);
    await merge(card, 'c1');
    const runs = await runsRows();
    expect(runs).toHaveLength(1);
    const cmd = await r.waitFor(
      'command',
      (f) => f.command === 'postmerge.run' && f.payload.runId === runs[0].id,
    );
    expect(suiteNames(cmd.payload)).toEqual(['server']);
  });

  it('a waiting run skips only what every merge folded into it had covered', async () => {
    // a run going on holds the next merges in one waiting run
    await q(
      `INSERT INTO post_merge_runs (id, org_id, project_id, repo_id, branch, card_id, card_ids, commit, status, requested_at)
       VALUES ($1,$2,$3,$4,'development',$5,ARRAY[$5]::uuid[],'c0','running',now())`,
      [randomUUID(), await orgId(), w.projectId, w.repoId, randomUUID()],
    );
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await entry(a, covers('server'));
    await merge(a, 'c1');
    const waiting = async () => (await runsRows()).find((x) => x.status === 'waiting');
    expect((await waiting())?.skip_suites).toEqual([unitSuiteKey(suite('server'))]);
    await entry(b, covers('server', 'web'));
    await merge(b, 'c2');
    expect((await waiting())?.skip_suites).toEqual([unitSuiteKey(suite('server'))]);
    await merge(c, 'c3');
    expect((await waiting())?.skip_suites).toEqual([]);
  });

  it('with the merge check off, the run after the merge carries every suite as today', async () => {
    await q('UPDATE projects SET merge_check_enabled=false WHERE id=$1', [w.projectId]);
    const card = randomUUID();
    await entry(card, covers('server', 'web'));
    await merge(card, 'c1');
    const runs = await runsRows();
    expect(runs).toHaveLength(1);
    const cmd = await r.waitFor(
      'command',
      (f) => f.command === 'postmerge.run' && f.payload.runId === runs[0].id,
    );
    expect(suiteNames(cmd.payload)).toEqual(['server', 'web']);
  });

  it('with the unit suites after each merge off, nothing runs as today', async () => {
    await q('UPDATE projects SET post_merge_units=false WHERE id=$1', [w.projectId]);
    const card = randomUUID();
    await entry(card, null);
    await merge(card, 'c1');
    expect(await runsRows()).toHaveLength(0);
  });
});

describe('switching it off', () => {
  it('lands a card waiting in the merge check as today and leaves a landing one alone', async () => {
    const waitingCard = randomUUID();
    const queued = await entry(waitingCard, null);
    await q(`UPDATE merge_check_entries SET status='queued' WHERE id=$1`, [queued]);
    const landing = await entry(randomUUID(), null);
    await setMergeCheck(false);
    const rowsNow = await q('SELECT id, status FROM merge_check_entries');
    expect(rowsNow.find((x) => x.id === queued)?.status).toBe('withdrawn');
    expect(rowsNow.find((x) => x.id === landing)?.status).toBe('landing');
  });
});
