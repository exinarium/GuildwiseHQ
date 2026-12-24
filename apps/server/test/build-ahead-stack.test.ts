import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orderGateRefusal, queueExecute } from '../src/commands/finalize.ts';
import { agentView, isCandidate } from '../src/dispatcher/candidates.ts';
import { orderGate } from '../src/dispatcher/dependencies.ts';
import { orderGatePass } from '../src/dispatcher/order-gate.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, type World } from './helpers/world.ts';

// Build ahead on 'needs the code': a card built on another card's branch (stacked) never lands while it is stacked,
// never goes to Finalize, and works only while it is up to date with that card's reviewed head.

let w: World;
beforeAll(async () => {
  w = await createWorld({ listen: false, env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, lean: true });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const cardRow = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0]!;
const viewOf = async (agentId: string) =>
  agentView((await q('SELECT * FROM agents WHERE id=$1', [agentId]))[0]!, []);
const SHA_A = 'a'.repeat(40);
const SHA_A2 = 'b'.repeat(40);

async function reset() {
  await q(
    'TRUNCATE cards, card_dependencies, card_handoffs, card_transitions, shifts, threads, thread_messages, agents CASCADE',
  );
  await q('UPDATE projects SET next_card_number = 1, test_without_environment = true');
  await markOnline(w.t, w.workstationId, {
    repoIds: (await q('SELECT id FROM project_repos')).map((r) => r.id),
  });
}

/** A passed review at SHA_A (in Test); B needs its code and is built on A's branch at SHA_A. */
async function stacked() {
  const t = {
    builder: await w.hire('Bea', 'builder', 'senior', { capacity: 4 }),
    reviewer: await w.hire('Rex', 'reviewer', 'senior', { capacity: 4 }),
    ba: await w.hire('Bo', 'ba', 'senior', { capacity: 4 }),
  };
  const a = await w.card({ title: 'Base work' });
  await q(`UPDATE cards SET stage='test', status='blocked', head_sha=$2, reviewed_sha=$2 WHERE id=$1`, [
    a.id,
    SHA_A,
  ]);
  const b = await w.card({ title: 'Builds on it', dependencies: [a.id] });
  await q(
    `UPDATE cards SET stack_base_card_id=$2, stack_base_sha=$3, stack_chain=ARRAY[$2]::uuid[], stacked_at=now()
      WHERE id=$1`,
    [b.id, a.id, SHA_A],
  );
  return { t, a, b };
}
const at = (id: string, stage: string) =>
  q(
    `UPDATE cards SET stage=$2, status='queued', claim_id=NULL, affinity_agent_id=NULL, affinity_until=NULL WHERE id=$1`,
    [id, stage],
  );
const land = (id: string) =>
  q(
    `UPDATE cards SET stage='done', status='done', merged_into_working_at=now() - interval '1 minute',
                      landed_at=now() - interval '1 minute' WHERE id=$1`,
    [id],
  );

describe('build ahead: a stacked card', () => {
  it('is refused on every landing path while stacked, also when its base card landed or was cancelled', async () => {
    await reset();
    const { a, b } = await stacked();
    await at(b.id, 'finalize');
    expect((await orderGate(ctx().pool, { id: b.id })).stackedOn).toEqual({ ref: a.ref, sha: SHA_A });
    expect((await orderGateRefusal(ctx().pool, await cardRow(b.id)))?.code).toBe('stacked_unlanded');
    await expect(queueExecute(ctx().pool as never, await cardRow(b.id), 'merge')).rejects.toThrow(
      /built on .*'s branch/,
    );
    await land(a.id);
    expect((await orderGateRefusal(ctx().pool, await cardRow(b.id)))?.code).toBe('stacked_unlanded');
    await q(`UPDATE cards SET status='cancelled', merged_into_working_at=NULL WHERE id=$1`, [a.id]);
    expect((await orderGateRefusal(ctx().pool, await cardRow(b.id)))?.code).toBe('stacked_unlanded');
    // moved onto the working branch (unstacked) after A landed: the gate is GWP-611's again
    await land(a.id);
    await q(`UPDATE cards SET stack_base_card_id=NULL, stack_base_sha=NULL, stack_chain='{}' WHERE id=$1`, [
      b.id,
    ]);
    expect((await orderGateRefusal(ctx().pool, await cardRow(b.id)))?.code).not.toBe('stacked_unlanded');
  });

  it('is never offered Finalize, and the re-check pass of the order gate leaves it alone', async () => {
    await reset();
    const { t, a, b } = await stacked();
    await land(a.id);
    await at(b.id, 'finalize');
    expect(await isCandidate(ctx().pool, await viewOf(t.ba.id), b.id)).toBe(false);
    expect(await orderGatePass(ctx())).toBe(0);
    expect((await cardRow(b.id)).stage).toBe('finalize');
  });

  it("works at a build-ahead stage only while it is up to date with its base card's reviewed head", async () => {
    await reset();
    const { t, a, b } = await stacked();
    await at(b.id, 'review');
    expect((await cardRow(b.id)).stack_base_card_id).toBe(a.id);
    // the dependency on A still holds every stage until the exception of the dispatcher is in place; the freshness
    // clause alone is tested here: an unstacked twin at review is held by the dependency, not by the stack
    const fresh = await isCandidate(ctx().pool, await viewOf(t.reviewer.id), b.id);
    // A gets a new commit (head moved, not yet reviewed): B is stale whatever the dependency rule says
    await q(`UPDATE cards SET head_sha=$2 WHERE id=$1`, [a.id, SHA_A2]);
    expect(await isCandidate(ctx().pool, await viewOf(t.reviewer.id), b.id)).toBe(false);
    // A passed review again at its new head, B not yet moved: still stale
    await q(`UPDATE cards SET reviewed_sha=$2 WHERE id=$1`, [a.id, SHA_A2]);
    expect(await isCandidate(ctx().pool, await viewOf(t.reviewer.id), b.id)).toBe(false);
    // B moved onto the new head with an update pending: still not dispatched
    await q(`UPDATE cards SET stack_base_sha=$2, stack_restack_pending_at=now() WHERE id=$1`, [b.id, SHA_A2]);
    expect(await isCandidate(ctx().pool, await viewOf(t.reviewer.id), b.id)).toBe(false);
    await q(`UPDATE cards SET stack_restack_pending_at=NULL WHERE id=$1`, [b.id]);
    expect(await isCandidate(ctx().pool, await viewOf(t.reviewer.id), b.id)).toBe(fresh);
  });

  it('a card that is not stacked is dispatched exactly as before', async () => {
    await reset();
    const t = { builder: await w.hire('Bea', 'builder', 'senior', { capacity: 4 }) };
    const c = await w.card({ title: 'Plain card' });
    await at(c.id, 'build');
    expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), c.id)).toBe(true);
    expect(await orderGateRefusal(ctx().pool, await cardRow(c.id))).toBeNull();
  });
});
