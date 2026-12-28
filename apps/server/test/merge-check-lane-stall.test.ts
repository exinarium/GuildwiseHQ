import { createHash, randomUUID } from 'node:crypto';
import { MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY } from '@aom/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  advanceLanes,
  applyMergeCheckLandResult,
  applyMergeCheckResult,
  MERGE_CHECK_STALL_MS,
  sweepMergeCheck,
} from '../src/commands/merge-check-queue.ts';
import { MERGE_CHECK_NOT_RUN_MAX } from '../src/commands/merge-check-verdict.ts';
import { closeAdminPool, q as rawQ } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { approve, cardRow, DIFF_SMALL, handoff, hireTeam, pipeline, testPass } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** A merge-check lane never stands still without telling anyone, and nothing lands without a green check. */

const q = async (sql: string, params?: unknown[]): Promise<any[]> => (await rawQ(sql, params)) as any[];

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({
    capabilities: ['runs:1', MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY],
  });
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const BASE_TREE = 'e'.repeat(40);
const suites = [
  {
    name: 'server',
    repoId: '',
    cwd: 'apps/server',
    cmd: ['pnpm', 'test'],
    handoffCmd: ['npx', 'vitest', 'related', '--run', '{files}'],
    kind: 'unit',
    timeoutMin: 10,
    destructive: false,
    confirmed: true,
  },
];
const sha = (s: string): string => createHash('sha1').update(s).digest('hex');

beforeEach(async () => {
  await freshState();
  for (const t of [
    'merge_check_entries',
    'merge_check_batches',
    'merge_check_base_results',
    'merge_check_lanes',
  ])
    await q(`DELETE FROM ${t}`);
  await q(`UPDATE workstations SET connected=true, last_seen_at=now() WHERE id=$1`, [w.workstationId]);
  await q(`UPDATE workstation_capabilities SET capabilities=$2 WHERE workstation_id=$1`, [
    w.workstationId,
    ['runs:1', MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY],
  ]);
  await q(
    `UPDATE projects SET merge_check_enabled=true, post_merge_units=false,
        integration_tests = jsonb_set(COALESCE(integration_tests, '{}'::jsonb), '{suites}', $2::jsonb) WHERE id=$1`,
    [w.projectId, JSON.stringify(suites.map((s) => ({ ...s, repoId: w.repoId })))],
  );
});
afterEach(async () => {
  ctx().clock.setOffset(0);
  await expectNothingLandedUntested();
});

async function armLane(paused = false): Promise<string> {
  const [repo] = await q(
    `SELECT COALESCE(r.working_branch, p.working_branch) AS branch FROM project_repos r JOIN projects p ON p.id=r.project_id
      WHERE r.id=$1`,
    [w.repoId],
  );
  await q(
    `INSERT INTO merge_check_lanes (project_id, repo_id, branch, armed, paused) VALUES ($1,$2,$3,true,$4)`,
    [w.projectId, w.repoId, repo.branch, paused],
  );
  return repo.branch;
}

async function runAt(agent: string, report: Record<string, unknown>, head: string, extra = {}) {
  const start = await p.next(agent);
  await p.startShift(r, start, head);
  await p.report(r, start.shiftId, report, extra);
  r.ended(start.shiftId, 'reported');
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'ended']))[0],
    3000,
    'shift ended',
  );
}

/** A new card through Build, Review and Test, then asked to finalize: it waits in the merge check queue. */
async function finalize(title: string, head: string) {
  const card = await w.card({ title });
  await runAt('Bea', handoff(), head, DIFF_SMALL);
  await runAt('Rex', approve(), head);
  await runAt('Tess', testPass(), head);
  const out = await ok<any>(
    w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }),
  );
  expect(out.state).toBe('checking');
  return card;
}

const result = (jobId: string, refs: Array<{ ref: string; commit: string }>, failingSuite?: string) => ({
  jobId,
  status: 'done',
  reason: null,
  reasonKind: null,
  tested: { base: BASE, merges: refs, commit: 'd'.repeat(40), tree: TREE },
  conflict: null,
  suites: [
    {
      name: failingSuite ?? 'server',
      outcome: failingSuite ? 'failed' : 'passed',
      reason: null,
      passed: 10,
      failed: failingSuite ? 1 : 0,
      skipped: 0,
      durationMs: 1000,
      failing: failingSuite ? [{ file: 'apps/server/test/x.test.ts', name: 'breaks' }] : [],
      outputTail: null,
      log: null,
    },
  ],
  attempts: 1,
  startedAt: 1,
  finishedAt: 2,
  durationMs: 1000,
  baseTree: BASE_TREE,
  logs: [],
});

/** The open `mergecheck.run` commands, oldest first. */
const openRuns = () =>
  q(
    `SELECT id, payload FROM runner_commands WHERE type='mergecheck.run' AND status IN ('pending','sent') ORDER BY created_at, id`,
  );

/** Answers an open run green for its cards, then answers its landing: the cards land. */
async function landGreen(run: any) {
  const merges = run.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit }));
  await applyMergeCheckResult(
    ctx(),
    w.workstationId,
    run.id,
    run.payload,
    true,
    result(run.payload.job.jobId, merges),
  );
  const [land] = await q(
    `SELECT id, payload FROM runner_commands WHERE type='mergecheck.land' AND status IN ('pending','sent')`,
  );
  await applyMergeCheckLandResult(ctx(), w.workstationId, land.id, land.payload, true, {
    landingId: land.payload.landingId,
    cards: land.payload.cards.map((c: any) => ({
      cardId: c.finalize.cardId,
      ok: true,
      action: 'merge',
      mergeCommit: sha(`merge:${c.finalize.ref}`).slice(0, 12),
    })),
  });
}

/** The safety rule: every landing asked for, and every landed entry, comes from a green result of its own batch. */
async function expectNothingLandedUntested() {
  const untested = await q(
    `SELECT c.id FROM runner_commands c
      WHERE c.type='mergecheck.land'
        AND NOT EXISTS (SELECT 1 FROM events ev JOIN merge_check_batches b ON b.id = (ev.payload->>'batchId')::uuid
                         WHERE ev.type='MergeCheckLandingRequested' AND ev.payload->>'landingId' = c.payload->>'landingId'
                           AND b.verdict='green')`,
  );
  expect(untested).toEqual([]);
  const landed = await q(
    `SELECT e.id FROM merge_check_entries e WHERE e.status='landed'
        AND NOT EXISTS (SELECT 1 FROM merge_check_batches b WHERE b.id = e.batch_id AND b.verdict='green')`,
  );
  expect(landed).toEqual([]);
}

const pauseItems = (status = 'open') =>
  q(`SELECT * FROM desk_items WHERE subkind='merge_check_paused' AND status=$1`, [status]);

const dropCapability = (ws: string) =>
  q(
    `UPDATE workstation_capabilities SET capabilities = array_remove(capabilities, $2) WHERE workstation_id=$1`,
    [ws, MERGE_CHECK_CAPABILITY],
  );
const offerCapability = (ws: string) =>
  q(
    `UPDATE workstation_capabilities SET capabilities = array_append(capabilities, $2) WHERE workstation_id=$1`,
    [ws, MERGE_CHECK_CAPABILITY],
  );

/** A second workstation of the owner that offers the merge check but has been offline for an hour. */
async function offlineWorkstation(name: string): Promise<string> {
  const id = randomUUID();
  await q(
    `INSERT INTO workstations (id, user_id, name, token_hash, status, paired_at, connected, last_seen_at)
     VALUES ($1,$2,$3,$4,'active',now(),false, now() - interval '1 hour')`,
    [id, w.owner.id, name, sha(id)],
  );
  await q(
    `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at) VALUES ($1,$2,now())`,
    [id, ['runs:1', MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY]],
  );
  return id;
}

/** The card's branch lives on `ws` (it was homed there when it entered the queue). */
const homeOn = async (cardId: string, ws: string | null) => {
  await q(`UPDATE cards SET home_workstation_id=$2 WHERE id=$1`, [cardId, ws]);
  if (ws) await q(`UPDATE merge_check_entries SET workstation_id=$2 WHERE card_id=$1`, [cardId, ws]);
};

describe('merge check lanes: a lost workstation', () => {
  it('cards on an offline workstation are held with one Desk item; the lane goes on with the other cards', {
    timeout: 180_000,
  }, async () => {
    await armLane(true);
    await hireTeam(w);
    const x = await finalize('Held on the laptop', sha('head:held:x'));
    const y = await finalize('Goes on', sha('head:goes:y'));
    const laptop = await offlineWorkstation('Laptop');
    await homeOn(x.id, laptop);
    await q('UPDATE merge_check_lanes SET paused=false');

    await sweepMergeCheck(ctx());
    const [run] = await openRuns();
    expect(run.payload.job.merges.map((m: any) => m.ref)).toEqual([y.ref]);
    expect(
      (await q('SELECT workstation_id FROM runner_commands WHERE id=$1', [run.id]))[0].workstation_id,
    ).toBe(w.workstationId);
    const [entryX] = await q('SELECT status FROM merge_check_entries WHERE card_id=$1', [x.id]);
    expect(entryX.status).toBe('queued');
    const items = await pauseItems();
    expect(items).toHaveLength(1);
    expect(items[0].data.mergeCheck.cause).toBe('no_workstation');
    expect(items[0].title).toMatch(/^The merge check of .+ waits for a computer$/);
    expect(items[0].body).toContain(x.ref);
    expect(items[0].body).toContain('Laptop');
    expect(items[0].body).toContain(MERGE_CHECK_CAPABILITY);
    expect(items[0].body).not.toContain(y.ref);
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(false);

    // Y gets a real result and lands; X still waits, and the sweeps raise no second item
    await landGreen(run);
    await until(async () => (await cardRow(y.id)).status === 'done', 3000, 'Y landed');
    await sweepMergeCheck(ctx());
    await sweepMergeCheck(ctx());
    expect(await pauseItems()).toHaveLength(1);
    expect((await cardRow(x.id)).finalize_state).toBe('checking');
    expect(await openRuns()).toHaveLength(0);
  });

  it('a job on a workstation that stops offering the check ends at once; the lane pauses with one item and goes on by itself when it is back', {
    timeout: 180_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    const card = await finalize('Lost mid-job', sha('head:lost'));
    const [first] = await openRuns();
    const [batch] = await q(`SELECT id FROM merge_check_batches WHERE status='running'`);

    await dropCapability(w.workstationId);
    await sweepMergeCheck(ctx());
    await sweepMergeCheck(ctx());
    const [ended] = await q('SELECT status, reason_kind FROM merge_check_batches WHERE id=$1', [batch.id]);
    expect(ended).toMatchObject({ status: 'not_run', reason_kind: 'unavailable' });
    const [entry] = await q('SELECT status, attempts FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry).toMatchObject({ status: 'queued', attempts: 0 });
    const [requeued] = await q(
      `SELECT ev.payload FROM events ev JOIN merge_check_entries e ON e.id = (ev.payload->>'entryId')::uuid
        WHERE ev.type='MergeCheckEntryRequeued' AND e.card_id=$1`,
      [card.id],
    );
    expect(requeued.payload.reason).toBe('workstation_lost');
    const cancels = await q(
      `SELECT workstation_id, payload FROM runner_commands WHERE type='mergecheck.cancel'`,
    );
    expect(cancels).toEqual([{ workstation_id: w.workstationId, payload: { jobId: batch.id } }]);
    const [lane] = await q('SELECT paused, pause_cause FROM merge_check_lanes');
    expect(lane).toMatchObject({ paused: true, pause_cause: 'no_workstation' });
    const items = await pauseItems();
    expect(items).toHaveLength(1);
    expect(items[0].title).toMatch(/waits for a computer$/);
    expect(items[0].body).toContain(card.ref);
    expect(items[0].body).toContain(MERGE_CHECK_CAPABILITY);
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.run'`)).toHaveLength(1);

    // the ended job's late green answer is ignored: nothing lands from it
    const merges = first.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit }));
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      first.id,
      first.payload,
      true,
      result(batch.id, merges),
    );
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.land'`)).toHaveLength(0);

    // the workstation offers the check again: no owner action, the lane goes on and the item closes
    await offerCapability(w.workstationId);
    await sweepMergeCheck(ctx());
    expect((await q('SELECT paused, pause_cause FROM merge_check_lanes'))[0]).toMatchObject({
      paused: false,
      pause_cause: null,
    });
    expect(await pauseItems()).toHaveLength(0);
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [items[0].id]))[0].status).not.toBe('open');
    const [again] = await openRuns();
    expect(again.payload.job.merges.map((m: any) => m.ref)).toEqual([card.ref]);
    await landGreen(again);
    await until(async () => (await cardRow(card.id)).status === 'done', 3000, 'landed');
  });

  it('a job whose command was never picked up ends as a not-run attempt instead of waiting for its deadline', {
    timeout: 120_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    const card = await finalize('Never picked up', sha('head:never'));
    const [run] = await openRuns();
    await q(
      `UPDATE runner_commands SET status='pending', sent_at=NULL, expires_at=now() - interval '1 minute' WHERE id=$1`,
      [run.id],
    );
    await sweepMergeCheck(ctx());
    const [batch] = await q('SELECT status, reason FROM merge_check_batches WHERE command_id=$1', [run.id]);
    expect(batch.status).toBe('not_run');
    expect(batch.reason).toMatch(/did not pick up/);
    const [entry] = await q('SELECT attempts FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry.attempts).toBe(1);
  });

  it('a running job whose command a reconnect put back to pending past its expiry keeps running and lands on green', {
    timeout: 120_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    const card = await finalize('Reconnected mid-job', sha('head:reconnect'));
    const [run] = await openRuns();
    // the runner claimed the job, then the connection dropped: the command is pending again with its old expiry
    await q(
      `UPDATE runner_commands SET status='sent', sent_at=now() - interval '20 minutes',
              expires_at=now() - interval '10 minutes' WHERE id=$1`,
      [run.id],
    );
    await q(`UPDATE runner_commands SET status='pending' WHERE id=$1 AND status='sent'`, [run.id]);
    await sweepMergeCheck(ctx());
    await sweepMergeCheck(ctx());
    const [batch] = await q('SELECT status FROM merge_check_batches WHERE command_id=$1', [run.id]);
    expect(batch.status).toBe('running');
    const [entry] = await q('SELECT status, attempts FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry).toMatchObject({ status: 'testing', attempts: 0 });
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='mergecheck.run'`)).toHaveLength(1);

    await landGreen(run);
    await until(async () => (await cardRow(card.id)).status === 'done', 3000, 'landed');
  });

  it('a card whose workstation was removed leaves the queue with the reason; nothing is merged', {
    timeout: 120_000,
  }, async () => {
    await armLane(true);
    await hireTeam(w);
    const card = await finalize('Rehomed', sha('head:rehomed'));
    await homeOn(card.id, null);
    await q('UPDATE merge_check_lanes SET paused=false');
    await advanceLanes(ctx());
    const [entry] = await q('SELECT status, note FROM merge_check_entries WHERE card_id=$1', [card.id]);
    expect(entry).toMatchObject({
      status: 'withdrawn',
      note: "the card's workstation was removed: its branch is gone",
    });
    const [failed] = await q(
      `SELECT payload FROM events WHERE type='FinalizeFailed' AND payload->>'cardId'=$1`,
      [card.id],
    );
    expect(failed.payload.error).toMatch(/removed or no longer serves the organization. Nothing was merged/);
    expect(await openRuns()).toHaveLength(0);
    expect(await pauseItems()).toHaveLength(0);
  });
});

describe('merge check lanes: rounds that cannot go on count as not-run attempts', () => {
  /** Answers the open run red in a suite the project does not have (renamed); returns the entry afterwards. */
  async function answerRenamed(cardId: string) {
    const [run] = await openRuns();
    expect(run).toBeDefined();
    const merges = run.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit }));
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      run.id,
      run.payload,
      true,
      result(run.payload.job.jobId, merges, 'server-renamed'),
    );
    return (await q('SELECT status, attempts FROM merge_check_entries WHERE card_id=$1', [cardId]))[0];
  }

  it('a red card whose confirm run finds no matching suite is queued again, then the lane pauses at the limit', {
    timeout: 180_000,
  }, async () => {
    const branch = await armLane();
    // the base is known, so a failure is the card's own (red), and a red batch of one asks for a confirm run
    await q(
      `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, failing, source_batch_id)
       VALUES ($1,$2,$3,$4,'other','[]',gen_random_uuid())`,
      [w.projectId, w.repoId, branch, BASE_TREE],
    );
    await hireTeam(w);
    const card = await finalize('Confirm without a suite', sha('head:confirm'));
    for (let i = 1; i <= MERGE_CHECK_NOT_RUN_MAX; i++) {
      const entry = await answerRenamed(card.id);
      // queued again (and sent again at once while tries are left), counted as a job that did not run
      expect(entry.attempts).toBe(i);
      expect(entry.status).toBe(i < MERGE_CHECK_NOT_RUN_MAX ? 'testing' : 'queued');
      expect(await q(`SELECT 1 FROM merge_check_batches WHERE kind<>'cards'`)).toHaveLength(0);
    }
    expect(await q(`SELECT 1 FROM merge_check_batches WHERE kind='confirm'`)).toHaveLength(0);
    expect((await q('SELECT paused, pause_cause FROM merge_check_lanes'))[0]).toMatchObject({
      paused: true,
      pause_cause: 'not_run',
    });
    await sweepMergeCheck(ctx());
    const items = await pauseItems();
    expect(items).toHaveLength(1);
    expect(items[0].body).toMatch(/no confirmed suite named server-renamed/);
    expect(await openRuns()).toHaveLength(0);
    expect((await cardRow(card.id)).finalize_state).toBe('checking');
  });

  it('an unknown base whose failing suite matches no confirmed suite counts as not run: the lane pauses, no loop', {
    timeout: 180_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    const card = await finalize('Unknown base without a suite', sha('head:unknown'));
    for (let i = 1; i <= MERGE_CHECK_NOT_RUN_MAX; i++) {
      const entry = await answerRenamed(card.id);
      // queued again (and sent again at once while tries are left), counted as a job that did not run
      expect(entry.attempts).toBe(i);
      expect(entry.status).toBe(i < MERGE_CHECK_NOT_RUN_MAX ? 'testing' : 'queued');
      expect(await q(`SELECT 1 FROM merge_check_batches WHERE kind<>'cards'`)).toHaveLength(0);
    }
    expect(await q(`SELECT 1 FROM merge_check_batches WHERE kind='base'`)).toHaveLength(0);
    expect(await q(`SELECT 1 FROM merge_check_batches WHERE kind='cards'`)).toHaveLength(
      MERGE_CHECK_NOT_RUN_MAX,
    );
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(true);
    await sweepMergeCheck(ctx());
    await sweepMergeCheck(ctx());
    expect(await pauseItems()).toHaveLength(1);
    expect(await openRuns()).toHaveLength(0);
  });
});

describe('merge check lanes: pause items and the stall guard', () => {
  it("a lane's pause item is read in its own org only: another org's item on the same subject does not resume it", {
    timeout: 120_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    await finalize('Paused, other org', sha('head:org'));
    const [run] = await openRuns();
    await applyMergeCheckResult(ctx(), w.workstationId, run.id, run.payload, true, {
      ...result(run.payload.job.jobId, []),
      status: 'timed_out',
      reasonKind: 'limit',
      reason: 'job limit',
      tested: null,
      suites: [],
    });
    const [item] = await pauseItems();
    const otherOrg = randomUUID();
    await q(
      `INSERT INTO users (id, email, display_name, password_hash, kind, status, created_at)
       VALUES ($1, $2, 'Other', 'x', 'user', 'active', now())`,
      [otherOrg, `mc-${otherOrg.slice(0, 8)}@example.test`],
    );
    await q(
      `INSERT INTO organizations (id, name, owner_user_id, status, status_changed_at, plan, created_via, created_at)
       VALUES ($1, 'Other org', $1, 'active', now(), 'free', 'cli', now())`,
      [otherOrg],
    );
    // a newer, dismissed item of the same subject in the other org
    await q(
      `INSERT INTO desk_items (id, org_id, kind, subkind, status, title, subject_key, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'escalation', 'merge_check_paused', 'dismissed', 'other', $2,
               now() + interval '1 minute', now())`,
      [otherOrg, item.subject_key],
    );
    await sweepMergeCheck(ctx());
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(true);
    expect(await openRuns()).toHaveLength(0);
    // its own item dismissed: it goes on as before
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [item.id]);
    await sweepMergeCheck(ctx());
    expect((await q('SELECT paused FROM merge_check_lanes'))[0].paused).toBe(false);
  });

  it('an entry that makes no progress for the stall time is reported once; it closes when the entry moves', {
    timeout: 120_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    const card = await finalize('Stalled landing', sha('head:stall'));
    const [run] = await openRuns();
    const merges = run.payload.job.merges.map((m: any) => ({ ref: m.ref, commit: m.commit }));
    await applyMergeCheckResult(
      ctx(),
      w.workstationId,
      run.id,
      run.payload,
      true,
      result(run.payload.job.jobId, merges),
    );
    // the landing was sent and never answered
    await q(`UPDATE runner_commands SET status='sent' WHERE type='mergecheck.land'`);
    expect((await q('SELECT status FROM merge_check_entries WHERE card_id=$1', [card.id]))[0].status).toBe(
      'landing',
    );
    const stalled = () => q(`SELECT * FROM desk_items WHERE subkind='merge_check_stalled'`);

    await sweepMergeCheck(ctx());
    expect(await stalled()).toHaveLength(0);
    ctx().clock.setOffset(MERGE_CHECK_STALL_MS + 60_000);
    await sweepMergeCheck(ctx());
    await sweepMergeCheck(ctx());
    const items = await stalled();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'open', card_id: card.id });
    expect(items[0].title).toContain(card.ref);

    // the landing is answered: the entry moves, the item closes, no new one
    const [land] = await q(`SELECT id, payload FROM runner_commands WHERE type='mergecheck.land'`);
    await applyMergeCheckLandResult(ctx(), w.workstationId, land.id, land.payload, true, {
      landingId: land.payload.landingId,
      cards: [{ cardId: card.id, ok: true, action: 'merge', mergeCommit: 'a1b2c3d4e5' }],
    });
    await sweepMergeCheck(ctx());
    const after = await stalled();
    expect(after).toHaveLength(1);
    expect(after[0].status).not.toBe('open');
  });

  it('a paused lane and a job inside its deadline are not reported as stalled', {
    timeout: 120_000,
  }, async () => {
    await armLane();
    await hireTeam(w);
    await finalize('Running long', sha('head:running'));
    await q(`UPDATE merge_check_batches SET deadline_at = now() + interval '1 day'`);
    ctx().clock.setOffset(MERGE_CHECK_STALL_MS + 60_000);
    await sweepMergeCheck(ctx());
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='merge_check_stalled'`)).toHaveLength(0);
    await q(`UPDATE merge_check_lanes SET paused=true`);
    await q(`UPDATE merge_check_batches SET deadline_at = now() + interval '1 hour'`);
    await sweepMergeCheck(ctx());
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='merge_check_stalled'`)).toHaveLength(0);
  });
});
