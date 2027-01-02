import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRestackResult, restackTarget, stackPass } from '../src/commands/stack.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, type World } from './helpers/world.ts';

// Build ahead: a card built on another card's branch follows that card's new reviewed head, and moves onto the working
// branch once it landed (card.restack); a changed tree is checked again, a conflict takes the conflict path.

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
const SHA_A = 'a'.repeat(40);
const SHA_A2 = 'b'.repeat(40);
const HEAD_B = 'c'.repeat(40);
const HEAD_B2 = 'd'.repeat(40);
const WORKING = 'e'.repeat(40);

async function reset() {
  await q(
    'TRUNCATE cards, card_dependencies, card_handoffs, card_transitions, shifts, threads, thread_messages, agents, runner_commands CASCADE',
  );
  await q('UPDATE projects SET next_card_number = 1, test_without_environment = true');
  await markOnline(w.t, w.workstationId, {
    repoIds: (await q('SELECT id FROM project_repos')).map((r) => r.id),
  });
}

/** A card in Test that passed review at `sha`, its branch on this workstation. */
const passedReview = (id: string, sha: string) =>
  q(
    `UPDATE cards SET stage='test', status='blocked', head_sha=$2, reviewed_sha=$2, branch_name=$3,
                      home_workstation_id=$4 WHERE id=$1`,
    [id, sha, `card/${id.slice(0, 8)}`, w.workstationId],
  );

/** `card` built on `base`'s branch at `baseSha`, in `stage`, reviewed and tested at `head`. */
const stackOn = (card: string, base: string, baseSha: string, stage: string, head: string) =>
  q(
    `UPDATE cards SET stack_base_card_id=$2, stack_base_sha=$3, stack_chain=ARRAY[$2]::uuid[], stacked_at=now(),
                      stage=$4, status='queued', head_sha=$5, reviewed_sha=$5, tested_sha=$5, branch_name=$6,
                      home_workstation_id=$7, claim_id=NULL WHERE id=$1`,
    [card, base, baseSha, stage, head, `card/${card.slice(0, 8)}`, w.workstationId],
  );

async function pair(stage = 'test') {
  const a = await w.card({ title: 'Base work' });
  await passedReview(a.id, SHA_A);
  const b = await w.card({ title: 'Builds on it', dependencies: [a.id] });
  await stackOn(b.id, a.id, SHA_A, stage, HEAD_B);
  return { a, b };
}

const commands = () =>
  q(`SELECT type, payload FROM runner_commands WHERE type='card.restack' ORDER BY created_at`);
const answer = async (payload: unknown, result: unknown, ok = true) =>
  applyRestackResult(ctx(), w.workstationId, payload, ok, result);

describe('build ahead: restack target', () => {
  it("is the base card's reviewed head, the working branch once it landed, nothing while it is reworked or cancelled", () => {
    const base = {
      status: 'blocked',
      stage: 'test',
      head_sha: SHA_A,
      reviewed_sha: SHA_A,
      merged_into_working_at: null,
    };
    expect(restackTarget(base)).toBe(SHA_A);
    expect(restackTarget({ ...base, stage: 'build' })).toBeNull();
    expect(restackTarget({ ...base, head_sha: SHA_A2 })).toBeNull();
    expect(restackTarget({ ...base, merged_into_working_at: new Date() })).toBe('working');
    expect(restackTarget({ ...base, status: 'done' })).toBe('working');
    expect(restackTarget({ ...base, status: 'cancelled' })).toBeNull();
  });
});

describe('build ahead: the stack pass and the restack result', () => {
  it("asks for an update when A's reviewed head moves, once, and never while A is back in Build", async () => {
    await reset();
    const { a, b } = await pair();
    expect(await stackPass(ctx())).toBe(0); // fresh: nothing to do
    // A reworked: back in Build with a new commit, not reviewed yet -> B waits, no update
    await q(`UPDATE cards SET stage='build', status='queued', head_sha=$2 WHERE id=$1`, [a.id, SHA_A2]);
    expect(await stackPass(ctx())).toBe(0);
    // A passed review again at its new head -> one update of B onto it
    await passedReview(a.id, SHA_A2);
    expect(await stackPass(ctx())).toBe(1);
    expect(await stackPass(ctx())).toBe(0); // pending
    const [cmd] = await commands();
    expect(cmd?.payload).toMatchObject({
      cardId: b.id,
      from: SHA_A,
      onto: { kind: 'card', ref: a.ref, sha: SHA_A2 },
    });
    expect((await cardRow(b.id)).stack_restack_pending_at).not.toBeNull();
  });

  it("an update with a changed tree sends B back to Build with A's new head as its base (AC3)", async () => {
    await reset();
    const { a, b } = await pair();
    await passedReview(a.id, SHA_A2);
    await stackPass(ctx());
    const [cmd] = await commands();
    await answer(cmd!.payload, {
      ok: true,
      outcome: 'rebased',
      headFrom: HEAD_B,
      headTo: HEAD_B2,
      onto: SHA_A2,
      treeSame: false,
    });
    const row = await cardRow(b.id);
    expect(row).toMatchObject({
      stage: 'build',
      stack_base_sha: SHA_A2,
      head_sha: HEAD_B2,
      stack_restack_pending_at: null,
    });
    const notes = await q(`SELECT body FROM thread_messages ORDER BY created_at DESC LIMIT 1`);
    expect(String(notes[0]?.body)).toMatch(/goes back to Build to run its checks/);
  });

  it('an update with the same tree keeps the verdicts on the new head and B goes on', async () => {
    await reset();
    const { a, b } = await pair();
    await passedReview(a.id, SHA_A2);
    await stackPass(ctx());
    const [cmd] = await commands();
    await answer(cmd!.payload, {
      ok: true,
      outcome: 'rebased',
      headFrom: HEAD_B,
      headTo: HEAD_B2,
      onto: SHA_A2,
      treeSame: true,
    });
    expect(await cardRow(b.id)).toMatchObject({
      stage: 'test',
      stack_base_sha: SHA_A2,
      head_sha: HEAD_B2,
      reviewed_sha: HEAD_B2,
      tested_sha: HEAD_B2,
    });
  });

  it('an answer for an older request only clears the pending update; B keeps its base', async () => {
    await reset();
    const { a, b } = await pair();
    await passedReview(a.id, SHA_A2);
    await stackPass(ctx());
    const [cmd] = await commands();
    // A moved again before the answer came
    await passedReview(a.id, 'f'.repeat(40));
    await answer(cmd!.payload, {
      ok: true,
      outcome: 'rebased',
      headFrom: HEAD_B,
      headTo: HEAD_B2,
      onto: SHA_A2,
      treeSame: false,
    });
    expect(await cardRow(b.id)).toMatchObject({
      stage: 'test',
      stack_base_sha: SHA_A,
      head_sha: HEAD_B,
      stack_restack_pending_at: null,
      retry_after: null,
    });
    expect(await stackPass(ctx())).toBe(1); // asked again onto the newest head
  });

  it('a conflict takes the conflict path: B waits in Build with all its commits and the target to merge (AC6)', async () => {
    await reset();
    const { a, b } = await pair();
    await passedReview(a.id, SHA_A2);
    await stackPass(ctx());
    const [cmd] = await commands();
    await answer(cmd!.payload, { ok: false, conflict: true, conflictedFiles: ['src/x.ts'] });
    const row = await cardRow(b.id);
    expect(row).toMatchObject({
      stage: 'build',
      head_sha: HEAD_B,
      stack_base_sha: SHA_A,
      stack_conflict_onto: SHA_A2,
      stack_restack_pending_at: null,
    });
    const types = await q(`SELECT type FROM events WHERE stream_id LIKE $1 AND type='RebaseConflict'`, [
      `%${b.id}%`,
    ]);
    expect(types.length).toBe(1);
    // its conflict build resolves that target: no second update is asked while it is in Build
    expect(await stackPass(ctx())).toBe(0);
    // after its handoff the update finds the target merged and records it as the base
    await q(`UPDATE cards SET stage='review', status='queued' WHERE id=$1`, [b.id]);
    expect(await stackPass(ctx())).toBe(1);
    const second = (await commands())[1];
    await answer(second!.payload, {
      ok: true,
      outcome: 'up_to_date',
      headFrom: HEAD_B,
      headTo: HEAD_B,
      onto: SHA_A2,
      treeSame: true,
    });
    expect(await cardRow(b.id)).toMatchObject({ stack_base_sha: SHA_A2, stack_conflict_onto: null });
  });

  it('busy: asked again without a back-off; an error backs off', async () => {
    await reset();
    const { a, b } = await pair();
    await passedReview(a.id, SHA_A2);
    await stackPass(ctx());
    const [cmd] = await commands();
    await answer(cmd!.payload, { ok: false, busy: true });
    expect(await cardRow(b.id)).toMatchObject({ stack_restack_pending_at: null, retry_after: null });
    await stackPass(ctx());
    const second = (await commands())[1];
    await answer(second!.payload, { ok: false, error: 'git broke' });
    const row = await cardRow(b.id);
    expect(row.stack_restack_pending_at).toBeNull();
    expect(row.retry_after).not.toBeNull();
  });

  it('when A lands B is moved onto the working branch and unstacked; a changed tree is checked again (AC4)', async () => {
    await reset();
    const { a, b } = await pair('finalize');
    await q(
      `UPDATE cards SET stage='done', status='done', merged_into_working_at=now(), landed_at=now() WHERE id=$1`,
      [a.id],
    );
    expect(await stackPass(ctx())).toBe(1);
    const [cmd] = await commands();
    expect(cmd?.payload).toMatchObject({ from: SHA_A, onto: { kind: 'working' } });
    await answer(cmd!.payload, {
      ok: true,
      outcome: 'rebased',
      headFrom: HEAD_B,
      headTo: HEAD_B2,
      onto: WORKING,
      treeSame: false,
    });
    expect(await cardRow(b.id)).toMatchObject({
      stage: 'build',
      stack_base_card_id: null,
      head_sha: HEAD_B2,
    });
  });

  it('a branch with a resolved conflict merged onto the working branch goes on without a new conflict build', async () => {
    await reset();
    const { a, b } = await pair('finalize');
    await q(
      `UPDATE cards SET stage='done', status='done', merged_into_working_at=now(), landed_at=now() WHERE id=$1`,
      [a.id],
    );
    const roundBefore = (await cardRow(b.id)).rework_round;
    expect(await stackPass(ctx())).toBe(1);
    const [cmd] = await commands();
    await answer(cmd!.payload, {
      ok: true,
      outcome: 'merged',
      headFrom: HEAD_B,
      headTo: HEAD_B2,
      onto: WORKING,
      treeSame: false,
    });
    const row = await cardRow(b.id);
    expect(row).toMatchObject({ stage: 'build', stack_base_card_id: null, head_sha: HEAD_B2 });
    expect(row.stack_conflict_onto).toBeNull();
    expect(row.rework_round).toBe(roundBefore);
    const conflicts = await q(`SELECT 1 FROM events WHERE stream_id LIKE $1 AND type='RebaseConflict'`, [
      `%${b.id}%`,
    ]);
    expect(conflicts.length).toBe(0);
  });

  it('a cancelled base card holds B: no update onto the working branch', async () => {
    await reset();
    const { a, b } = await pair();
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [a.id]);
    expect(await stackPass(ctx())).toBe(0);
    expect((await cardRow(b.id)).stack_base_card_id).toBe(a.id);
  });

  it("chain A <- B <- C: when B moves with its verdicts kept, C is updated onto B's new head", async () => {
    await reset();
    const { a, b } = await pair();
    const c = await w.card({ title: 'Builds on B', dependencies: [b.id] });
    await stackOn(c.id, b.id, HEAD_B, 'review', '1'.repeat(40));
    await q(`UPDATE cards SET stack_chain=ARRAY[$2,$3]::uuid[] WHERE id=$1`, [c.id, b.id, a.id]);
    await q(`UPDATE cards SET stage='test', status='blocked' WHERE id=$1`, [b.id]);
    await passedReview(a.id, SHA_A2);
    expect(await stackPass(ctx())).toBe(1); // only B: C's base B has not moved
    const [cmd] = await commands();
    await answer(cmd!.payload, {
      ok: true,
      outcome: 'rebased',
      headFrom: HEAD_B,
      headTo: HEAD_B2,
      onto: SHA_A2,
      treeSame: true,
    });
    // B passed review at its new head (verdicts carried): C follows it
    expect(await stackPass(ctx())).toBe(1);
    const toC = (await commands())[1];
    expect(toC?.payload).toMatchObject({ cardId: c.id, from: HEAD_B, onto: { kind: 'card', sha: HEAD_B2 } });
  });
});
