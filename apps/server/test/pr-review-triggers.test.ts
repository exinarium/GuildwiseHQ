import { randomUUID } from 'node:crypto';
import { PR_LIST_CAPABILITY, PR_REVIEW_REPO_SETTINGS_TODAY, type PrReviewRepoSettings } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyPrListResult, requestPrList } from '../src/commands/pr-only.ts';
import { fireDuePrReviewSchedules, scheduleDue } from '../src/review/branch-heads.ts';
import { stageOutcomeOf } from '../src/review/workflow-stage.ts';
import { closeAdminPool } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The PR review workflow triggers through the pull request list and the scheduler: a pull request opened (webhook and
 * poll pick-up, one review per head), a merge into the configured branch (a moved head), a schedule, and the settings
 * that turn each off.
 */

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

let w: World;
let r: FakeRunner;
const db = () => w.t.app.ctx.pool;
const settings = (over: Partial<PrReviewRepoSettings> = {}): PrReviewRepoSettings => ({
  ...PR_REVIEW_REPO_SETTINGS_TODAY,
  ...over,
});
const allOff = { pullRequest: false, merge: false, schedule: false, manual: false };
const setSettings = async (s: PrReviewRepoSettings | null, since: Date | null = new Date(0)) =>
  db().query(
    `UPDATE project_repos SET pr_review_settings=$2, main_branch='main', pr_review_since=$3, pr_only=false
      WHERE id=$1`,
    [w.repoId, s === null ? null : JSON.stringify(s), since],
  );
/** A list answer for a request the server made (the poll row holds its id and why it was asked for). */
const listAnswer = async (
  result: Record<string, unknown>,
  reason: 'webhook' | 'poll' = 'poll',
): Promise<void> => {
  const requestId = randomUUID();
  await db().query(
    `INSERT INTO pr_review_polls (project_repo_id, request_id, workstation_id, state, detail, requested_at, checked_at, reason)
     VALUES ($1,$2,NULL,'pending',NULL,now(),NULL,$3)
     ON CONFLICT (project_repo_id) DO UPDATE SET request_id=EXCLUDED.request_id, state='pending', reason=EXCLUDED.reason`,
    [w.repoId, requestId, reason],
  );
  await applyPrListResult(w.t.app.ctx, { requestId, repoId: w.repoId }, true, result, undefined);
};
const change = (id: string, headSha: string, base = 'main') => ({
  id,
  url: `https://github.com/acme/toy/pull/${id}`,
  title: `Change ${id}`,
  author: 'dev',
  head: `feature/${id}`,
  base,
  createdAt: new Date().toISOString(),
  headSha,
});
const requests = async () =>
  (
    await db().query(
      `SELECT source, pickup, cap_class, follow_up, target FROM pr_review_requests
        WHERE project_repo_id=$1 ORDER BY requested_at, id`,
      [w.repoId],
    )
  ).rows;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: [PR_LIST_CAPABILITY] });
});
beforeEach(async () => {
  await db().query('DELETE FROM pr_review_requests WHERE project_repo_id=$1', [w.repoId]);
  await db().query('DELETE FROM pr_review_branch_heads WHERE project_repo_id=$1', [w.repoId]);
  // no workstation may start a run here: requests stay queued and can be read
  await db().query('UPDATE projects SET pr_review_daily_cap=0 WHERE id=$1', [w.projectId]);
});
afterAll(async () => {
  r?.close();
  await w?.t.close();
  await closeAdminPool();
});

describe('pull request opened: webhook and poll pick-up', () => {
  it('a webhook list and a later poll of the same head review it once, as a webhook pick-up', async () => {
    await setSettings(settings({ triggers: { ...allOff, pullRequest: true } }));
    const list = { ok: true, complete: true, changes: [change('41', A)] };
    await listAnswer(list, 'webhook');
    await listAnswer(list, 'poll');
    expect(await requests()).toEqual([
      expect.objectContaining({
        source: 'pr_opened',
        pickup: 'webhook',
        cap_class: 'auto',
        follow_up: false,
      }),
    ]);
  });

  it('without a webhook, the poll picks it up', async () => {
    await setSettings(settings({ triggers: { ...allOff, pullRequest: true } }));
    await listAnswer({ ok: true, complete: true, changes: [change('42', A)] }, 'poll');
    const got = await requests();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ source: 'pr_opened', pickup: 'poll' });
  });

  it('a pull request on a branch the settings leave out starts nothing', async () => {
    await setSettings(
      settings({ triggers: { ...allOff, pullRequest: true }, pullRequestBranches: ['release'] }),
    );
    await listAnswer({ ok: true, complete: true, changes: [change('43', A, 'main')] });
    expect(await requests()).toEqual([]);
  });
});

describe('merge into the configured branch', () => {
  it('the list asks for the merge branch head when the merge trigger is on', async () => {
    await setSettings(settings({ triggers: { ...allOff, merge: true } }));
    await db().query('DELETE FROM pr_review_polls WHERE project_repo_id=$1', [w.repoId]);
    const out = await requestPrList(w.t.app.ctx, w.repoId, { force: true });
    expect(out.queued).toBe(true);
    const cmd = await db().query(
      `SELECT payload FROM runner_commands WHERE type='repo.list_prs' AND payload->>'repoId'=$1
        ORDER BY created_at DESC LIMIT 1`,
      [w.repoId],
    );
    expect(cmd.rows[0].payload.branches).toEqual(['main']);
  });

  it('the first sight of the head reviews nothing; a moved head requests the range once', async () => {
    await setSettings(settings({ triggers: { ...allOff, merge: true } }));
    const heads = (head: string, mergedPr: number | null = null) => ({
      ok: true,
      complete: true,
      changes: [],
      branches: [{ name: 'main', headSha: head, mergedPr }],
    });
    await listAnswer(heads(A));
    expect(await requests()).toEqual([]);
    await listAnswer(heads(B, 9), 'webhook');
    await listAnswer(heads(B, 9));
    expect(await requests()).toEqual([
      expect.objectContaining({
        source: 'merge',
        pickup: 'webhook',
        cap_class: 'auto',
        target: { kind: 'commit_range', branch: 'main', baseSha: A, headSha: B, mergedPr: 9 },
      }),
    ]);
  });

  it('with the merge trigger off a moved head starts nothing; another branch starts nothing', async () => {
    await setSettings(settings({ triggers: { ...allOff, pullRequest: true } }));
    const heads = (name: string, head: string) => ({
      ok: true,
      complete: true,
      changes: [],
      branches: [{ name, headSha: head, mergedPr: null }],
    });
    await listAnswer(heads('main', A));
    await listAnswer(heads('main', B));
    await setSettings(settings({ triggers: { ...allOff, merge: true }, mergeBranch: 'release' }));
    await listAnswer(heads('main', C));
    expect(await requests()).toEqual([]);
  });
});

describe('schedule', () => {
  const cron = '0 7 * * *';
  const seed = async (head: string, lastHead: string | null, lastAt: Date | null) =>
    db().query(
      `INSERT INTO pr_review_branch_heads (project_repo_id, branch, head_sha, seen_at, last_scheduled_head, last_scheduled_at)
       VALUES ($1,'main',$2,now(),$3,$4)`,
      [w.repoId, head, lastHead, lastAt],
    );
  const twoDaysAgo = () => new Date(w.t.app.ctx.clock.now().getTime() - 2 * 86_400_000);

  it('a due schedule requests the commits since the last scheduled head, once', async () => {
    await setSettings(settings({ triggers: { ...allOff, schedule: true }, scheduleCron: cron }));
    await seed(B, A, twoDaysAgo());
    expect(await fireDuePrReviewSchedules(w.t.app.ctx)).toEqual([w.projectId]);
    expect(await requests()).toEqual([
      expect.objectContaining({
        source: 'schedule',
        pickup: 'direct',
        cap_class: 'auto',
        target: { kind: 'commit_range', branch: 'main', baseSha: A, headSha: B, mergedPr: null },
      }),
    ]);
    // just fired: not due again
    expect(await fireDuePrReviewSchedules(w.t.app.ctx)).toEqual([]);
    expect(await requests()).toHaveLength(1);
  });

  it('a head that did not move since the last scheduled review starts nothing', async () => {
    await setSettings(settings({ triggers: { ...allOff, schedule: true }, scheduleCron: cron }));
    await seed(B, B, twoDaysAgo());
    expect(await fireDuePrReviewSchedules(w.t.app.ctx)).toEqual([]);
    expect(await requests()).toEqual([]);
  });

  it('with the schedule off nothing fires', async () => {
    await setSettings(settings({ triggers: { ...allOff, merge: true }, scheduleCron: cron }));
    await seed(B, A, twoDaysAgo());
    expect(await fireDuePrReviewSchedules(w.t.app.ctx)).toEqual([]);
    expect(await requests()).toEqual([]);
  });
});

describe('Review on GitHub workflow stage outcome', () => {
  it('a posted review routes posted whatever its findings; one that could not run or post routes not_posted', () => {
    expect(stageOutcomeOf('posted')).toBe('posted');
    expect(stageOutcomeOf('failed')).toBe('not_posted');
    expect(stageOutcomeOf('skipped')).toBe('not_posted');
    expect(stageOutcomeOf('queued')).toBeNull();
    expect(stageOutcomeOf('started')).toBeNull();
  });
});

describe('scheduleDue', () => {
  const now = new Date('2026-12-22T07:00:30Z');
  it('is due once the next fire time after the last run has passed', () => {
    expect(scheduleDue('0 7 * * *', new Date('2026-12-21T07:00:00Z'), now)).toBe(true);
    expect(scheduleDue('0 7 * * *', new Date('2026-12-22T07:00:10Z'), now)).toBe(false);
    expect(scheduleDue('0 7 * * *', null, now)).toBe(true);
    expect(scheduleDue('0 7 * * *', null, new Date('2026-12-22T06:00:00Z'))).toBe(true);
    expect(scheduleDue('0 7 * * 1', new Date('2026-12-21T07:00:00Z'), now)).toBe(false);
  });
});
