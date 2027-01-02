import { FULL_CAPACITY_REPORT, renderFloorReportFallback } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildFloorDigest } from '../src/ceo/digest.ts';
import { platformScan } from '../src/platform-team/detectors.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

// GWP-557: a workstation that keeps refusing shifts as busy is at full capacity. That is one line in the daily report,
// never a bug card, a Desk item or a notification.

let w: World;
let agentId: string;
let cardId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  const agent = await w.hire('Bea', 'builder', 'junior');
  agentId = agent.id ?? agent.agent?.id;
  cardId = (await w.card({ title: 'Waiting for a slot' })).id;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q(`DELETE FROM shifts WHERE outcome='rejected'`);
});

const BUSY = 'busy: 1 shifts already running (limit 1), source: workstation setting';
/** `n` busy refusals on the workstation, evenly spread over `spanMinutes` and ending now. */
async function busyRefusals(n: number, spanMinutes: number, code: string | null = 'busy') {
  const now = w.t.clock.now().getTime();
  for (let i = 0; i < n; i++) {
    const at = new Date(now - spanMinutes * 60_000 + (spanMinutes * 60_000 * i) / Math.max(1, n - 1));
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, outcome, rejection_reason, rejection_code, runtime, model, started_at, ended_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'card', 'build', 'ended', 'rejected', $5, $6, 'mock', 'mock', $7, $7)`,
      [w.owner.id, agentId, w.workstationId, cardId, BUSY, code, at],
    );
  }
}
const digest = () => buildFloorDigest(w.t.app.ctx.pool, w.owner.id, w.t.clock.now(), '2026-12-23');

describe('busy refusals in the daily report', () => {
  it('sustained busy refusals give exactly one line for the workstation, and nothing else', async () => {
    await busyRefusals(12, 90);
    const d = await digest();
    expect(d.fullCapacity).toHaveLength(1);
    expect(d.fullCapacity?.[0]).toMatchObject({ refusals: 12, hours: 2 });
    const lines = renderFloorReportFallback(d)
      .split('\n')
      .filter((l) => l.includes('as busy'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('refused 12 shifts as busy over the last 2 hours: it is at full capacity.');

    // no bug card, Desk item or notification comes from it
    const desk = (await q(`SELECT count(*)::int AS n FROM desk_items`))[0]!.n;
    const pushes = (await q(`SELECT count(*)::int AS n FROM push_deliveries`))[0]!.n;
    await platformScan(w.t.app.ctx);
    await digest();
    expect(await q(`SELECT 1 FROM platform_bugs`)).toHaveLength(0);
    expect((await q(`SELECT count(*)::int AS n FROM desk_items`))[0]!.n).toBe(desk);
    expect((await q(`SELECT count(*)::int AS n FROM push_deliveries`))[0]!.n).toBe(pushes);
  });

  it('one short burst is not sustained', async () => {
    await busyRefusals(12, 5);
    expect((await digest()).fullCapacity).toEqual([]);
  });

  it('too few refusals, or refusals for another reason, are not listed', async () => {
    await busyRefusals(FULL_CAPACITY_REPORT.minRefusals - 1, 120);
    expect((await digest()).fullCapacity).toEqual([]);
    await busyRefusals(12, 120, 'worktree_failed');
    expect((await digest()).fullCapacity).toEqual([]);
  });

  it('refusals older than the look-back do not count', async () => {
    await busyRefusals(12, 90);
    await q(`UPDATE shifts SET ended_at = ended_at - make_interval(hours => $1) WHERE outcome='rejected'`, [
      FULL_CAPACITY_REPORT.lookbackHours,
    ]);
    expect((await digest()).fullCapacity).toEqual([]);
  });
});
