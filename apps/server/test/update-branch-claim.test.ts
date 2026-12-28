import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branchUpdateConflictMessage } from '../src/commands/shifts.ts';
import { claim } from '../src/dispatcher/claim.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, type World } from './helpers/world.ts';

// A build claim asks the runner to bring the card branch up to date with origin's working branch first
// (`prepare.updateBranch`); never for a stacked card, a card in another card's worktree, another stage, or when the
// pre-shift rebase already runs.

let w: World;
beforeAll(async () => {
  w = await createWorld({ listen: false, env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, lean: true });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const SHA_A = 'a'.repeat(40);

async function reset() {
  await q(
    'TRUNCATE cards, card_dependencies, card_handoffs, card_transitions, shifts, threads, thread_messages, agents CASCADE',
  );
  await q('UPDATE projects SET next_card_number = 1, test_without_environment = true');
  await markOnline(w.t, w.workstationId, {
    repoIds: (await q('SELECT id FROM project_repos')).map((r) => r.id),
  });
}

const at = (id: string, stage: string) =>
  q(
    `UPDATE cards SET stage=$2, status='queued', claim_id=NULL, affinity_agent_id=NULL, affinity_until=NULL WHERE id=$1`,
    [id, stage],
  );

/** Claims the card for `agentId` and puts it back in the queue (the claim's result is what the test reads). */
async function claimOnce(cardId: string, agentId: string, stage: string) {
  const r = await claim(ctx(), { cardId, agentId, expectedStage: stage });
  expect(r).not.toBeNull();
  await q(
    `UPDATE cards SET claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
            status='queued' WHERE id=$1`,
    [cardId],
  );
  return r!;
}

const workingBranch = async () => {
  const repo = (await q('SELECT working_branch FROM project_repos LIMIT 1'))[0];
  const project = (await q('SELECT working_branch FROM projects LIMIT 1'))[0];
  return (repo?.working_branch ?? project?.working_branch) as string;
};

describe('the build claim asks for the card branch to be brought up to date', () => {
  it('a first build on a branch the design cut earlier (worktree reused), and a rework build', async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const c = await w.card({ title: 'Designed early' });
    await q(
      `UPDATE cards SET worktree_path='/w/c', branch_name='c-branch', home_workstation_id=$2 WHERE id=$1`,
      [c.id, w.workstationId],
    );
    await at(c.id, 'build');
    const first = await claimOnce(c.id, builder.id, 'build');
    expect(first.worktree?.created).toBe(false);
    expect(first.rebase).toBe(false);
    expect(first.updateBranch).toEqual({ workingBranch: await workingBranch() });
    // sent back from review to a rework build: the same rule
    await at(c.id, 'review');
    await at(c.id, 'build');
    expect((await claimOnce(c.id, builder.id, 'build')).updateBranch).toEqual({
      workingBranch: await workingBranch(),
    });
  });

  it('a build whose worktree is created now (a branch may be left in the clone): asked too', async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const c = await w.card({ title: 'Fresh' });
    await at(c.id, 'build');
    const r = await claimOnce(c.id, builder.id, 'build');
    expect(r.worktree?.created).toBe(true);
    expect(r.updateBranch).toEqual({ workingBranch: await workingBranch() });
  });

  it("a card that works in another card's worktree (a bug child): not asked", async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const parent = await w.card({ title: 'Parent' });
    await q(
      `UPDATE cards SET worktree_path='/w/p', branch_name='p-branch', home_workstation_id=$2 WHERE id=$1`,
      [parent.id, w.workstationId],
    );
    const child = await w.card({ title: 'Bug child' });
    await q(`UPDATE cards SET worktree_card_id=$2 WHERE id=$1`, [child.id, parent.id]);
    await at(child.id, 'build');
    const r = await claimOnce(child.id, builder.id, 'build');
    expect(r.worktree).not.toBeNull();
    expect(r.updateBranch).toBeUndefined();
  });

  it("a stacked card (built on another card's branch): not asked, and its branch is not rebased", async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const a = await w.card({ title: 'Base work' });
    await q(
      `UPDATE cards SET stage='test', status='blocked', head_sha=$2, reviewed_sha=$2, branch_name='a-branch',
                        worktree_path='/w/a', home_workstation_id=$3 WHERE id=$1`,
      [a.id, SHA_A, w.workstationId],
    );
    const b = await w.card({ title: 'Builds on it', dependencies: [a.id] });
    await q(
      `UPDATE cards SET stack_base_card_id=$2, stack_base_sha=$3, stack_chain=ARRAY[$2]::uuid[], stacked_at=now(),
                        worktree_path='/w/b', branch_name='b-branch', home_workstation_id=$4 WHERE id=$1`,
      [b.id, a.id, SHA_A, w.workstationId],
    );
    await at(b.id, 'build');
    const r = await claim(ctx(), { cardId: b.id, agentId: builder.id, expectedStage: 'build' });
    expect(r).not.toBeNull();
    expect(r!.worktree?.stack).toBeDefined();
    expect(r!.rebase).toBe(false);
    expect(r!.updateBranch).toBeUndefined();
  });

  it('another stage (review): not asked', async () => {
    await reset();
    const reviewer = await w.hire('Rex', 'reviewer', 'senior', { capacity: 4 });
    const c = await w.card({ title: 'In review' });
    await q(
      `UPDATE cards SET worktree_path='/w/c', branch_name='c-branch', home_workstation_id=$2, head_sha=$3 WHERE id=$1`,
      [c.id, w.workstationId, SHA_A],
    );
    await at(c.id, 'review');
    const r = await claim(ctx(), { cardId: c.id, agentId: reviewer.id, expectedStage: 'review' });
    expect(r).not.toBeNull();
    expect(r!.updateBranch).toBeUndefined();
  });
});

describe('shift.started.branchUpdate with a conflict', () => {
  it('posts one card message naming the files, the old commit and that the builder resolves it first', () => {
    const card = { id: 'c1', org_id: 'o', project_id: 'p', ref: 'GWP-1' };
    const m = branchUpdateConflictMessage(card, {
      type: 'shift.started',
      shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
      worktree: {
        path: '/w',
        branchName: 'b',
        baseBranch: 'development',
        created: false,
        headSha: SHA_A,
      },
      branchUpdate: {
        result: 'conflict',
        from: SHA_A,
        tip: 'b'.repeat(40),
        files: ['scripts/x.mjs', 'README.md'],
      },
    } as never);
    const body = (m.event as { payload: { body?: string } }).payload.body ?? JSON.stringify(m.event);
    expect(body).toContain("origin's development bbbbbbbbb");
    expect(body).toContain('scripts/x.mjs, README.md');
    expect(body).toContain('left at aaaaaaaaa');
    expect(body).toContain('resolves the conflict first');
  });
});

describe("the claim offers the builder's in-shift aom git update-branch (prepare.updateBranchCommand)", () => {
  it('a build gives the command with no refusal', async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const c = await w.card({ title: 'Builds' });
    await q(
      `UPDATE cards SET worktree_path='/w/c', branch_name='c-branch', home_workstation_id=$2 WHERE id=$1`,
      [c.id, w.workstationId],
    );
    await at(c.id, 'build');
    const r = await claimOnce(c.id, builder.id, 'build');
    expect(r.updateBranchCommand).toEqual({ workingBranch: await workingBranch() });
  });

  it("a card in another card's worktree: refused as stacked", async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const parent = await w.card({ title: 'Parent' });
    await q(
      `UPDATE cards SET worktree_path='/w/p', branch_name='p-branch', home_workstation_id=$2 WHERE id=$1`,
      [parent.id, w.workstationId],
    );
    const child = await w.card({ title: 'Bug child' });
    await q(`UPDATE cards SET worktree_card_id=$2 WHERE id=$1`, [child.id, parent.id]);
    await at(child.id, 'build');
    const r = await claimOnce(child.id, builder.id, 'build');
    expect(r.updateBranchCommand).toEqual({ workingBranch: await workingBranch(), refused: 'stacked' });
  });

  it("a stacked card (built on another card's branch): refused as stacked", async () => {
    await reset();
    const builder = await w.hire('Bea', 'builder', 'senior', { capacity: 4 });
    const a = await w.card({ title: 'Base work' });
    await q(
      `UPDATE cards SET stage='test', status='blocked', head_sha=$2, reviewed_sha=$2, branch_name='a-branch',
                        worktree_path='/w/a', home_workstation_id=$3 WHERE id=$1`,
      [a.id, SHA_A, w.workstationId],
    );
    const b = await w.card({ title: 'Builds on it', dependencies: [a.id] });
    await q(
      `UPDATE cards SET stack_base_card_id=$2, stack_base_sha=$3, stack_chain=ARRAY[$2]::uuid[], stacked_at=now(),
                        worktree_path='/w/b', branch_name='b-branch', home_workstation_id=$4 WHERE id=$1`,
      [b.id, a.id, SHA_A, w.workstationId],
    );
    await at(b.id, 'build');
    const r = await claim(ctx(), { cardId: b.id, agentId: builder.id, expectedStage: 'build' });
    expect(r!.worktree?.stack).toBeDefined();
    expect(r!.updateBranchCommand?.refused).toBe('stacked');
  });

  it('another stage (review): refused as stage', async () => {
    await reset();
    const reviewer = await w.hire('Rex', 'reviewer', 'senior', { capacity: 4 });
    const c = await w.card({ title: 'In review' });
    await q(
      `UPDATE cards SET worktree_path='/w/c', branch_name='c-branch', home_workstation_id=$2, head_sha=$3 WHERE id=$1`,
      [c.id, w.workstationId, SHA_A],
    );
    await at(c.id, 'review');
    const r = await claim(ctx(), { cardId: c.id, agentId: reviewer.id, expectedStage: 'review' });
    expect(r!.updateBranchCommand?.refused).toBe('stage');
  });
});
