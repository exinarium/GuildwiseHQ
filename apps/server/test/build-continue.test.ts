import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectLoops } from '../src/ceo/detectors.ts';
import { continueAllowedAt } from '../src/commands/continue.ts';
import { questionShiftCount } from '../src/commands/loop-breaker.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { pipeline } from './helpers/pipeline.ts';
import { twoOptions } from './helpers/questions.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * A large card does not fit in one build shift. The builder ends an unfinished shift with `aom continue`: the card
 * stays queued in Build and no question is raised, so shift after shift never trips the question-loop alarm.
 */

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
let fromFrame = 0;
const taken = new Set<string>();
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, project: {} });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

async function reset() {
  await q(
    `TRUNCATE cards, card_dependencies, card_handoffs, card_transitions, shifts, threads, thread_messages,
       desk_items, card_blockers, ledger_entries, runner_commands, runner_inbox, devops_requests, ceo_settings CASCADE`,
  );
  await q('DELETE FROM agents WHERE NOT is_devops');
  await q('UPDATE projects SET stop_loss = NULL');
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  fromFrame = r.received.length;
}

const cardRow = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0]!;
const itemsOf = (cardId: string) =>
  q('SELECT * FROM desk_items WHERE card_id=$1 ORDER BY created_at', [cardId]);
const questionLoops = async (cardId: string) =>
  (await detectLoops(w.t.app.ctx.pool)).filter((l) => l.fingerprint === `loop:questions:${cardId}`);

/** The next shift of `kind` for `name` that nobody took yet, started. */
async function nextShift(name: string, kind: 'card' | 'question') {
  const deadline = Date.now() + 20_000;
  for (;;) {
    await q('UPDATE workstations SET last_seen_at=$1 WHERE connected', [w.t.clock.now()]);
    await r.barrier();
    await p.dispatcher().run();
    const found = r.received
      .slice(fromFrame)
      .find(
        (f: any) =>
          f.type === 'shift.start' && f.kind === kind && f.agent.name === name && !taken.has(f.shiftId),
      ) as any;
    if (found) {
      taken.add(found.shiftId);
      await p.startShift(r, found);
      return found;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for a ${kind} shift for ${name}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

describe('an unfinished build', () => {
  it('goes on shift after shift without a question', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Large card' });

    for (let n = 1; n <= 5; n++) {
      const bea = await nextShift('Bea', 'card');
      expect(bea.brief.card.id).toBe(card.id);
      expect(bea.brief.shift).toMatchObject({ stage: 'build', continueAllowed: true });
      expect(
        await p.report(r, bea.shiftId, { kind: 'continue', note: `batch ${n} done; next: batch ${n + 1}` }),
      ).toMatchObject({ accepted: true });
      r.ended(bea.shiftId, 'reported');
      await r.barrier();
      const row = await cardRow(card.id);
      expect(row).toMatchObject({ status: 'queued', stage: 'build', claim_id: null, retry_after: null });
      expect(await itemsOf(card.id)).toHaveLength(0);
    }

    expect(await questionShiftCount(w.t.app.ctx.pool, card.id, new Date(0))).toBe(0);
    expect(await questionLoops(card.id)).toHaveLength(0);
    const notes = await q(
      `SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE 'Not finished%'`,
      [card.id],
    );
    expect(notes).toHaveLength(5);
    expect(notes.map((m) => m.body).join('\n')).toContain('batch 5 done; next: batch 6');
    const released = await q(
      `SELECT payload FROM events WHERE type='ClaimReleased' AND payload->>'cardId'=$1`,
      [card.id],
    );
    expect(released.map((e) => e.payload.reason)).toEqual(Array(5).fill('continue'));
  });

  it('is refused outside a build stage and leaves the claim alone', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'Reviewed card' });
    const bea = await nextShift('Bea', 'card');
    await q(`UPDATE cards SET stage='review' WHERE id=$1`, [card.id]);
    const before = await cardRow(card.id);
    const res = await p.report(r, bea.shiftId, { kind: 'continue', note: 'not done' });
    expect(res).toMatchObject({ accepted: false });
    expect((res as any).error).toContain('build stage');
    const after = await cardRow(card.id);
    expect(after).toMatchObject({
      status: before.status,
      claim_id: before.claim_id,
      claim_shift_id: bea.shiftId,
    });
    r.ended(bea.shiftId, 'stopped');
  });
});

describe('the question-loop guard', () => {
  it('still catches a card that asks to be sent back to Build every shift', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Ari', 'architect', 'senior');
    const card = await w.card({ title: 'Asking card' });

    for (let n = 1; n <= 5; n++) {
      const bea = await nextShift('Bea', 'card');
      expect(bea.brief.card.id).toBe(card.id);
      expect(
        await p.report(r, bea.shiftId, {
          kind: 'question',
          topic: 'order',
          text: `Shift ${n}: the time is up and the card is not finished (batch ${n} of 8 done). Send me back to Build?`,
          ...twoOptions(),
          doing: `building batch ${n + 1}`,
          force: true,
        }),
      ).toMatchObject({ accepted: true });
      r.ended(bea.shiftId, 'reported');
      const item = (await itemsOf(card.id)).at(-1)!;
      const ari = await nextShift('Ari', 'question');
      await p.report(r, ari.shiftId, {
        kind: 'answer',
        itemId: item.id,
        text: 'Continue on this branch next shift.',
      });
      r.ended(ari.shiftId, 'reported');
      await r.barrier();
      await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
    }

    expect(await questionShiftCount(w.t.app.ctx.pool, card.id, new Date(0))).toBe(5);
    expect(await questionLoops(card.id)).toHaveLength(1);
  });
});

describe('where continue is offered', () => {
  it('only at a stage a builder claims', () => {
    expect(continueAllowedAt({ claimRole: 'builder' })).toBe(true);
    expect(continueAllowedAt({ claimRole: 'reviewer' })).toBe(false);
    expect(continueAllowedAt({ claimRole: 'architect' })).toBe(false);
    expect(continueAllowedAt({ claimRole: null })).toBe(false);
    expect(continueAllowedAt(undefined)).toBe(false);
  });
});
