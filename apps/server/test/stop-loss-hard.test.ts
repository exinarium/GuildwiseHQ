import { STOP_LOSS_EXTENSION } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cardUsage,
  limitReached,
  personGrantSinceLastBuild,
  stopLossBudget,
  stopLossExtensions,
  usageWithRejection,
} from '../src/commands/stop-loss.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The rework cap is hard: a card that used its build-pass or review-round budget gets no further pass at claim (the one
 * place every card shift starts) unless a person decided it, and a recorded arbitration grants exactly one pass.
 */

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

const pool = () => w.t.app.ctx.pool;
const cardRow = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0]!;
const stopItems = (cardId: string) =>
  q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind='stop_loss' ORDER BY created_at`, [cardId]);
let seq = 0;

async function setup() {
  await freshState();
  await q('DELETE FROM desk_items');
  await q('DELETE FROM card_stop_loss_baseline');
  await q('UPDATE projects SET stop_loss = NULL');
  await w.hire('Bea', 'builder', 'junior');
  await w.hire('Rex', 'reviewer', 'senior');
  const card = await w.card({ title: 'Hard cap', designNeeded: false });
  return card;
}

async function handoff(cardId: string, stage: string, outcome: string, at = new Date(Date.now() - 60_000)) {
  await q(
    `INSERT INTO card_handoffs (id, card_id, stage, outcome, note, event_seq, created_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 'x', 0, $4)`,
    [cardId, stage, outcome, at],
  );
}

async function personEvent(
  cardId: string,
  type: string,
  at: Date,
  payload: Record<string, unknown> = { toStage: 'build' },
) {
  await q(
    `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, actor_id, audience, created_at)
     VALUES ($1, $2, $3, $4::jsonb, 'user', $5, 'org', $6)`,
    [`card-${cardId}`, 900_000 + ++seq, type, JSON.stringify({ cardId, ...payload }), w.owner.id, at],
  );
}

async function answerItem(itemId: string) {
  await q(`UPDATE desk_items SET status='answered', updated_at=now() WHERE id=$1`, [itemId]);
}

describe('limitReached at claim', () => {
  const usage = (b: number, rr: number) => ({ buildPasses: b, reviewRounds: rr, shifts: 0 });
  const budget = { buildPasses: 2, reviewRounds: 2, shifts: 10 };
  it('stops a build pass or a review start at budget, not before', () => {
    expect(limitReached(usage(2, 0), budget, { buildPass: true })).toBe('build passes');
    expect(limitReached(usage(1, 0), budget, { buildPass: true })).toBeNull();
    expect(limitReached(usage(0, 2), budget, { reviewStart: true })).toBe('review rounds');
    expect(limitReached(usage(0, 1), budget, { reviewStart: true })).toBeNull();
    // the old callers are unchanged
    expect(limitReached(usage(2, 0), budget)).toBeNull();
  });
});

describe('claim enforces the build-pass budget', () => {
  it('parks a card queued in build at its build-pass budget, with no shift', async () => {
    const card = await setup();
    const budget = await stopLossBudget(pool(), await cardRow(card.id));
    for (let i = 0; i < budget.buildPasses; i++) await handoff(card.id, 'build', 'handoff');
    expect((await cardUsage(pool(), card.id)).buildPasses).toBe(budget.buildPasses);
    await w.t.app.ctx.services.dispatcher.run();
    const row = await cardRow(card.id);
    expect(row.status).toBe('blocked');
    const items = await stopItems(card.id);
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toContain('build passes');
    expect(await q('SELECT 1 FROM shifts WHERE card_id=$1', [card.id])).toHaveLength(0);
  });

  it('a system send-back (lapsed evidence) at budget is parked too', async () => {
    const card = await setup();
    const budget = await stopLossBudget(pool(), await cardRow(card.id));
    for (let i = 0; i < budget.buildPasses; i++) await handoff(card.id, 'build', 'handoff');
    await q(
      `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, audience)
       VALUES ($1, $2, 'EvidenceLapsed', '{}'::jsonb, 'system', 'org')`,
      [`card-${card.id}`, 900_000 + ++seq],
    );
    expect(await personGrantSinceLastBuild(pool(), card.id)).toBe(false);
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('blocked');
  });

  it('a card below its budget is claimed as before', async () => {
    const card = await setup();
    await handoff(card.id, 'build', 'handoff');
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('claimed');
    expect(await stopItems(card.id)).toHaveLength(0);
  });

  it('a recorded arbitration grants exactly one more pass', async () => {
    const card = await setup();
    const base = await stopLossBudget(pool(), await cardRow(card.id));
    for (let i = 0; i < base.buildPasses; i++) await handoff(card.id, 'build', 'handoff');
    await w.t.app.ctx.services.dispatcher.run();
    const [item] = await stopItems(card.id);
    expect(item?.status).toBe('open');
    await answerItem(item!.id);
    const extended = await stopLossBudget(pool(), await cardRow(card.id));
    expect(extended.buildPasses).toBe(base.buildPasses + 1);
    await q(`UPDATE cards SET status='queued', updated_at=now() WHERE id=$1`, [card.id]);
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('claimed');
    // that pass ends in a handoff; the next send-back is parked again
    await q(`UPDATE cards SET status='queued', claim_id=NULL, claimed_by_agent_id=NULL WHERE id=$1`, [
      card.id,
    ]);
    await handoff(card.id, 'build', 'handoff', new Date());
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('blocked');
    expect(await stopItems(card.id)).toHaveLength(2);
  });

  it('a person send-back grants one pass, then the next system send-back parks', async () => {
    const card = await setup();
    const base = await stopLossBudget(pool(), await cardRow(card.id));
    for (let i = 0; i < base.buildPasses; i++)
      await handoff(card.id, 'build', 'handoff', new Date(Date.now() - 120_000));
    await personEvent(card.id, 'CardMovedByManager', new Date(Date.now() - 30_000));
    expect(await personGrantSinceLastBuild(pool(), card.id)).toBe(true);
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('claimed');
    expect(await stopItems(card.id)).toHaveLength(0);
    // the build handoff of that pass moves the window: the grant is used up
    await handoff(card.id, 'build', 'handoff', new Date());
    expect(await personGrantSinceLastBuild(pool(), card.id)).toBe(false);
  });
});

describe('claim enforces the review-round budget', () => {
  it('parks a card queued in review at its review-round budget', async () => {
    const card = await setup();
    const budget = await stopLossBudget(pool(), await cardRow(card.id));
    for (let i = 0; i < budget.reviewRounds; i++) await handoff(card.id, 'review', 'changes');
    await q(`UPDATE cards SET stage='review', status='queued' WHERE id=$1`, [card.id]);
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('blocked');
    const items = await stopItems(card.id);
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toContain('review rounds');
  });
});

/** A card at its build-pass budget, the last build handoff two minutes ago, queued in build. */
async function atBuildBudget() {
  const card = await setup();
  const base = await stopLossBudget(pool(), await cardRow(card.id));
  for (let i = 0; i < base.buildPasses; i++)
    await handoff(card.id, 'build', 'handoff', new Date(Date.now() - 120_000));
  return { card, base };
}

const ago = (s: number) => new Date(Date.now() - s * 1000);
/** What `approval.ts` records on the card when a person approves a step (no rework). */
const ownerApproval = { fromStage: 'owner_approval', toStage: 'build', outcome: 'approve' };
/** What `approval.ts` records when a person sends a step back. */
const approvalSendBack = {
  fromStage: 'owner_approval',
  toStage: 'build',
  outcome: 'send_back',
  rework: true,
};
/** What the needs-split "build it as designed" answer records (the CEO acts as the owner, so a user actor). */
const needsSplitBuild = { fromStage: 'investigate', toStage: 'build', outcome: 'handoff' };

async function expectParked(cardId: string, shiftsBefore = 0) {
  await w.t.app.ctx.services.dispatcher.run();
  expect((await cardRow(cardId)).status).toBe('blocked');
  const items = await stopItems(cardId);
  expect(items).toHaveLength(1);
  expect(items[0]?.title).toContain('build passes');
  expect(await q('SELECT 1 FROM shifts WHERE card_id=$1', [cardId])).toHaveLength(shiftsBefore);
}

describe('only a person send-back passes the budget', () => {
  it('an approval send-back grants exactly one build pass', async () => {
    const { card } = await atBuildBudget();
    await personEvent(card.id, 'StageCompleted', ago(30), approvalSendBack);
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(true);
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('claimed');
    // the pass it unlocked ends in a build handoff: the same send-back does not unlock a second one
    await handoff(card.id, 'build', 'handoff', new Date());
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(false);
    await q(`UPDATE cards SET status='queued', claim_id=NULL, claimed_by_agent_id=NULL WHERE id=$1`, [
      card.id,
    ]);
    // no new shift: only the one of the granted pass
    await expectParked(card.id, 1);
  });

  it('a manual QA send-back, a requirement gap kept open and an owner move to build grant', async () => {
    const { card } = await atBuildBudget();
    await personEvent(card.id, 'QaSentBack', ago(30), { fromStage: 'qa_steps', toStage: 'build' });
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(true);
    const c2 = (await atBuildBudget()).card;
    await personEvent(c2.id, 'RequirementGapKeptOpen', ago(30), {});
    expect(await personGrantSinceLastBuild(pool(), c2.id, 'build')).toBe(true);
    expect(await personGrantSinceLastBuild(pool(), c2.id, 'review')).toBe(false);
    const c3 = (await atBuildBudget()).card;
    await personEvent(c3.id, 'CardReopened', ago(30), { toStage: 'build' });
    expect(await personGrantSinceLastBuild(pool(), c3.id, 'build')).toBe(true);
  });

  it('an owner forward approval does not grant a build pass past the budget', async () => {
    const { card } = await atBuildBudget();
    await personEvent(card.id, 'StageCompleted', ago(30), ownerApproval);
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(false);
    await expectParked(card.id);
  });

  it('the needs-split "build" answer (CEO as the owner) does not grant a build pass', async () => {
    const { card } = await atBuildBudget();
    await personEvent(card.id, 'StageCompleted', ago(30), needsSplitBuild);
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(false);
    await expectParked(card.id);
  });

  it('a needs-split confirm or split answer (move to the first stage) does not grant', async () => {
    const { card } = await atBuildBudget();
    await personEvent(card.id, 'CardMovedByManager', ago(40), { fromStage: 'build', toStage: 'planning' });
    // the card later came back through the agent stages and is queued in build
    await q(`UPDATE cards SET stage='build', status='queued' WHERE id=$1`, [card.id]);
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(false);
    await expectParked(card.id);
  });

  it('a needs-split "continue" answer (move back to design) does not grant', async () => {
    const { card } = await atBuildBudget();
    await personEvent(card.id, 'CardMovedByManager', ago(40), {
      fromStage: 'planning',
      toStage: 'investigate',
    });
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(false);
    await expectParked(card.id);
  });

  it('mixed: approval and needs-split answer do not grant, the person send-back after them does, once', async () => {
    const { card } = await atBuildBudget();
    await personEvent(card.id, 'StageCompleted', ago(50), ownerApproval);
    await personEvent(card.id, 'StageCompleted', ago(40), needsSplitBuild);
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(false);
    await personEvent(card.id, 'StageCompleted', ago(30), approvalSendBack);
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(true);
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('claimed');
    await handoff(card.id, 'build', 'handoff', new Date());
    await q(`UPDATE cards SET status='queued', claim_id=NULL, claimed_by_agent_id=NULL WHERE id=$1`, [
      card.id,
    ]);
    // no new shift: only the one of the granted pass
    await expectParked(card.id, 1);
  });

  it('a person move into review grants a review start, not a build pass', async () => {
    const card = await setup();
    await personEvent(card.id, 'CardMovedByManager', ago(30), { toStage: 'review' });
    expect(await personGrantSinceLastBuild(pool(), card.id, 'review')).toBe(true);
    expect(await personGrantSinceLastBuild(pool(), card.id, 'build')).toBe(false);
  });

  it('an explicit stop-loss extension is counted and adds one build pass and one review round', async () => {
    const { card, base } = await atBuildBudget();
    await w.t.app.ctx.services.dispatcher.run();
    const [item] = await stopItems(card.id);
    await answerItem(item!.id);
    expect(await stopLossExtensions(pool(), card.id)).toBe(1);
    const extended = await stopLossBudget(pool(), await cardRow(card.id));
    expect(extended.buildPasses).toBe(base.buildPasses + STOP_LOSS_EXTENSION.buildPasses);
    expect(extended.reviewRounds).toBe(base.reviewRounds + STOP_LOSS_EXTENSION.reviewRounds);
    await q(`UPDATE cards SET status='queued', updated_at=now() WHERE id=$1`, [card.id]);
    await w.t.app.ctx.services.dispatcher.run();
    expect((await cardRow(card.id)).status).toBe('claimed');
  });
});

describe('review rounds (GWP-236)', () => {
  it('a merge-review rejection is a review round, a pre-review rejection is not', async () => {
    const card = await setup();
    await handoff(card.id, 'review', 'changes');
    await handoff(card.id, 'merge_review', 'changes');
    await handoff(card.id, 'pre_review', 'changes');
    await handoff(card.id, 'merge_review', 'handoff');
    expect((await cardUsage(pool(), card.id)).reviewRounds).toBe(2);
  });

  it('the stop-loss text at a rejection adds the round only when it is counted', () => {
    const u = { buildPasses: 7, reviewRounds: 3, shifts: 20 };
    expect(usageWithRejection(u, 'pre_review').reviewRounds).toBe(3);
    expect(usageWithRejection(u, 'review').reviewRounds).toBe(4);
    expect(usageWithRejection(u, 'merge_review').reviewRounds).toBe(4);
    expect(usageWithRejection(u, 'pre_review')).toEqual(u);
  });
});
