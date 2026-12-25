import { DEPENDENCY_CANCELLED_SUBKIND } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerCeoWakes } from '../src/ceo/wakes.ts';
import { cancelCardIn } from '../src/commands/cards.ts';
import { stackCancelledPass } from '../src/commands/dependency-decisions.ts';
import { orderGateRefusal } from '../src/commands/finalize.ts';
import { stackPass } from '../src/commands/stack.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { cardWorkability } from '../src/queries/workability.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, until, type World } from './helpers/world.ts';

// Build ahead: the base card of a stacked card is cancelled. The stacked card stays held, shows that its base card was
// cancelled, and Ada is woken exactly once to decide, also when the base was cancelled without a decision being opened
// (an edge removed after stacking, a split, a cancel from before decisions existed).

let w: World;
beforeAll(async () => {
  w = await createWorld({ listen: false, env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, lean: true });
  await appoint(w);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const cardRow = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0]!;
const owner = () => ({ id: w.owner.id, displayName: 'Owner' });
const SHA_A = 'a'.repeat(40);

async function reset() {
  await q(
    `TRUNCATE cards, card_dependencies, dependency_decisions, card_handoffs, card_transitions, shifts, threads,
              thread_messages, desk_items, runner_commands, ceo_wakes CASCADE`,
  );
  await q('UPDATE projects SET next_card_number = 1, test_without_environment = true, paused_at = NULL');
  await markOnline(w.t, w.workstationId, {
    repoIds: (await q('SELECT id FROM project_repos')).map((r) => r.id),
  });
}

/** A passed review at SHA_A; B is built on A's branch (with an edge to A unless `edge` is false). */
async function stacked(edge = true) {
  const a = await w.card({ title: 'Base work' });
  await q(
    `UPDATE cards SET stage='test', status='blocked', head_sha=$2, reviewed_sha=$2, branch_name='card/a',
                      home_workstation_id=$3 WHERE id=$1`,
    [a.id, SHA_A, w.workstationId],
  );
  const b = await w.card({ title: 'Built on it', ...(edge ? { dependencies: [a.id] } : {}) });
  await q(
    `UPDATE cards SET stage='review', status='queued', claim_id=NULL, stack_base_card_id=$2, stack_base_sha=$3,
            stack_chain=ARRAY[$2]::uuid[], stacked_at=now(), home_workstation_id=$4, repo_id=$5,
            branch_name='card/b', worktree_path='/tmp/wt-b', head_sha=$6
      WHERE id=$1`,
    [b.id, a.id, SHA_A, w.workstationId, w.repoId, 'c'.repeat(40)],
  );
  return { a, b };
}

const cancel = (id: string) =>
  withAppendTx(ctx().pool, async (tx) => {
    await cancelCardIn(ctx(), tx, owner(), await cardRow(id), 'not needed');
  });

const items = (cardId: string) =>
  q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind=$2`, [cardId, DEPENDENCY_CANCELLED_SUBKIND]);
const wakes = (cardId: string) =>
  q(
    `SELECT * FROM ceo_wakes WHERE reason='question'
        AND subject_id IN (SELECT id::text FROM desk_items WHERE card_id=$1)`,
    [cardId],
  );
const decisions = (cardId: string) =>
  q(`SELECT * FROM dependency_decisions WHERE card_id=$1 ORDER BY opened_at`, [cardId]);

/** B is held and its workability names its cancelled base card. */
async function expectHeldWithReason(b: { id: string }, a: { id: string; ref: string }) {
  const row = await cardRow(b.id);
  expect(row.stack_base_card_id).toBe(a.id);
  expect((await orderGateRefusal(ctx().pool, row))?.code).toBe('dependency_decision_open');
  const wk = (await cardWorkability(ctx(), [row])).get(b.id);
  expect(wk).toMatchObject({ ok: false });
  expect(wk?.reason).toContain(`${a.ref}: the base card was cancelled`);
  expect(wk?.dependencyWait?.on).toEqual([
    expect.objectContaining({ cardId: a.id, awaited: 'decision', builtOn: true }),
  ]);
}

describe('build ahead: the base card of a stacked card is cancelled', () => {
  it('B stays held, shows its cancelled base card, and Ada gets exactly one wake (passes and a restart add none)', async () => {
    await reset();
    const { a, b } = await stacked();
    await cancel(a.id);
    await expectHeldWithReason(b, a);
    await until(async () => (await wakes(b.id)).length === 1);
    // further passes and a new wake source (a server restart) open nothing more
    expect(await stackCancelledPass(ctx())).toBe(0);
    expect(await stackPass(ctx())).toBe(0);
    const unhook = registerCeoWakes(ctx());
    try {
      expect(await stackCancelledPass(ctx())).toBe(0);
    } finally {
      unhook();
    }
    expect(await decisions(b.id)).toHaveLength(1);
    expect(await items(b.id)).toHaveLength(1);
    expect(await wakes(b.id)).toHaveLength(1);
    expect((await cardRow(b.id)).stack_base_card_id).toBe(a.id);
  });

  it('a card built directly on the cancelled card without an edge to it gets the decision too', async () => {
    await reset();
    const { a, b } = await stacked(false);
    await cancel(a.id);
    expect(await decisions(b.id)).toEqual([
      expect.objectContaining({ state: 'open', cancelled_card_id: a.id, built_on_sha: SHA_A }),
    ]);
    await expectHeldWithReason(b, a);
    await until(async () => (await wakes(b.id)).length === 1);
    expect(await stackCancelledPass(ctx())).toBe(0);
    expect(await wakes(b.id)).toHaveLength(1);
  });

  it('a base cancelled without a decision: the pass opens one, once, with one question and one wake', async () => {
    await reset();
    const { a, b } = await stacked();
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [a.id]);
    expect(await stackCancelledPass(ctx())).toBe(1);
    await expectHeldWithReason(b, a);
    expect(await items(b.id)).toHaveLength(1);
    await until(async () => (await wakes(b.id)).length === 1);
    expect(await stackCancelledPass(ctx())).toBe(0);
    expect(await decisions(b.id)).toHaveLength(1);
    expect(await items(b.id)).toHaveLength(1);
    expect(await wakes(b.id)).toHaveLength(1);
    // nothing was moved: no update onto the working branch was asked
    expect(await q(`SELECT 1 FROM runner_commands WHERE type IN ('card.restack','card.rebuild')`)).toEqual(
      [],
    );
  });

  it('an old exclusion-only record does not count; a landed or open base is left alone', async () => {
    await reset();
    const { a, b } = await stacked(false);
    await q(
      `INSERT INTO dependency_decisions (id, org_id, project_id, card_id, cancelled_card_id, dep_kind, built_on_sha,
                                         state, opened_at)
       SELECT gen_random_uuid(), org_id, project_id, $1, $2, 'code', $3, 'superseded', now() FROM cards WHERE id=$1`,
      [b.id, a.id, SHA_A],
    );
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [a.id]);
    expect(await stackCancelledPass(ctx())).toBe(1);
    expect((await decisions(b.id)).map((d) => d.state).sort()).toEqual(['open', 'superseded']);

    await reset();
    const open = await stacked();
    expect(await stackCancelledPass(ctx())).toBe(0);
    await q(`UPDATE cards SET status='cancelled', merged_into_working_at=now() WHERE id=$1`, [open.a.id]);
    expect(await stackCancelledPass(ctx())).toBe(0);
    expect(await decisions(open.b.id)).toHaveLength(0);
  });

  it('in a paused project nothing is opened until it is resumed, then exactly one decision', async () => {
    await reset();
    const { a, b } = await stacked();
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [a.id]);
    await q(`UPDATE projects SET paused_at = now() WHERE id=$1`, [w.projectId]);
    expect(await stackCancelledPass(ctx())).toBe(0);
    expect(await decisions(b.id)).toHaveLength(0);
    await q(`UPDATE projects SET paused_at = NULL WHERE id=$1`, [w.projectId]);
    expect(await stackCancelledPass(ctx())).toBe(1);
    expect(await stackCancelledPass(ctx())).toBe(0);
    await until(async () => (await wakes(b.id)).length === 1);
    expect(await wakes(b.id)).toHaveLength(1);
  });
});
