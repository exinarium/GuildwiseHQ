import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeRecommendations } from '../src/hr/recommendations.ts';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * Growth: Ada's HR recommendation `add_to_role` asks for one more person of a role when cards wait for it while there is
 * room, or one reviewer holds up several cards, and quotes the numbers. It never proposes removing anyone.
 */
let w: World;
let r: FakeRunner;
const ids: Record<string, string> = {};

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  // the computer reports its AI account, so the room on the AI plan is known or at least not "none"
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  for (const [name, role, seniority] of [
    ['Ben', 'ba', 'senior'],
    ['Bea', 'builder', 'junior'],
    ['Rex', 'reviewer', 'senior'],
  ] as const) {
    await w.hire(name, role, seniority);
    ids[name] = (await q(`SELECT id FROM agents WHERE name=$1`, [name]))[0]!.id as string;
  }
  await appoint(w);
  await wakeNow(w);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const at = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000);

/** A card at the stage of `role`, queued `minutesAgo` before now (unclaimed), or claimed by `claimedBy`. */
async function cardFor(role: string, minutesAgo: number, claimedBy?: string): Promise<string> {
  const c = await w.card();
  const st = (
    await q(
      `SELECT stage_id FROM workflow_stages st JOIN cards c ON c.workflow_version_id = st.workflow_version_id
        WHERE c.id=$1 AND st.kind='agent' AND st.claim_role=$2 ORDER BY st.ordinal LIMIT 1`,
      [c.id, role],
    )
  )[0]!.stage_id as string;
  await q(
    `UPDATE cards SET stage=$2, status='queued', queued_at=$3, retry_after=NULL,
            claim_id=$4, claimed_by_agent_id=$5 WHERE id=$1`,
    [c.id, st, at(-minutesAgo), claimedBy ? randomUUID() : null, claimedBy ?? null],
  );
  return c.id as string;
}
const clearCards = () =>
  q(`UPDATE cards SET status='done', claim_id=NULL, claimed_by_agent_id=NULL WHERE project_id=$1`, [
    w.projectId,
  ]);
const grow = async () =>
  (await computeRecommendations(w.t.app.ctx, w.owner.id, at(0))).filter((r) => r.kind === 'add_to_role');

describe('add_to_role', () => {
  it('proposes nothing without pressure', async () => {
    await clearCards();
    await cardFor('builder', 45); // waits long, but the builder is free
    expect(await grow()).toEqual([]);
  });

  it('proposes one builder when a card waits 30 minutes or more while every builder is busy, and quotes the numbers', async () => {
    await clearCards();
    await cardFor('builder', 0, ids.Bea); // Bea is busy
    await cardFor('builder', 42);
    await cardFor('builder', 10);
    const recs = await grow();
    expect(recs).toHaveLength(1);
    const r = recs[0]!;
    expect(r.id).toBe(`add_to_role:${w.projectId}:builder`);
    expect(r.roleKey).toBe('builder');
    expect(r.title).toBe('TOY: add a builder');
    expect(r.action).toEqual({ type: 'none' });
    const m = Object.fromEntries(r.evidence.metrics.map((x) => [x.label, x.value]));
    expect(Object.entries(m).find(([k]) => k.startsWith('Waiting at'))?.[1]).toBe(
      '2 cards, the oldest 42 minutes',
    );
    expect(m['Busy share Bea']).toMatch(/^\d+% over \d+ days$/);
    expect(Object.keys(m).some((k) => k.startsWith('Computer '))).toBe(true);
    expect(m['AI plan']).toBeDefined();
  });

  it('proposes nothing while the oldest card has waited less than 30 minutes', async () => {
    await clearCards();
    await cardFor('builder', 0, ids.Bea);
    await cardFor('builder', 20);
    expect(await grow()).toEqual([]);
  });

  it('proposes one reviewer when the only reviewer holds up two cards for 15 minutes or more', async () => {
    await clearCards();
    await cardFor('reviewer', 0, ids.Rex);
    await cardFor('reviewer', 20);
    await cardFor('reviewer', 16);
    const recs = await grow();
    expect(recs.map((r) => r.roleKey)).toEqual(['reviewer']);
    expect(recs[0]!.summary).toContain('Rex is the only reviewer and holds up 2 cards');
  });

  it('a hire that cites the recommendation is allowed and its message quotes the numbers', async () => {
    await clearCards();
    await cardFor('builder', 0, ids.Bea);
    await cardFor('builder', 42);
    const shiftId = (await startCeoShift(w, r)).shiftId;
    const resp = await act(
      r,
      shiftId,
      'hire',
      { role: 'builder', seniority: 'junior', workstation: 'Desk', projects: 'TOY', name: 'Gia' },
      { evidence: [`hr:add_to_role:${w.projectId}:builder`], key: 'grow-1' },
    );
    expect(resp.ok, JSON.stringify(resp)).toBe(true);
    expect(resp.result.status, JSON.stringify(resp.result)).toBe('executed');
    expect(resp.result.message).toContain('Gia is hired (junior builder) for TOY: Waiting at');
    expect(resp.result.message).toContain('1 card, the oldest 42 minutes');
    expect(resp.result.message).toContain('Busy share Bea');
    expect(resp.result.message).toContain('AI plan');
  });

  it('proposes nothing for a role nobody has (a staffing gap) or at the per-role limit, and never a removal', async () => {
    await clearCards();
    await cardFor('builder', 0, ids.Bea);
    await cardFor('builder', 45);
    await w.hire('Bo', 'builder', 'junior');
    for (const name of ['Gia', 'Bo']) {
      const id = (await q(`SELECT id FROM agents WHERE name=$1`, [name]))[0]!.id as string;
      await cardFor('builder', 0, id);
    }
    // three builders, all busy (the default per-role limit): a fourth would be refused, so none is proposed
    expect(await grow()).toEqual([]);
    const all = await computeRecommendations(w.t.app.ctx, w.owner.id, at(0));
    expect(all.filter((r) => r.kind === 'add_to_role' && r.action.type !== 'none')).toEqual([]);
  });
});
