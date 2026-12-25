import { DEPENDENCY_CANCELLED_SUBKIND } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelCardIn, patchCard, reopenCard } from '../src/commands/cards.ts';
import {
  adaDecisionRefusal,
  applyRebuildResult,
  dependencyCancelledAnswered,
  excludedCommits,
  rebuildRetryPass,
} from '../src/commands/dependency-decisions.ts';
import { answerDeskItem } from '../src/commands/desk.ts';
import { orderGateRefusal, queueExecute } from '../src/commands/finalize.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { agentView, isCandidate } from '../src/dispatcher/candidates.ts';
import { cardWorkability } from '../src/queries/workability.ts';
import { toPublicCard } from '../src/routes/public-api/project-dto.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, type World } from './helpers/world.ts';

// A card another card depends on is cancelled: each dependent card waits for a decision (Ada first, the owner outside
// her limits); each option has its effect; a card built on the cancelled card's branch never lands with its commit.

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
const owner = () => ({ id: w.owner.id, displayName: 'Owner' });
const SHA_A = 'a'.repeat(40);

async function reset() {
  await q(
    `TRUNCATE cards, card_dependencies, dependency_decisions, card_handoffs, card_transitions, shifts, threads,
              thread_messages, agents, desk_items, runner_commands CASCADE`,
  );
  await q('UPDATE projects SET next_card_number = 1, test_without_environment = true');
  await markOnline(w.t, w.workstationId, {
    repoIds: (await q('SELECT id FROM project_repos')).map((r) => r.id),
  });
}

/** A (in Test, passed review at SHA_A); B1 depends on A (not built yet); B2 is built on A's branch. */
async function world() {
  const t = {
    builder: await w.hire('Bea', 'builder', 'senior', { capacity: 4 }),
    reviewer: await w.hire('Rex', 'reviewer', 'senior', { capacity: 4 }),
  };
  const a = await w.card({ title: 'Base work' });
  await q(`UPDATE cards SET stage='test', status='blocked', head_sha=$2, reviewed_sha=$2 WHERE id=$1`, [
    a.id,
    SHA_A,
  ]);
  const b1 = await w.card({ title: 'Needs it', dependencies: [a.id] });
  const b2 = await w.card({ title: 'Built on it', dependencies: [a.id] });
  await q(
    `UPDATE cards SET stage='review', status='queued', claim_id=NULL, stack_base_card_id=$2, stack_base_sha=$3,
            stack_chain=ARRAY[$2]::uuid[], stacked_at=now(), home_workstation_id=$4, repo_id=$5,
            branch_name='card/b2', worktree_path='/tmp/wt-b2', head_sha=$6
      WHERE id=$1`,
    [b2.id, a.id, SHA_A, w.workstationId, w.repoId, 'c'.repeat(40)],
  );
  await q(`UPDATE cards SET stage='build', status='queued', claim_id=NULL WHERE id=$1`, [b1.id]);
  return { t, a, b1, b2 };
}

const cancel = (id: string) =>
  withAppendTx(ctx().pool, async (tx) => {
    await cancelCardIn(ctx(), tx, owner(), await cardRow(id), 'not needed');
  });

const itemFor = async (cardId: string) =>
  (
    await q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind=$2`, [
      cardId,
      DEPENDENCY_CANCELLED_SUBKIND,
    ])
  )[0]!;

const answer = (itemId: string, optionId: string, text = 'decided') =>
  answerDeskItem(ctx(), { ...owner(), email: 'o@x' } as never, itemId, {
    optionId,
    answer: text,
    ledger: { scope: 'feature' },
  } as never);

describe('cancelling a card others depend on', () => {
  it('opens one decision per dependent card, holds them at every stage and on every landing path', async () => {
    await reset();
    const { t, a, b1, b2 } = await world();
    await cancel(a.id);
    const rowsOf = await q('SELECT * FROM dependency_decisions ORDER BY card_id');
    expect(rowsOf).toHaveLength(2);
    const d2 = rowsOf.find((r) => r.card_id === b2.id)!;
    expect(d2).toMatchObject({
      state: 'open',
      cancelled_card_id: a.id,
      built_on_sha: SHA_A,
      dep_kind: 'code',
    });
    expect(rowsOf.find((r) => r.card_id === b1.id)).toMatchObject({ state: 'open', built_on_sha: null });
    const i1 = await itemFor(b1.id);
    const i2 = await itemFor(b2.id);
    expect(i1).toMatchObject({ status: 'open', blocking: false });
    expect(i1.title + i1.body).toContain(a.ref);
    expect((i1.options as { id: string }[]).map((o) => o.id)).toEqual([
      'drop',
      'rebuild',
      'replace',
      'cancel',
    ]);
    // B2 carries A's commit: dropping is not offered
    expect((i2.options as { id: string }[]).map((o) => o.id)).toEqual(['rebuild', 'replace', 'cancel']);
    // held by the dispatcher (A counts as landed for everything else) and by the merge
    expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b1.id)).toBe(false);
    expect((await orderGateRefusal(ctx().pool, await cardRow(b1.id)))?.code).toBe('dependency_decision_open');
    // the card shows it waits for Ada's decision, with the cancelled card and since when
    const wk = (await cardWorkability(ctx(), [await cardRow(b1.id)])).get(b1.id);
    expect(wk).toMatchObject({ ok: false, level: 'blocked', waitsFor: [a.ref] });
    expect(wk?.dependencyWait?.on).toEqual([
      expect.objectContaining({
        cardId: a.id,
        ref: a.ref,
        awaited: 'decision',
        kind: 'code',
        deskItemId: i1.id,
      }),
    ]);
    expect(wk?.reason).toContain(`a decision on cancelled ${a.ref}`);
    // a thread note on the dependent card names both cards
    const notes = await q(
      `SELECT m.body FROM thread_messages m JOIN threads th ON th.id = m.thread_id WHERE th.card_id=$1`,
      [b1.id],
    );
    expect(notes.some((n) => n.body.includes(a.ref) && n.body.includes(b1.ref))).toBe(true);
  });

  it('opens nothing when the cancelled card already landed or the dependent card goes with it', async () => {
    await reset();
    const { a, b1 } = await world();
    await q(`UPDATE cards SET merged_into_working_at=now() WHERE id=$1`, [a.id]);
    await cancel(a.id);
    expect(await q('SELECT 1 FROM dependency_decisions')).toHaveLength(0);
    await reset();
    const w2 = await world();
    await withAppendTx(ctx().pool, async (tx) => {
      await cancelCardIn(ctx(), tx, owner(), await cardRow(w2.a.id), 'together', {
        alsoCancelling: new Set([w2.b1.id, w2.b2.id]),
      });
    });
    expect(await q('SELECT 1 FROM dependency_decisions')).toHaveLength(0);
    expect(b1).toBeTruthy();
  });
});

describe('the options', () => {
  it('drop: the dependency is removed and the card goes on', async () => {
    await reset();
    const { t, a, b1 } = await world();
    await cancel(a.id);
    await answer((await itemFor(b1.id)).id, 'drop');
    expect(await q('SELECT 1 FROM card_dependencies WHERE card_id=$1', [b1.id])).toHaveLength(0);
    expect((await q('SELECT state, choice FROM dependency_decisions WHERE card_id=$1', [b1.id]))[0]).toEqual({
      state: 'decided',
      choice: 'drop',
    });
    expect(await orderGateRefusal(ctx().pool, await cardRow(b1.id))).toBeNull();
    expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b1.id)).toBe(true);
    // the wait state disappears without a manual step
    expect((await cardWorkability(ctx(), [await cardRow(b1.id)])).get(b1.id)?.dependencyWait).toBeUndefined();
  });

  it('replace: the card waits for the named replacement with the same kind; an unknown ref is refused', async () => {
    await reset();
    const { a, b1 } = await world();
    const r = await w.card({ title: 'Replacement' });
    await cancel(a.id);
    const item = await itemFor(b1.id);
    await expect(answer(item.id, 'replace', 'wait for NOPE-1')).rejects.toThrow(/not a card of this project/);
    expect((await q('SELECT state FROM dependency_decisions WHERE card_id=$1', [b1.id]))[0]?.state).toBe(
      'open',
    );
    expect((await itemFor(b1.id)).status).toBe('open');
    await answer(item.id, 'replace', `wait for ${r.ref}`);
    expect(
      await q('SELECT depends_on_card_id AS id, kind FROM card_dependencies WHERE card_id=$1', [b1.id]),
    ).toEqual([{ id: r.id, kind: 'code' }]);
    const wk = (await cardWorkability(ctx(), [await cardRow(b1.id)])).get(b1.id);
    // the replacement has no branch on a workstation yet, so B1 cannot be built on it: it waits for it to land
    expect(wk?.dependencyWait?.on).toEqual([expect.objectContaining({ ref: r.ref, awaited: 'landed' })]);
  });
  it('cancel: the dependent card is cancelled too', async () => {
    await reset();
    const { a, b1 } = await world();
    await cancel(a.id);
    await answer((await itemFor(b1.id)).id, 'cancel');
    expect((await cardRow(b1.id)).status).toBe('cancelled');
  });

  it("rebuild of a card built on the cancelled card's branch: the runner rebuilds it without that commit", async () => {
    await reset();
    const { a, b2 } = await world();
    await cancel(a.id);
    await answer((await itemFor(b2.id)).id, 'rebuild');
    const cmd = (await q(`SELECT * FROM runner_commands WHERE type='card.rebuild'`))[0]!;
    expect(cmd?.payload).toMatchObject({ cardId: b2.id, withoutSha: SHA_A, from: SHA_A });
    expect(await q('SELECT 1 FROM card_dependencies WHERE card_id=$1', [b2.id])).toHaveLength(0);
    // still held while the rebuild is pending, and the merge refuses
    expect((await orderGateRefusal(ctx().pool, await cardRow(b2.id)))?.code).toBe('dependency_decision_open');
    const wk = (await cardWorkability(ctx(), [await cardRow(b2.id)])).get(b2.id);
    expect(wk?.dependencyWait?.on[0]).toMatchObject({ awaited: 'update', ref: a.ref });
    await applyRebuildResult(ctx(), cmd.payload, true, {
      ok: true,
      outcome: 'rebased',
      headFrom: 'c'.repeat(40),
      headTo: 'd'.repeat(40),
      kept: [],
    });
    const after = await cardRow(b2.id);
    expect(after).toMatchObject({
      stage: 'build',
      status: 'queued',
      stack_base_card_id: null,
      head_sha: 'd'.repeat(40),
    });
    expect(
      (await q('SELECT rebuild_state FROM dependency_decisions WHERE card_id=$1', [b2.id]))[0]?.rebuild_state,
    ).toBe('done');
  });

  it('a rebuild the runner answers as busy stays pending and is not sent again at once', async () => {
    await reset();
    const { a, b2 } = await world();
    await cancel(a.id);
    await answer((await itemFor(b2.id)).id, 'rebuild');
    const cmd = (await q(`SELECT * FROM runner_commands WHERE type='card.rebuild'`))[0]!;
    await applyRebuildResult(ctx(), cmd.payload, true, { ok: false, busy: true });
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='card.rebuild'`)).toHaveLength(1);
    expect(
      (await q('SELECT state, rebuild_state FROM dependency_decisions WHERE card_id=$1', [b2.id]))[0],
    ).toEqual({ state: 'decided', rebuild_state: 'pending' });
    expect((await orderGateRefusal(ctx().pool, await cardRow(b2.id)))?.code).toBe('dependency_decision_open');
  });

  it('a failed rebuild keeps the card held, shows why and reopens the decision for the owner', async () => {
    await reset();
    const { t, a, b2 } = await world();
    await cancel(a.id);
    const item = await itemFor(b2.id);
    await answer(item.id, 'rebuild');
    const cmd = (await q(`SELECT * FROM runner_commands WHERE type='card.rebuild'`))[0]!;
    await applyRebuildResult(ctx(), cmd.payload, true, { ok: false, error: 'git broke' });
    expect(
      (await q('SELECT state, choice, rebuild_state FROM dependency_decisions WHERE card_id=$1', [b2.id]))[0],
    ).toEqual({ state: 'open', choice: null, rebuild_state: 'failed' });
    expect((await cardRow(b2.id)).stack_base_card_id).toBe(a.id);
    // held by the dispatcher and the merge
    await q(`UPDATE cards SET stage='build' WHERE id=$1`, [b2.id]);
    expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b2.id)).toBe(false);
    expect((await orderGateRefusal(ctx().pool, await cardRow(b2.id)))?.code).toBe('dependency_decision_open');
    // the board shows the wait, with the failed rebuild, though the dependency itself was removed
    const wk = (await cardWorkability(ctx(), [await cardRow(b2.id)])).get(b2.id);
    expect(wk?.dependencyWait?.on).toEqual([
      expect.objectContaining({ ref: a.ref, awaited: 'decision', rebuildFailed: true, deskItemId: item.id }),
    ]);
    expect(wk?.reason).toContain('the branch rebuild failed; the owner decides');
    // the owner has the question open again, out of Ada's hold
    const reopened = await itemFor(b2.id);
    expect(reopened.status).toBe('open');
    expect(reopened.triage).not.toBe('pending');
    const notes = await q(
      `SELECT m.body FROM thread_messages m JOIN threads th ON th.id = m.thread_id WHERE th.card_id=$1`,
      [b2.id],
    );
    expect(notes.some((n) => n.body.includes('git broke') && n.body.includes("owner's desk"))).toBe(true);
    // Ada may only recommend now
    const def = {
      classes: { 'card.move': { mode: 'decide' }, 'card.cancel': { mode: 'decide' } },
      delegated: [],
    };
    expect(await adaDecisionRefusal(ctx().pool, def, reopened, 'rebuild', '')).toMatch(/owner decides/);
    // the owner answers again: rebuild is asked again and the card stays held while it runs
    await answer(item.id, 'rebuild');
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='card.rebuild'`)).toHaveLength(2);
    expect(
      (await q('SELECT state, rebuild_state FROM dependency_decisions WHERE card_id=$1', [b2.id]))[0],
    ).toEqual({ state: 'decided', rebuild_state: 'pending' });
    expect((await orderGateRefusal(ctx().pool, await cardRow(b2.id)))?.code).toBe('dependency_decision_open');
  });

  it('a rebuild that cannot be asked for reopens the decision for the owner at once', async () => {
    await reset();
    const { t, a, b2 } = await world();
    await q(`UPDATE cards SET home_workstation_id=NULL WHERE id=$1`, [b2.id]);
    await cancel(a.id);
    const item = await itemFor(b2.id);
    await answer(item.id, 'rebuild');
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='card.rebuild'`)).toHaveLength(0);
    expect(
      (await q('SELECT state, rebuild_state FROM dependency_decisions WHERE card_id=$1', [b2.id]))[0],
    ).toEqual({ state: 'open', rebuild_state: 'failed' });
    expect((await itemFor(b2.id)).status).toBe('open');
    await q(`UPDATE cards SET stage='build' WHERE id=$1`, [b2.id]);
    expect(await isCandidate(ctx().pool, await viewOf(t.builder.id), b2.id)).toBe(false);
    expect((await orderGateRefusal(ctx().pool, await cardRow(b2.id)))?.code).toBe('dependency_decision_open');
    const wk = (await cardWorkability(ctx(), [await cardRow(b2.id)])).get(b2.id);
    expect(wk?.dependencyWait?.on).toEqual([
      expect.objectContaining({ ref: a.ref, awaited: 'decision', rebuildFailed: true }),
    ]);
    // the owner cancels it instead
    await answer(item.id, 'cancel');
    expect((await cardRow(b2.id)).status).toBe('cancelled');
  });
});

describe("Ada's limits", () => {
  const policy = (modes: Record<string, string>, delegated: string[] = []) => ({
    classes: Object.fromEntries(Object.entries(modes).map(([k, mode]) => [k, { mode }])),
    delegated,
  });

  it('with the default policy Ada decides only rebuild; the rest goes to the owner', async () => {
    await reset();
    const { a, b1 } = await world();
    await cancel(a.id);
    const item = await itemFor(b1.id);
    const def = policy({ 'card.cancel': 'recommend', 'card.order': 'recommend', 'card.move': 'decide' });
    expect(await adaDecisionRefusal(ctx().pool, def, item, 'rebuild', '')).toBeNull();
    expect(await adaDecisionRefusal(ctx().pool, def, item, 'drop', '')).toMatch(/card.order/);
    expect(await adaDecisionRefusal(ctx().pool, def, item, 'replace', 'GWP-9')).toMatch(/card.order/);
    expect(await adaDecisionRefusal(ctx().pool, def, item, 'cancel', '')).toMatch(/card.cancel/);
    expect(
      await adaDecisionRefusal(ctx().pool, policy({ 'card.move': 'recommend' }), item, 'rebuild', ''),
    ).toMatch(/card.move/);
  });

  it('refuses a fourth cancel for the same cancelled card unless mass cancels are delegated', async () => {
    await reset();
    const { a, b1 } = await world();
    await cancel(a.id);
    const item = await itemFor(b1.id);
    for (let i = 0; i < 3; i++) {
      const x = await w.card({ title: `Other ${i}` });
      await q(
        `INSERT INTO dependency_decisions (id, org_id, project_id, card_id, cancelled_card_id, dep_kind, state, choice,
                                           decided_by, opened_at)
         SELECT gen_random_uuid(), org_id, project_id, $1, $2, 'code', 'decided', 'cancel', '{"kind":"agent"}', now()
           FROM cards WHERE id=$1`,
        [x.id, a.id],
      );
    }
    const may = policy({ 'card.cancel': 'decide' });
    expect(await adaDecisionRefusal(ctx().pool, may, item, 'cancel', '')).toMatch(/mass cancel/);
    expect(
      await adaDecisionRefusal(
        ctx().pool,
        policy({ 'card.cancel': 'decide' }, ['mass_cancel']),
        item,
        'cancel',
        '',
      ),
    ).toBeNull();
  });
});

describe('when the decision is no longer needed, or the runner does not answer', () => {
  const user = () => ({ ...owner(), email: 'o@x' }) as never;

  it('reopening the cancelled card closes the open decisions and their questions; the cards wait for it again', async () => {
    await reset();
    const { a, b1, b2 } = await world();
    await cancel(a.id);
    expect(await excludedCommits(ctx().pool, b2.id)).toEqual([{ sha: SHA_A, ref: a.ref }]);
    await reopenCard(ctx(), user(), a.id, 'build', 'needed after all');
    // the reopened card may land again; its commit must not block the card built on it
    expect(await excludedCommits(ctx().pool, b2.id)).toEqual([]);
    expect(
      (await q('SELECT DISTINCT state FROM dependency_decisions WHERE card_id=$1', [b1.id])).map(
        (r) => r.state,
      ),
    ).toEqual(['superseded']);
    expect((await itemFor(b1.id)).status).not.toBe('open');
    const wk = (await cardWorkability(ctx(), [await cardRow(b1.id)])).get(b1.id);
    expect(wk?.dependencyWait?.on).toEqual([expect.objectContaining({ ref: a.ref, awaited: 'landed' })]);
  });

  it('removing the cancelled card from the dependencies closes the decision; a card carrying its commit keeps it', async () => {
    await reset();
    const { a, b1, b2 } = await world();
    await cancel(a.id);
    await patchCard(ctx(), user(), b1.id, { dependencies: [] } as never);
    await patchCard(ctx(), user(), b2.id, { dependencies: [] } as never);
    expect((await q('SELECT state FROM dependency_decisions WHERE card_id=$1', [b1.id]))[0]?.state).toBe(
      'superseded',
    );
    expect((await itemFor(b1.id)).status).not.toBe('open');
    expect(await orderGateRefusal(ctx().pool, await cardRow(b1.id))).toBeNull();
    expect((await q('SELECT state FROM dependency_decisions WHERE card_id=$1', [b2.id]))[0]?.state).toBe(
      'open',
    );
    expect((await orderGateRefusal(ctx().pool, await cardRow(b2.id)))?.code).toBe('dependency_decision_open');
  });

  it('drop is refused for a card whose branch carries the cancelled commit; the question stays open', async () => {
    await reset();
    const { a, b2 } = await world();
    await cancel(a.id);
    // not offered on the desk, and refused by the option handler itself
    const item = await itemFor(b2.id);
    await expect(answer(item.id, 'drop')).rejects.toThrow(/not one of the item options/);
    await expect(
      withAppendTx(ctx().pool, (tx) =>
        dependencyCancelledAnswered(ctx(), tx, item, 'drop', '', {} as never, { cancel: async () => {} }),
      ),
    ).rejects.toThrow(/carries/);
    expect((await q('SELECT state FROM dependency_decisions WHERE card_id=$1', [b2.id]))[0]?.state).toBe(
      'open',
    );
  });

  it('a rebuild the runner has not answered in 30 minutes is asked again', async () => {
    await reset();
    const { a, b2 } = await world();
    await cancel(a.id);
    await answer((await itemFor(b2.id)).id, 'rebuild');
    expect(await rebuildRetryPass(ctx())).toBe(0);
    await q(
      `UPDATE dependency_decisions SET rebuild_requested_at = rebuild_requested_at - interval '29 minutes'
        WHERE card_id=$1`,
      [b2.id],
    );
    expect(await rebuildRetryPass(ctx())).toBe(0);
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='card.rebuild'`)).toHaveLength(1);
    await q(
      `UPDATE dependency_decisions SET rebuild_requested_at = now() - interval '31 minutes' WHERE card_id=$1`,
      [b2.id],
    );
    expect(await rebuildRetryPass(ctx())).toBe(1);
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='card.rebuild'`)).toHaveLength(2);
    expect(await rebuildRetryPass(ctx())).toBe(0);
  });

  describe('a busy answer', () => {
    const rebuildCount = async () =>
      (await q(`SELECT 1 FROM runner_commands WHERE type='card.rebuild'`)).length;
    const decisionsOf = (cardId: string) =>
      q('SELECT * FROM dependency_decisions WHERE card_id=$1', [cardId]);
    const decisionOf = async (cardId: string) => (await decisionsOf(cardId))[0]!;
    const busy = (payload: unknown) => applyRebuildResult(ctx(), payload, true, { ok: false, busy: true });
    const backdate = (cardId: string, column: 'rebuild_requested_at' | 'rebuild_busy_at', minutes: number) =>
      q(
        `UPDATE dependency_decisions SET ${column} = ${column} - make_interval(mins => $2) WHERE card_id=$1`,
        [cardId, minutes],
      );

    /** The card is worked by a running shift (claimed), as the runner sees it when it answers busy. */
    async function startShift(cardId: string, agentId: string): Promise<{ shiftId: string; status: string }> {
      const status = (await cardRow(cardId)).status as string;
      const shiftId = (
        await q(
          `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model,
                               started_at)
           SELECT gen_random_uuid(), w.user_id, $2, w.id, $3, 'card', 'review', 'running', 'mock', 'mock', $4
             FROM workstations w WHERE w.id=$1
           RETURNING id`,
          [w.workstationId, agentId, cardId, ctx().clock.now()],
        )
      )[0]!.id as string;
      await q(
        `UPDATE cards SET claim_id=gen_random_uuid(), claim_shift_id=$2, claimed_by_agent_id=$3, status='claimed'
          WHERE id=$1`,
        [cardId, shiftId, agentId],
      );
      return { shiftId, status };
    }

    async function endShift(cardId: string, shift: { shiftId: string; status: string }) {
      await q(`UPDATE shifts SET status='ended', outcome='reported', ended_at=$2 WHERE id=$1`, [
        shift.shiftId,
        ctx().clock.now(),
      ]);
      await q(
        `UPDATE cards SET claim_id=NULL, claim_shift_id=NULL, claimed_by_agent_id=NULL, status=$2 WHERE id=$1`,
        [cardId, shift.status],
      );
    }

    /** B2's rebuild was asked for; its first card.rebuild command. */
    async function asked() {
      const world_ = await world();
      await cancel(world_.a.id);
      await answer((await itemFor(world_.b2.id)).id, 'rebuild');
      const cmd = (await q(`SELECT * FROM runner_commands WHERE type='card.rebuild'`))[0]!;
      return { ...world_, cmd };
    }

    it('while the shift runs is asked again at once when the shift ends, as one open request', async () => {
      await reset();
      const { t, b2, cmd } = await asked();
      const shift = await startShift(b2.id, t.reviewer.id);
      await busy(cmd.payload);
      expect((await decisionOf(b2.id)).rebuild_busy_at).not.toBeNull();
      await endShift(b2.id, shift);
      // no clock move: well before REBUILD_TIMEOUT_MS
      expect(await rebuildRetryPass(ctx())).toBe(1);
      expect(await rebuildCount()).toBe(2);
      const rows = await decisionsOf(b2.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ rebuild_state: 'pending', rebuild_busy_at: null });
      expect(await rebuildRetryPass(ctx())).toBe(0);
      expect(await rebuildCount()).toBe(2);
    });

    it('while the shift still runs sends nothing, also on repeated passes and after 30 minutes', async () => {
      await reset();
      const { t, b2, cmd } = await asked();
      await startShift(b2.id, t.reviewer.id);
      await busy(cmd.payload);
      for (let i = 0; i < 3; i++) expect(await rebuildRetryPass(ctx())).toBe(0);
      await backdate(b2.id, 'rebuild_requested_at', 31);
      await backdate(b2.id, 'rebuild_busy_at', 31);
      for (let i = 0; i < 2; i++) expect(await rebuildRetryPass(ctx())).toBe(0);
      expect(await rebuildCount()).toBe(1);
      expect(
        await q(`SELECT 1 FROM events WHERE type='CardBranchRebuildRequested' AND payload->>'cardId'=$1`, [
          b2.id,
        ]),
      ).toHaveLength(1);
    });

    it('is cleared by the new request, so an unanswered re-sent request falls back to the 30-minute rule', async () => {
      await reset();
      const { t, b2, cmd } = await asked();
      const shift = await startShift(b2.id, t.reviewer.id);
      await busy(cmd.payload);
      await endShift(b2.id, shift);
      expect(await rebuildRetryPass(ctx())).toBe(1);
      expect((await decisionOf(b2.id)).rebuild_busy_at).toBeNull();
      // the old shift end no longer counts: no answer to the new request waits for REBUILD_TIMEOUT_MS
      await backdate(b2.id, 'rebuild_requested_at', 29);
      expect(await rebuildRetryPass(ctx())).toBe(0);
      expect(await rebuildCount()).toBe(2);
      // the re-sent request is answered: done, no further request
      const second = (
        await q(`SELECT * FROM runner_commands WHERE type='card.rebuild' AND id<>$1`, [cmd.id])
      )[0]!;
      await applyRebuildResult(ctx(), second.payload, true, {
        ok: true,
        outcome: 'rebased',
        headFrom: 'c'.repeat(40),
        headTo: 'd'.repeat(40),
        kept: [],
      });
      expect(await decisionOf(b2.id)).toMatchObject({ rebuild_state: 'done', rebuild_busy_at: null });
      await backdate(b2.id, 'rebuild_requested_at', 31);
      expect(await rebuildRetryPass(ctx())).toBe(0);
      expect(await rebuildCount()).toBe(2);
    });

    it('is cleared by a failed answer', async () => {
      await reset();
      const { b2, cmd } = await asked();
      await busy(cmd.payload);
      expect((await decisionOf(b2.id)).rebuild_busy_at).not.toBeNull();
      await applyRebuildResult(ctx(), cmd.payload, true, { ok: false, error: 'git broke' });
      expect(await decisionOf(b2.id)).toMatchObject({ rebuild_state: 'failed', rebuild_busy_at: null });
    });

    it('while no shift was running is asked again after a short wait, not on every pass', async () => {
      await reset();
      const { b2, cmd } = await asked();
      await busy(cmd.payload);
      expect(await rebuildRetryPass(ctx())).toBe(0);
      await backdate(b2.id, 'rebuild_busy_at', 4);
      expect(await rebuildRetryPass(ctx())).toBe(0);
      await backdate(b2.id, 'rebuild_busy_at', 2);
      expect(await rebuildRetryPass(ctx())).toBe(1);
      expect(await rebuildCount()).toBe(2);
    });

    it('is asked again by only one of two passes that run together', async () => {
      await reset();
      const { t, b2, cmd } = await asked();
      const shift = await startShift(b2.id, t.reviewer.id);
      await busy(cmd.payload);
      await endShift(b2.id, shift);
      const results = await Promise.all([rebuildRetryPass(ctx()), rebuildRetryPass(ctx())]);
      expect(results[0]! + results[1]!).toBe(1);
      expect(await rebuildCount()).toBe(2);
      expect(await decisionsOf(b2.id)).toHaveLength(1);
    });
  });

  it("the cancelled card's commit is sent to the runner as excluded when the card is finalized", async () => {
    await reset();
    const { a, b2 } = await world();
    await cancel(a.id);
    await q(
      `UPDATE dependency_decisions SET state='decided', choice='rebuild', rebuild_state='done' WHERE card_id=$1`,
      [b2.id],
    );
    await q(`UPDATE cards SET stack_base_card_id=NULL, stack_base_sha=NULL, stack_chain='{}' WHERE id=$1`, [
      b2.id,
    ]);
    expect(await excludedCommits(ctx().pool, b2.id)).toEqual([{ sha: SHA_A, ref: a.ref }]);
    await withAppendTx(ctx().pool, async (tx) => {
      await queueExecute(tx, await cardRow(b2.id), 'merge' as never);
    });
    const cmd = (await q(`SELECT payload FROM runner_commands WHERE type='finalize.execute'`))[0]!;
    expect(cmd.payload.excludedCommits).toEqual([{ sha: SHA_A, ref: a.ref }]);
  });

  it('the public card API carries on what the card waits and since when, and null when it does not wait', async () => {
    await reset();
    const { a, b1 } = await world();
    const before = await toPublicCard(ctx(), w.owner.id, b1.id);
    expect(before.waiting?.on).toEqual([
      expect.objectContaining({ ref: a.ref, awaited: 'landed', kind: 'code' }),
    ]);
    await cancel(a.id);
    const waiting = (await toPublicCard(ctx(), w.owner.id, b1.id)).waiting;
    expect(waiting?.on).toEqual([
      expect.objectContaining({
        ref: a.ref,
        title: a.title,
        awaited: 'decision',
        deskItemId: (await itemFor(b1.id)).id,
      }),
    ]);
    expect(Date.parse(waiting?.since ?? '')).not.toBeNaN();
    await answer((await itemFor(b1.id)).id, 'drop');
    expect((await toPublicCard(ctx(), w.owner.id, b1.id)).waiting).toBeNull();
  });
});

describe('the board says a card waits exactly when the dispatcher holds it', () => {
  it('across the dependency states (open, cancelled with a decision, decided, landed; needs the code or only the order)', async () => {
    const states: { name: string; kind: 'code' | 'order'; setup: (a: string, b: string) => Promise<void> }[] =
      [
        { name: 'open, needs the code', kind: 'code', setup: async () => {} },
        { name: 'open, only the order', kind: 'order', setup: async () => {} },
        {
          name: 'cancelled, decision open',
          kind: 'code',
          setup: async (a) => {
            await cancel(a);
          },
        },
        {
          name: 'cancelled, dropped',
          kind: 'code',
          setup: async (a, b) => {
            await cancel(a);
            await answer((await itemFor(b)).id, 'drop');
          },
        },
        {
          name: 'landed',
          kind: 'code',
          setup: async (a) => {
            await q(
              `UPDATE cards SET status='done', stage='done', merged_into_working_at=now() WHERE id=$1`,
              [a],
            );
          },
        },
      ];
    for (const s of states) {
      await reset();
      const { t, a, b1 } = await world();
      await q('UPDATE card_dependencies SET kind=$2 WHERE card_id=$1', [b1.id, s.kind]);
      await s.setup(a.id, b1.id);
      const held = !(await isCandidate(ctx().pool, await viewOf(t.builder.id), b1.id));
      const wait = (await cardWorkability(ctx(), [await cardRow(b1.id)])).get(b1.id)?.dependencyWait;
      expect({ state: s.name, waits: !!wait?.on.length }).toEqual({ state: s.name, waits: held });
    }
  });
});
