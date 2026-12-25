import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rejectionLimitOf } from '../src/commands/shifts.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { cardRow, pipeline } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

// Lean Team v3 (S1b), section 9 "Rejection storm on a broken worktree": every worktree_failed kind backs off, and three
// identical rejections raise one desk item.

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const DETAIL = 'git worktree add failed: fatal: a branch named card/x is already checked out';
const items = () =>
  q(`SELECT id, status, repeat_count, title FROM desk_items WHERE subkind='worktree_rejections'`);
const reject = (agent: string, reason: string, extra: Record<string, unknown>) => {
  w.t.app.ctx.services.dispatcher.cooldown.clear(); // the agent's own 30 s pause after a rejection
  return p.reject(agent, reason, extra);
};
const dispatch = async () => {
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await q('UPDATE workstations SET last_seen_at=$1 WHERE connected', [w.t.clock.now()]);
  await r.barrier();
  await w.t.app.ctx.services.dispatcher.run();
  await r.barrier();
};

describe('a card whose worktree cannot be made', () => {
  it('backs off after every rejection (not only a missing branch), and raises one desk item after three identical ones', async () => {
    await freshState();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Broken worktree' });

    // 1st rejection: held back, no desk item yet
    await reject('Bea', 'worktree_failed', { detail: DETAIL });
    let c = await cardRow(card.id);
    expect(c.retry_failures).toBe(1);
    expect(new Date(c.retry_after).getTime()).toBeGreaterThan(w.t.clock.now().getTime());
    expect(c.last_rejection).toMatchObject({ reason: 'worktree_failed' });
    const starts = r.of('shift.start').length;
    await dispatch();
    expect(r.of('shift.start').length).toBe(starts); // the dispatcher does not claim it again every tick
    expect(await items()).toHaveLength(0);

    // the reason is on the shift
    const shift = (await q(`SELECT rejection_reason, outcome FROM shifts WHERE card_id=$1`, [card.id]))[0]!;
    expect(shift.outcome).toBe('rejected');
    expect(shift.rejection_reason).toContain('worktree_failed');
    expect(shift.rejection_reason).toContain('already checked out');

    // 2nd: still no item. The back-off ends (time passes), the card is offered again.
    await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
    await reject('Bea', 'worktree_failed', { detail: DETAIL });
    expect((await cardRow(card.id)).retry_failures).toBe(2);
    expect(await items()).toHaveLength(0);

    // 3rd identical: one desk item, linked to the card
    await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
    await reject('Bea', 'worktree_failed', { detail: DETAIL });
    c = await cardRow(card.id);
    expect(c.retry_failures).toBe(3);
    const open = await items();
    expect(open).toHaveLength(1);
    expect(open[0]?.title).toContain('keeps being turned away');

    // a 4th does not make a second item, it counts on the first
    await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
    await reject('Bea', 'worktree_failed', { detail: DETAIL });
    const after = await items();
    expect(after).toHaveLength(1);
    expect(after[0]?.repeat_count).toBe(2);
  });

  it('disk_full: every rejection backs off (no retry storm) and three identical ones raise exactly one coalesced desk item', async () => {
    await freshState();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Disk full' });
    const FULL = 'disk_full: No space left on device (os error 28) while checking out card/x';
    for (let n = 1; n <= 3; n++) {
      await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
      await reject('Bea', 'worktree_failed', { detail: FULL });
      const c = await cardRow(card.id);
      expect(c.retry_failures).toBe(n);
      expect(c.last_rejection).toMatchObject({ reason: 'worktree_failed' });
      expect(new Date(c.retry_after).getTime(), `back-off after rejection ${n}`).toBeGreaterThan(
        w.t.clock.now().getTime(),
      );
      // while it backs off the dispatcher does not offer the card again
      const starts = r.of('shift.start').length;
      await dispatch();
      expect(r.of('shift.start').length).toBe(starts);
      expect(await items()).toHaveLength(n < 3 ? 0 : 1);
    }
    const open = await items();
    expect(open).toHaveLength(1);
    expect(open[0]?.repeat_count).toBe(1);
    expect(open[0]?.status).toBe('open');
  });

  it('different reasons do not add up to one storm', async () => {
    await freshState();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Mixed rejections' });
    await reject('Bea', 'worktree_failed', { detail: 'one cause' });
    await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
    await reject('Bea', 'repo_missing', { detail: 'another cause' });
    await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
    await reject('Bea', 'worktree_failed', { detail: 'a third cause' });
    expect(await items()).toHaveLength(0);
  });
});

// GWP-557: a busy refusal is a workstation at its shift limit, not a defect.
describe('a shift refused as busy', () => {
  const CAPACITY = { limit: 1, source: 'workstation_setting', running: 1, holders: [] };
  const conn = () => w.t.app.ctx.services.runners.get(w.workstationId)!;

  it('stores the structured code, never backs off, raises no Desk item, and holds the workstation as full', async () => {
    await freshState();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Full workstation' });
    for (let i = 0; i < 4; i++) {
      delete conn().busyUntil; // the hold of the previous refusal, so the next offer is made
      await reject('Bea', 'busy', { detail: '1 shifts already running (limit 1)', capacity: CAPACITY });
    }
    const rows = await q(
      `SELECT rejection_reason, rejection_code, rejection_limit FROM shifts WHERE card_id=$1`,
      [card.id],
    );
    expect(rows).toHaveLength(4);
    for (const s of rows) {
      expect(s.rejection_code).toBe('busy');
      expect(s.rejection_limit).toBe('shifts'); // an older runner: busy with its capacity is the shift limit
      expect(s.rejection_reason).toContain('already running');
    }
    const c = await cardRow(card.id);
    expect(c.retry_failures ?? 0).toBe(0);
    expect(c.retry_after).toBeNull();
    expect(await items()).toHaveLength(0);
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='platform_bug'`)).toHaveLength(0);

    // the busy hold: the card is not offered again until a heartbeat shows a free slot
    expect(conn().busyUntil).toBeGreaterThan(w.t.clock.now().getTime());
    const starts = r.of('shift.start').length;
    await dispatch();
    expect(r.of('shift.start').length).toBe(starts);
    r.send('heartbeat', { activeShifts: [], load: { runningShifts: 0 } });
    await r.barrier();
    expect(conn().busyUntil).toBeUndefined();
    await dispatch();
    expect(r.of('shift.start').length).toBe(starts + 1);
  });
});

describe('rejectionLimitOf', () => {
  it('atLimit wins; the older-runner rules; null when it is not a limit', () => {
    expect(rejectionLimitOf({ reason: 'worktree_failed', atLimit: 'disk' }, true)).toBe('disk');
    expect(rejectionLimitOf({ reason: 'busy', atLimit: 'shifts' }, false)).toBe('shifts');
    expect(rejectionLimitOf({ reason: 'busy', capacity: { limit: 1 } }, false)).toBe('shifts');
    expect(rejectionLimitOf({ reason: 'busy' }, false)).toBe('unreported');
    expect(rejectionLimitOf({ reason: 'busy', capacity: { limit: 1 } }, true)).toBeNull();
    expect(rejectionLimitOf({ reason: 'busy' }, true)).toBeNull();
    expect(rejectionLimitOf({ reason: 'worktree_failed' }, false)).toBeNull();
  });
});

// GWP-579: an expired sign-in or a missing runtime is a state of the workstation, never a platform rejection storm. The
// owner is still told: the card message for an expired sign-in, the card's Desk item for a missing runtime.
describe('a shift refused for an expired sign-in or a missing runtime', () => {
  const said = (cardId: string, text: string) =>
    q(`SELECT 1 FROM events WHERE stream_id LIKE $1 AND payload::text LIKE $2`, [`%${cardId}%`, `%${text}%`]);
  // The refusal marks the sign-in out on the workstation; the next offer needs it back, as after a new sign-in.
  const signedIn = async () =>
    (await q('SELECT runtimes FROM workstations WHERE id=$1', [w.workstationId]))[0]?.runtimes;
  const signInAgain = (runtimes: unknown) =>
    q('UPDATE workstations SET runtimes=$2 WHERE id=$1', [w.workstationId, JSON.stringify(runtimes)]);

  it('auth_expired: the code is stored, the owner is told on the card, no Desk item and no platform storm', async () => {
    await freshState();
    await w.hire('Cy', 'builder', 'junior');
    const card = await w.card({ title: 'Expired sign-in' });
    const runtimes = await signedIn();
    for (let i = 0; i < 4; i++) {
      await signInAgain(runtimes);
      await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
      await reject('Cy', 'auth_expired', { detail: 'OAuth session expired' });
    }
    const rows = await q(`SELECT rejection_code FROM shifts WHERE card_id=$1`, [card.id]);
    expect(rows).toHaveLength(4);
    for (const s of rows) expect(s.rejection_code).toBe('auth_expired');
    expect((await said(card.id, 'login on this workstation has expired')).length).toBeGreaterThan(0);
    expect(await items()).toHaveLength(0);
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='platform_bug'`)).toHaveLength(0);
  });

  it("runtime_unavailable: the code is stored and the card's Desk item still tells the owner the runtime is missing", async () => {
    await freshState();
    await w.hire('Cy', 'builder', 'junior');
    const card = await w.card({ title: 'Missing runtime' });
    const runtimes = await signedIn();
    for (let i = 0; i < 3; i++) {
      await signInAgain(runtimes);
      await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
      await reject('Cy', 'runtime_unavailable', { detail: 'runtime codex is not available' });
    }
    const rows = await q(`SELECT rejection_code FROM shifts WHERE card_id=$1`, [card.id]);
    expect(rows).toHaveLength(3);
    for (const s of rows) expect(s.rejection_code).toBe('runtime_unavailable');
    const open = await items();
    expect(open).toHaveLength(1);
    expect(open[0]?.title).toContain('keeps being turned away');
    expect(await q(`SELECT 1 FROM desk_items WHERE subkind='platform_bug'`)).toHaveLength(0);
  });
});
