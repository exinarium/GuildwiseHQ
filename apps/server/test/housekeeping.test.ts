import { randomUUID } from 'node:crypto';
import { HOUSEKEEPING_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyHousekeepingResult, enqueueHousekeeping } from '../src/commands/housekeeping.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const setNow = (at: Date) => ctx().clock.setOffset(at.getTime() - Date.now());
const runs = () =>
  q(
    `SELECT * FROM runner_commands WHERE workstation_id=$1 AND type='housekeeping.run' ORDER BY created_at, id`,
    [w.workstationId],
  );
const capable = (on: boolean) =>
  q(
    `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at) VALUES ($1,$2,now())
     ON CONFLICT (workstation_id) DO UPDATE SET capabilities = EXCLUDED.capabilities`,
    [w.workstationId, on ? [HOUSEKEEPING_CAPABILITY] : []],
  );
/** Takes the DevOps engineers of the workstation away (and back): routine housekeeping must not need one. */
const devops = (on: boolean) =>
  q(`UPDATE agents SET is_devops=$2 WHERE workstation_id=$1 AND role_key='devops'`, [w.workstationId, on]);
const clone = () =>
  q(
    `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at)
     VALUES ($1,$2,'/tmp/toy',now()) ON CONFLICT DO NOTHING`,
    [w.workstationId, w.repoId],
  );

beforeEach(async () => {
  ctx().clock.setOffset(0);
  await q(`DELETE FROM runner_commands WHERE workstation_id=$1 AND type='housekeeping.run'`, [
    w.workstationId,
  ]);
  await clone();
  await capable(true);
});

describe('schedule (AC1)', () => {
  it('queues housekeeping.run on the cadence with no DevOps engineer, once while one is pending', async () => {
    await devops(false);
    const hasEngineer = await q(
      `SELECT 1 FROM agents WHERE workstation_id=$1 AND is_devops AND status='active'`,
      [w.workstationId],
    );
    expect(hasEngineer).toHaveLength(0);
    await q(`UPDATE workstations SET housekeeping_last_at=NULL, hygiene_interval_hours=24 WHERE id=$1`, [
      w.workstationId,
    ]);
    const paired = new Date(
      (await q('SELECT paired_at FROM workstations WHERE id=$1', [w.workstationId]))[0]!.paired_at,
    );
    setNow(new Date(paired.getTime() + 23 * 3600_000));
    expect(await ctx().services.scheduler.runHousekeeping()).toEqual([]);
    setNow(new Date(paired.getTime() + 25 * 3600_000));
    expect(await ctx().services.scheduler.runHousekeeping()).toEqual([w.workstationId]);
    const [cmd] = await runs();
    expect(cmd?.payload).toMatchObject({ trigger: 'schedule', spec: { trigger: 'schedule' } });
    expect(cmd?.payload.spec.repos.map((x: any) => x.repoId)).toContain(w.repoId);
    expect(cmd?.payload.runId).toBeTruthy();
    // delivered to the runner
    await r.waitFor('command', (f) => f.command === 'housekeeping.run', 5000);
    // not piled up while one is on its way
    expect(await ctx().services.scheduler.runHousekeeping()).toEqual([]);
    expect(await runs()).toHaveLength(1);
    await devops(true);
  });

  it('is not sent to a runner without the capability, nor when the cadence is off', async () => {
    await q(`UPDATE workstations SET housekeeping_last_at=NULL, hygiene_interval_hours=24 WHERE id=$1`, [
      w.workstationId,
    ]);
    setNow(new Date(Date.now() + 400 * 3600_000));
    await capable(false);
    expect(await ctx().services.scheduler.runHousekeeping()).toEqual([]);
    await capable(true);
    await q(`UPDATE workstations SET hygiene_interval_hours=0 WHERE id=$1`, [w.workstationId]);
    expect(await ctx().services.scheduler.runHousekeeping()).toEqual([]);
    await q(`UPDATE workstations SET hygiene_interval_hours=24 WHERE id=$1`, [w.workstationId]);
    expect(await runs()).toHaveLength(0);
  });
});

describe('after a card is finalized (AC1)', () => {
  it('a cancelled card queues a card_finalized run scoped to its repository, after its worktree.remove', async () => {
    const card = await w.card({ title: 'Goes away' });
    await q(
      `UPDATE cards SET worktree_path='/work/GOES', home_workstation_id=$2, branch_name='b/goes' WHERE id=$1`,
      [card.id, w.workstationId],
    );
    await ok(
      w.t.req('POST', `/api/cards/${card.id}/cancel`, {
        cookie: w.owner.cookie,
        body: { reason: 'not needed' },
      }),
    );
    const list = await q(
      `SELECT type, payload FROM runner_commands WHERE workstation_id=$1 AND type IN ('worktree.remove','housekeeping.run')
        AND (payload->>'path' = '/work/GOES' OR payload->>'cardId' = $2) ORDER BY created_at, id`,
      [w.workstationId, card.id],
    );
    expect(list.map((c) => c.type)).toEqual(['worktree.remove', 'housekeeping.run']);
    expect(list[1]?.payload).toMatchObject({ trigger: 'card_finalized', cardId: card.id });
    expect(list[1]?.payload.spec.repos.map((x: any) => x.repoId)).toEqual([w.repoId]);
    expect(list[1]?.payload.spec.focusCardId).toBe(card.id);
  });

  it('a finalize run is queued even while a scheduled run is pending, but only once per card', async () => {
    expect(await enqueueHousekeeping(ctx().pool, w.workstationId, { trigger: 'schedule' })).toBeTruthy();
    const cardId = randomUUID();
    const a = await enqueueHousekeeping(ctx().pool, w.workstationId, {
      trigger: 'card_finalized',
      cardId,
      repoIds: [w.repoId],
    });
    expect(a).toBeTruthy();
    expect(
      await enqueueHousekeeping(ctx().pool, w.workstationId, {
        trigger: 'card_finalized',
        cardId,
        repoIds: [w.repoId],
      }),
    ).toBeNull();
    expect(await enqueueHousekeeping(ctx().pool, w.workstationId, { trigger: 'schedule' })).toBeNull();
  });
});

async function specNow() {
  const runId = await enqueueHousekeeping(ctx().pool, w.workstationId, { trigger: 'schedule' });
  const [cmd] = await q(`SELECT payload FROM runner_commands WHERE payload->>'runId' = $1`, [runId]);
  return cmd!.payload;
}

function result(payload: any, repo: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const at = new Date().toISOString();
  return {
    runId: payload.runId,
    trigger: 'schedule',
    startedAt: at,
    finishedAt: at,
    report: { repos: [{ repoId: w.repoId, ...repo }] },
    ...extra,
  };
}

const housekeepingRequests = () =>
  q(`SELECT * FROM devops_requests WHERE origin='housekeeping' AND workstation_id=$1 ORDER BY created_at`, [
    w.workstationId,
  ]);

describe('what was left alone (AC3) and the audit record (AC4)', () => {
  it('an unpushed worktree becomes one DevOps request naming card, branch and reason; the same skip again files none', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='housekeeping'`);
    const card = await w.card({ title: 'Has local work' });
    const payload = await specNow();
    const skip = {
      kind: 'worktree',
      cardId: card.id,
      ref: card.ref,
      branch: 'b/local-work',
      path: '/work/LOCAL',
      rule: 'unpushed',
      detail: '2 commit(s) not on origin: abc1234 first',
      needsPerson: true,
    };
    const res = result(payload, { actions: ['fetched'], skipped: [skip] });
    await applyHousekeepingResult(ctx(), w.workstationId, payload, true, res);
    const reqs = await housekeepingRequests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.summary).toContain(card.ref);
    expect(reqs[0]?.summary).toContain('b/local-work');
    expect(reqs[0]?.summary).toContain('commits that are not on origin');
    expect(reqs[0]?.context).toMatchObject({ repoId: w.repoId, rule: 'unpushed', path: '/work/LOCAL' });
    expect(reqs[0]?.card_id).toBe(card.id);
    // deduped
    await applyHousekeepingResult(ctx(), w.workstationId, payload, true, { ...res, runId: randomUUID() });
    expect(await housekeepingRequests()).toHaveLength(1);
    // the audit row of this organization's repositories
    const [row] = await q(`SELECT * FROM housekeeping_runs WHERE id=$1`, [payload.runId]);
    expect(row).toMatchObject({ workstation_id: w.workstationId, trigger: 'schedule', error: null });
    expect(row?.data.repos[0]).toMatchObject({ repoId: w.repoId, synced: ['fetched'] });
    expect(row?.data.repos[0].skipped[0]).toMatchObject({ rule: 'unpushed', path: '/work/LOCAL' });
    const ws = (await q('SELECT housekeeping_last_at FROM workstations WHERE id=$1', [w.workstationId]))[0];
    expect(ws?.housekeeping_last_at).toBeTruthy();
  });

  it('a skip that needs no person files nothing; removed branches are in the audit record', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='housekeeping'`);
    const card = await w.card({ title: 'Done one' });
    const payload = await specNow();
    await applyHousekeepingResult(
      ctx(),
      w.workstationId,
      payload,
      true,
      result(payload, {
        cleaned: [
          {
            cardId: card.id,
            ref: card.ref,
            branch: 'b/done',
            reason: 'merged into main',
            local: true,
            worktree: true,
          },
        ],
        skipped: [
          {
            kind: 'worktree',
            path: '/work/HELD',
            rule: 'held_by_shift',
            detail: 'a shift works in this folder',
            needsPerson: false,
          },
        ],
      }),
    );
    expect(await housekeepingRequests()).toHaveLength(0);
    const [row] = await q(`SELECT * FROM housekeeping_runs WHERE id=$1`, [payload.runId]);
    expect(row?.data.repos[0].removed[0]).toMatchObject({ kind: 'branch', branch: 'b/done' });
    expect(row?.data.repos[0].skipped[0]).toMatchObject({ rule: 'held_by_shift' });
  });

  it('a sync conflict becomes the conflict DevOps request (no request row, no agent behind the run)', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='conflict'`);
    const payload = await specNow();
    await applyHousekeepingResult(
      ctx(),
      w.workstationId,
      payload,
      true,
      result(payload, {
        problem: { kind: 'conflict', detail: 'CONFLICT (content): src/a.ts' },
        skipped: [
          { kind: 'sync', rule: 'sync_conflict', branch: 'main', detail: 'conflict', needsPerson: true },
        ],
      }),
    );
    const conflicts = await q(`SELECT * FROM devops_requests WHERE origin='conflict' AND workstation_id=$1`, [
      w.workstationId,
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.summary).toContain('CONFLICT (content): src/a.ts');
    // and no second housekeeping request for the same thing
    expect((await housekeepingRequests()).filter((x) => x.context?.rule === 'sync_conflict')).toHaveLength(0);
  });

  const conflictResult = (payload: any) =>
    result(payload, {
      problem: { kind: 'conflict', detail: 'CONFLICT (content): src/b.ts' },
      skipped: [
        { kind: 'sync', rule: 'sync_conflict', branch: 'main', detail: 'conflict', needsPerson: true },
      ],
    });
  const conflictDesk = () =>
    q(`SELECT * FROM desk_items WHERE subject_key=$1 ORDER BY created_at`, [
      `housekeeping_conflict:${w.repoId}`,
    ]);
  const conflictRequests = () =>
    q(`SELECT * FROM devops_requests WHERE origin='conflict' AND workstation_id=$1`, [w.workstationId]);
  /** The run's command is answered (no longer in flight), as the gateway does before applying the result. */
  const answered = (payload: any) =>
    q(`UPDATE runner_commands SET status='done', done_at=now() WHERE payload->>'runId' = $1`, [
      payload.runId,
    ]);

  it('a sync conflict with no DevOps engineer: the run is recorded, one pinned Desk item, and the next tick queues nothing', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='conflict'`);
    await q(`DELETE FROM desk_items WHERE subject_key=$1`, [`housekeeping_conflict:${w.repoId}`]);
    await q(
      `UPDATE workstations SET housekeeping_last_at = now() - interval '48 hours', hygiene_interval_hours=24 WHERE id=$1`,
      [w.workstationId],
    );
    await devops(false);
    try {
      const payload = await specNow();
      await answered(payload);
      await applyHousekeepingResult(ctx(), w.workstationId, payload, true, conflictResult(payload));
      const [row] = await q(`SELECT * FROM housekeeping_runs WHERE id=$1`, [payload.runId]);
      expect(row).toMatchObject({ workstation_id: w.workstationId, error: null });
      expect(row?.data.repos[0].skipped[0]).toMatchObject({ rule: 'sync_conflict' });
      expect(await conflictRequests()).toHaveLength(0);
      const items = await conflictDesk();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ pinned: true, subkind: 'conflict_unresolved' });
      expect(items[0]?.body).toContain('CONFLICT (content): src/b.ts');
      // the cadence moved on: the next scheduler tick inside it queues no new run
      expect(await ctx().services.scheduler.runHousekeeping()).toEqual([]);
      expect((await runs()).filter((c) => c.status !== 'done')).toHaveLength(0);
      // the same conflict on the next run: still one open Desk item
      await applyHousekeepingResult(ctx(), w.workstationId, payload, true, {
        ...conflictResult(payload),
        runId: randomUUID(),
      });
      const again = await conflictDesk();
      expect(again).toHaveLength(1);
      // the reason the owner has to act is kept: not rewritten to "DevOps tried 2 times"
      expect(again[0]).toMatchObject({ id: items[0]?.id, title: items[0]?.title, body: items[0]?.body });
      expect(again[0]?.body).toContain('no DevOps engineer');
      expect(again[0]?.body).not.toContain('DevOps tried');
      expect(await conflictRequests()).toHaveLength(0);
      const updates = await q(`SELECT 1 FROM events WHERE stream_id=$1 AND type='DeskItemUpdated'`, [
        `desk-${items[0]?.id}`,
      ]);
      expect(updates).toHaveLength(0);
    } finally {
      await devops(true);
    }
  });

  it("a sync conflict never goes to another organization's DevOps engineer on a shared workstation", async () => {
    await q(`DELETE FROM devops_requests WHERE origin='conflict'`);
    await q(`DELETE FROM desk_items WHERE subject_key=$1`, [`housekeeping_conflict:${w.repoId}`]);
    const otherOrg = await w.t.createOrg(w.owner.id, 'Guest org');
    const engineers = await q(
      `SELECT id, org_id FROM agents WHERE workstation_id=$1 AND role_key='devops' AND is_devops`,
      [w.workstationId],
    );
    expect(engineers.length).toBeGreaterThan(0);
    // The only DevOps engineer on this workstation now works for the other organization.
    await q(`UPDATE agents SET org_id=$2 WHERE workstation_id=$1 AND role_key='devops'`, [
      w.workstationId,
      otherOrg,
    ]);
    try {
      const payload = await specNow();
      await applyHousekeepingResult(ctx(), w.workstationId, payload, true, conflictResult(payload));
      const all = await q(
        `SELECT * FROM devops_requests WHERE workstation_id=$1 AND created_at > now() - interval '1 minute'
        AND (origin='conflict' OR summary LIKE '%src/b.ts%')`,
        [w.workstationId],
      );
      expect(all).toHaveLength(0);
      expect(await conflictDesk()).toHaveLength(1);
      expect(await q(`SELECT 1 FROM housekeeping_runs WHERE id=$1`, [payload.runId])).toHaveLength(1);
    } finally {
      for (const e of engineers) await q(`UPDATE agents SET org_id=$2 WHERE id=$1`, [e.id, e.org_id]);
    }
  });

  it('one conflict request while it is open, and one working-branch conflict Desk item per repository', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='conflict'`);
    await q(`DELETE FROM desk_items WHERE subject_key=$1`, [`housekeeping_conflict:${w.repoId}`]);
    const payload = await specNow();
    const again = () =>
      applyHousekeepingResult(ctx(), w.workstationId, payload, true, {
        ...conflictResult(payload),
        runId: randomUUID(),
      });
    const openItems = async () => (await conflictDesk()).filter((d) => d.status === 'open');
    // first detection: one request, one alert
    await again();
    expect(await conflictRequests()).toHaveLength(1);
    expect(await openItems()).toHaveLength(1);
    // the same conflict again while the request is still queued: nothing new
    await again();
    expect(await conflictRequests()).toHaveLength(1);
    expect(await conflictDesk()).toHaveLength(1);
    // the first attempt failed: attempt 2 updates the one open alert instead of adding one
    await q(`UPDATE devops_requests SET status='failed' WHERE origin='conflict' AND workstation_id=$1`, [
      w.workstationId,
    ]);
    await again();
    expect(await conflictRequests()).toHaveLength(2);
    let items = await conflictDesk();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'open', subkind: 'conflict_attempt' });
    expect(items[0]?.body).toContain('attempt 2 of 2');
    // both attempts failed: the alert is closed and one pinned escalation takes its place
    await q(`UPDATE devops_requests SET status='failed' WHERE origin='conflict' AND workstation_id=$1`, [
      w.workstationId,
    ]);
    await again();
    expect(await conflictRequests()).toHaveLength(2);
    items = await openItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ pinned: true, subkind: 'conflict_unresolved' });
    const escalation = items[0]?.id;
    // a fourth detection: no request, no new item, the escalation is the one open item
    await again();
    expect(await conflictRequests()).toHaveLength(2);
    items = await openItems();
    expect(items.map((d) => d.id)).toEqual([escalation]);
    // a day later the escalation still holds: DevOps does not start again while a person decides
    await q(
      `UPDATE devops_requests SET created_at = now() - interval '25 hours' WHERE origin='conflict' AND workstation_id=$1`,
      [w.workstationId],
    );
    await again();
    expect(await conflictRequests()).toHaveLength(2);
    expect((await openItems()).map((d) => d.id)).toEqual([escalation]);
  });

  it('a result the server cannot apply is still recorded as a failed run, so the next tick waits for the cadence', async () => {
    await q(
      `UPDATE workstations SET housekeeping_last_at = now() - interval '48 hours', hygiene_interval_hours=24 WHERE id=$1`,
      [w.workstationId],
    );
    const payload = await specNow();
    await answered(payload);
    const store = ctx().store;
    const append = store.append.bind(store);
    let failed = false;
    const spy = vi.spyOn(store, 'append').mockImplementation(async (...args) => {
      if (!failed) {
        failed = true;
        throw new Error('append broke');
      }
      return append(...args);
    });
    try {
      await applyHousekeepingResult(
        ctx(),
        w.workstationId,
        payload,
        true,
        result(payload, { actions: ['x'] }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    const [row] = await q(`SELECT * FROM housekeeping_runs WHERE id=$1`, [payload.runId]);
    expect(row?.error).toContain('append broke');
    expect(await ctx().services.scheduler.runHousekeeping()).toEqual([]);
  });

  it('with no DevOps engineer the unsafe removal becomes one pinned Desk item instead', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='housekeeping'`);
    await devops(false);
    try {
      const payload = await specNow();
      const skip = {
        kind: 'worktree',
        path: '/work/DIRTY',
        branch: 'b/dirty',
        rule: 'uncommitted',
        detail: '1 uncommitted file(s): a.txt',
        needsPerson: true,
      };
      await applyHousekeepingResult(
        ctx(),
        w.workstationId,
        payload,
        true,
        result(payload, { skipped: [skip] }),
      );
      await applyHousekeepingResult(ctx(), w.workstationId, payload, true, {
        ...result(payload, { skipped: [skip] }),
        runId: randomUUID(),
      });
      expect(await housekeepingRequests()).toHaveLength(0);
      const items = await q(
        `SELECT * FROM desk_items WHERE subkind='housekeeping_skipped' AND subject_key LIKE $1`,
        [`housekeeping:${w.repoId}:uncommitted:%`],
      );
      expect(items).toHaveLength(1);
      expect(items[0]?.pinned).toBe(true);
      expect(items[0]?.body).toContain('b/dirty');
    } finally {
      await devops(true);
    }
  });

  it('a failed run is recorded with its error', async () => {
    const payload = await specNow();
    await applyHousekeepingResult(ctx(), w.workstationId, payload, false, undefined, 'runner exploded');
    await until(
      async () => (await q(`SELECT 1 FROM housekeeping_runs WHERE id=$1`, [payload.runId]))[0],
      3000,
      'audit row',
    );
    const [row] = await q(`SELECT * FROM housekeeping_runs WHERE id=$1`, [payload.runId]);
    expect(row?.error).toContain('runner exploded');
  });
});

describe("the sweep's worktrees live outside the clone (AC3, AC4)", () => {
  it('a refused worktree outside localPath is attributed by its clone, named by its card, and files one request', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='housekeeping'`);
    const card = await w.card({ title: 'Swept with local work' });
    const path = `/data/worktrees/TOY-${card.ref}`;
    await q(`UPDATE cards SET worktree_path=$2, branch_name='b/swept' WHERE id=$1`, [card.id, path]);
    const payload = await specNow();
    const res = result(
      payload,
      { actions: [] },
      {
        sweep: {
          scanned: 2,
          kept: 0,
          removed: ['/data/worktrees/TOY-gone'],
          removedWorktrees: [{ path: '/data/worktrees/TOY-gone', repoPath: '/tmp/toy', branch: 'b/gone' }],
          dirty: [],
          refused: [
            {
              kind: 'worktree',
              path,
              repoPath: '/tmp/toy/',
              rule: 'unpushed',
              detail: '1 commit(s) are not on origin: abc1234 work',
              needsPerson: true,
            },
            // another clone's worktree is not this repository's
            {
              kind: 'worktree',
              path: '/data/worktrees/OTHER-1',
              repoPath: '/tmp/other',
              rule: 'unpushed',
              detail: 'x',
              needsPerson: true,
            },
          ],
          emptyDirsRemoved: [],
          pruned: 1,
        },
      },
    );
    await applyHousekeepingResult(ctx(), w.workstationId, payload, true, res);
    const reqs = await housekeepingRequests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.card_id).toBe(card.id);
    expect(reqs[0]?.summary).toContain(card.ref);
    expect(reqs[0]?.summary).toContain('b/swept');
    expect(reqs[0]?.summary).toContain('commits that are not on origin');
    expect(reqs[0]?.context).toMatchObject({ repoId: w.repoId, rule: 'unpushed', path });
    const [row] = await q(`SELECT * FROM housekeeping_runs WHERE id=$1`, [payload.runId]);
    expect(row?.data.repos[0].removed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'worktree', path: '/data/worktrees/TOY-gone' }),
      ]),
    );
    expect(row?.data.repos[0].skipped).toEqual([
      expect.objectContaining({ path, cardId: card.id, rule: 'unpushed' }),
    ]);
  });

  it('a cancelled card with unsaved work ends in one request naming card, branch and reason', async () => {
    await q(`DELETE FROM devops_requests WHERE origin='housekeeping'`);
    const card = await w.card({ title: 'Cancelled with unsaved work' });
    const path = `/data/worktrees/TOY-${card.ref}-wip`;
    await q(`UPDATE cards SET worktree_path=$2, home_workstation_id=$3, branch_name='b/wip' WHERE id=$1`, [
      card.id,
      path,
      w.workstationId,
    ]);
    await ok(
      w.t.req('POST', `/api/cards/${card.id}/cancel`, {
        cookie: w.owner.cookie,
        body: { reason: 'dropped' },
      }),
    );
    const [cmd] = await q(
      `SELECT payload FROM runner_commands WHERE workstation_id=$1 AND type='housekeeping.run' AND payload->>'cardId'=$2`,
      [w.workstationId, card.id],
    );
    const finalize = cmd!.payload;
    // the runner kept the worktree (worktree.remove refused it) and its finished-card cleanup reports it
    const skip = {
      kind: 'worktree',
      cardId: card.id,
      ref: card.ref,
      branch: 'b/wip',
      path,
      rule: 'uncommitted',
      detail: '1 uncommitted file(s): wip.txt',
      needsPerson: true,
    };
    await applyHousekeepingResult(ctx(), w.workstationId, finalize, true, {
      ...result(finalize, { skipped: [skip] }),
      trigger: 'card_finalized',
      cardId: card.id,
    });
    // the next scheduled sweep refuses the same folder again: no second request
    await q(`UPDATE runner_commands SET status='done' WHERE workstation_id=$1 AND type='housekeeping.run'`, [
      w.workstationId,
    ]);
    const scheduled = await specNow();
    await applyHousekeepingResult(
      ctx(),
      w.workstationId,
      scheduled,
      true,
      result(
        scheduled,
        {},
        {
          sweep: {
            scanned: 1,
            kept: 0,
            removed: [],
            dirty: [],
            refused: [{ ...skip, cardId: undefined, ref: undefined, repoPath: '/tmp/toy' }],
            emptyDirsRemoved: [],
            pruned: 0,
          },
        },
      ),
    );
    const reqs = await housekeepingRequests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.card_id).toBe(card.id);
    expect(reqs[0]?.summary).toContain(card.ref);
    expect(reqs[0]?.summary).toContain('b/wip');
    expect(reqs[0]?.summary).toContain('uncommitted changes');
  });
});

describe('the project "Commit as" reaches the runner with the check', () => {
  const projectRow = (id: string) => (id === w.repoId ? true : false);

  it('the spec carries the setting for the repository, and null when the project has none', async () => {
    const who = { name: 'Pieter Jordaan', email: 'pieter@example.test' };
    await q(`UPDATE projects SET commit_as=$2 WHERE id=$1`, [w.projectId, JSON.stringify(who)]);
    await q(`DELETE FROM runner_commands WHERE workstation_id=$1 AND type='housekeeping.run'`, [
      w.workstationId,
    ]);
    const withSetting = await specNow();
    const repo = withSetting.spec.repos.find((x: any) => projectRow(x.repoId));
    expect(repo.commitAs).toEqual(who);

    await q(`UPDATE projects SET commit_as=NULL WHERE id=$1`, [w.projectId]);
    await q(`DELETE FROM runner_commands WHERE workstation_id=$1 AND type='housekeeping.run'`, [
      w.workstationId,
    ]);
    const without = await specNow();
    const bare = without.spec.repos.find((x: any) => projectRow(x.repoId));
    // sent as null, not left out: absent means an older server to the runner
    expect('commitAs' in bare).toBe(true);
    expect(bare.commitAs).toBeNull();
  });
});

describe('the "Git error" warning clears once a later check finds the repository in order (AC6)', () => {
  it('an error finding opens on the failed check and is resolved by the clean one', async () => {
    const open = () =>
      q(`SELECT kind, detail FROM hygiene_findings WHERE status='open' AND workstation_id=$1`, [
        w.workstationId,
      ]);
    const failed = await specNow();
    await applyHousekeepingResult(
      ctx(),
      w.workstationId,
      failed,
      true,
      result(failed, {
        problem: { kind: 'error', detail: 'No commit identity is set, so nothing was committed' },
      }),
    );
    expect((await open()).map((f: any) => f.kind)).toContain('error');

    await q(`DELETE FROM runner_commands WHERE workstation_id=$1 AND type='housekeeping.run'`, [
      w.workstationId,
    ]);
    const clean = await specNow();
    await applyHousekeepingResult(ctx(), w.workstationId, clean, true, result(clean, { problem: null }));
    expect(await open()).toHaveLength(0);
  });
});
