import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { orderGateRefusal, queueExecute } from '../src/commands/finalize.ts';
import { agentView, isCandidate } from '../src/dispatcher/candidates.ts';
import { claimStack } from '../src/dispatcher/claim.ts';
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
    // fresh and stacked: A (not landed) no longer holds B at a build-ahead stage
    expect(fresh).toBe(true);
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

const caps = (list: string[]) =>
  q(
    `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (workstation_id) DO UPDATE SET capabilities = EXCLUDED.capabilities`,
    [w.workstationId, list],
  );
/** A card in Test that passed review at `sha`, its branch on this workstation. */
const passedReview = (id: string, sha: string) =>
  q(
    `UPDATE cards SET stage='test', status='blocked', head_sha=$2, reviewed_sha=$2, branch_name=$3,
                      home_workstation_id=$4 WHERE id=$1`,
    [id, sha, `card/${id.slice(0, 8)}`, w.workstationId],
  );
const append = async (card: { id: string }, type: string, payload: Record<string, unknown>) => {
  const row = await cardRow(card.id);
  await ctx().store.append([
    {
      streamId: streamId.card(card.id),
      event: { type, payload } as never,
      actor: SYSTEM_ACTOR,
      scope: projectScope(row.org_id, row.project_id),
    },
  ]);
};

describe("build ahead: when a 'needs the code' card may be built on its dependency's branch", () => {
  it('B waits while A is not reviewed; once A passed review its first build is cut from A at the reviewed commit', async () => {
    await reset();
    await caps(['stack:1']);
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const a = await w.card({ title: 'Base work' });
    const b = await w.card({ title: 'Needs its code', dependencies: [a.id] });
    await at(b.id, 'build');
    // A in build, in review, or approved once while still in review (a large card): B waits
    for (const stage of ['build', 'review']) {
      await q(
        `UPDATE cards SET stage=$2, head_sha=$3, reviewed_sha=$3, branch_name='card/a', home_workstation_id=$4
                WHERE id=$1`,
        [a.id, stage, SHA_A, w.workstationId],
      );
      expect(await isCandidate(ctx().pool, await viewOf(builder.id), b.id)).toBe(false);
    }
    // A passed review (in Test, reviewed commit = head): B may be built
    await passedReview(a.id, SHA_A);
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), b.id)).toBe(true);
    const stack = await claimStack(ctx().pool, await cardRow(b.id), 'build', true, w.workstationId);
    expect(stack?.spec).toMatchObject({ baseCardId: a.id, baseCardRef: a.ref, baseSha: SHA_A });
    expect(stack?.home).toBe(w.workstationId);
    // A's head moved after its review (a test commit not yet carried): no new stack on it
    await q(`UPDATE cards SET head_sha=$2 WHERE id=$1`, [a.id, SHA_A2]);
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), b.id)).toBe(false);
    expect(await claimStack(ctx().pool, await cardRow(b.id), 'build', true, w.workstationId)).toBeNull();
  });

  it("only on A's workstation, with a runner that builds ahead, and only before B has a branch of its own", async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const a = await w.card({ title: 'Base work' });
    const b = await w.card({ title: 'Needs its code', dependencies: [a.id] });
    await at(b.id, 'build');
    await passedReview(a.id, SHA_A);
    await caps([]);
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), b.id)).toBe(false);
    await caps(['stack:1']);
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), b.id)).toBe(true);
    await q(`UPDATE cards SET home_workstation_id=NULL WHERE id=$1`, [a.id]);
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), b.id)).toBe(false);
    await q(`UPDATE cards SET home_workstation_id=$2 WHERE id=$1`, [a.id, w.workstationId]);
    // B already has its own branch (built before the order was set): it waits as today
    await q(`UPDATE cards SET worktree_path='/tmp/b', branch_name='card/b' WHERE id=$1`, [b.id]);
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), b.id)).toBe(false);
  });

  it('several open dependencies: stacked only when they lie on one chain (A <- B <- C), else C waits', async () => {
    await reset();
    await caps(['stack:1']);
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const a = await w.card({ title: 'A' });
    const b = await w.card({ title: 'B', dependencies: [a.id] });
    const c = await w.card({ title: 'C', dependencies: [a.id, b.id] });
    await passedReview(a.id, SHA_A);
    await at(c.id, 'build');
    // B not stacked yet and not reviewed: C waits (A alone is not enough, B holds it)
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), c.id)).toBe(false);
    // B built on A and passed review: C is built on B (B contains A)
    await passedReview(b.id, SHA_A2);
    await q(
      `UPDATE cards SET stack_base_card_id=$2, stack_base_sha=$3, stack_chain=ARRAY[$2]::uuid[] WHERE id=$1`,
      [b.id, a.id, SHA_A],
    );
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), c.id)).toBe(true);
    const stack = await claimStack(ctx().pool, await cardRow(c.id), 'build', true, w.workstationId);
    expect(stack?.spec).toMatchObject({ baseCardId: b.id, baseSha: SHA_A2 });
    // an unrelated open 'needs the code' dependency D: C waits
    const d = await w.card({ title: 'D' });
    await q(`INSERT INTO card_dependencies (card_id, depends_on_card_id, kind) VALUES ($1,$2,'code')`, [
      c.id,
      d.id,
    ]);
    expect(await isCandidate(ctx().pool, await viewOf(builder.id), c.id)).toBe(false);
    expect(await claimStack(ctx().pool, await cardRow(c.id), 'build', true, w.workstationId)).toBeNull();
  });

  it('records the stack, follows the base card, and unstacks on the working branch (projections)', async () => {
    await reset();
    const { a, b } = await stacked();
    await q(`UPDATE cards SET stack_base_card_id=NULL, stack_base_sha=NULL, stack_chain='{}' WHERE id=$1`, [
      b.id,
    ]);
    await append(b, 'CardStacked', { cardId: b.id, baseCardId: a.id, baseSha: SHA_A, chain: [a.id] });
    let row = await cardRow(b.id);
    expect(row.stack_base_card_id).toBe(a.id);
    expect(row.stack_base_sha).toBe(SHA_A);
    expect(row.stack_chain).toEqual([a.id]);
    expect(row.stacked_at).not.toBeNull();
    await at(b.id, 'test');
    await append(b, 'CardRestackRequested', {
      cardId: b.id,
      baseCardId: a.id,
      from: SHA_A,
      onto: SHA_A2,
      reason: 'base_moved',
    });
    expect((await cardRow(b.id)).stack_restack_pending_at).not.toBeNull();
    // the tree changed: B goes back to Build on A's new head
    await append(b, 'CardRestacked', {
      cardId: b.id,
      baseCardId: a.id,
      from: SHA_A,
      onto: { sha: SHA_A2 },
      headFrom: 'c'.repeat(40),
      headTo: 'd'.repeat(40),
      treeSame: false,
      recheck: true,
      fromStage: 'test',
      requestedAt: new Date().toISOString(),
    });
    row = await cardRow(b.id);
    expect(row).toMatchObject({
      stage: 'build',
      stack_base_sha: SHA_A2,
      stack_restack_pending_at: null,
      head_sha: 'd'.repeat(40),
    });
    // a conflicted update onto the working branch: B waits in Build with the target recorded
    await append(b, 'RebaseConflict', {
      cardId: b.id,
      stage: 'build',
      baseBranch: 'development',
      conflictedFiles: ['x.ts'],
      realConflict: true,
      stack: { baseCardId: a.id, onto: 'working' },
    });
    expect((await cardRow(b.id)).stack_conflict_onto).toBe('working');
    // onto the working branch with the same tree: unstacked, and it counts as verified then
    const requestedAt = new Date().toISOString();
    await append(b, 'CardRestacked', {
      cardId: b.id,
      baseCardId: a.id,
      from: SHA_A2,
      onto: { working: 'e'.repeat(40) },
      headFrom: 'd'.repeat(40),
      headTo: 'f'.repeat(40),
      treeSame: true,
      recheck: false,
      fromStage: 'build',
      requestedAt,
    });
    row = await cardRow(b.id);
    expect(row).toMatchObject({ stack_base_card_id: null, stack_base_sha: null, stack_conflict_onto: null });
    expect(new Date(row.stack_verified_at).toISOString()).toBe(requestedAt);
    // a failed update clears the request and backs off
    await append(b, 'CardRestackFailed', { cardId: b.id, reason: 'git', detail: '' });
    expect((await cardRow(b.id)).retry_after).not.toBeNull();
  });
});
