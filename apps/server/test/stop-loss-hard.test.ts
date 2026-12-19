import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cardUsage,
  limitReached,
  personGrantSinceLastBuild,
  stopLossBudget,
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

async function personEvent(cardId: string, type: string, at: Date) {
  await q(
    `INSERT INTO events (stream_id, stream_version, type, payload, actor_kind, actor_id, audience, created_at)
     VALUES ($1, $2, $3, '{}'::jsonb, 'user', $4, 'org', $5)`,
    [`card-${cardId}`, 900_000 + ++seq, type, w.owner.id, at],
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
