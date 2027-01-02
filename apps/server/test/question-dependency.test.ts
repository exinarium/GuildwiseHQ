import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { questionShiftCount } from '../src/commands/loop-breaker.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { pipeline } from './helpers/pipeline.ts';
import { twoOptions } from './helpers/questions.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * "Park me until card B merges": the answerer records the dependency in its question shift, so the asker's card waits
 * for B by itself instead of going back to the queue and asking again.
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
  fromFrame = r.received.length;
}

const cardRow = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0]!;
const itemsOf = (cardId: string) =>
  q('SELECT * FROM desk_items WHERE card_id=$1 ORDER BY created_at', [cardId]);

async function dispatchOnce() {
  await q('UPDATE workstations SET last_seen_at=$1 WHERE connected', [w.t.clock.now()]);
  await r.barrier();
  await p.dispatcher().run();
}

const untakenStart = (name: string, kind: 'card' | 'question') =>
  r.received
    .slice(fromFrame)
    .find(
      (f: any) =>
        f.type === 'shift.start' && f.kind === kind && f.agent.name === name && !taken.has(f.shiftId),
    ) as any;

/** The next shift of `kind` for `name` that nobody took yet, started. */
async function nextShift(name: string, kind: 'card' | 'question') {
  const deadline = Date.now() + 20_000;
  for (;;) {
    await dispatchOnce();
    const found = untakenStart(name, kind);
    if (found) {
      taken.add(found.shiftId);
      await p.startShift(r, found);
      return found;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for a ${kind} shift for ${name}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

/** An rpc from a running shift (the runner forwards what it does not answer itself). */
async function rpc(shiftId: string, method: string, params: Record<string, unknown> = {}) {
  const rpcId = randomUUID();
  const from = r.received.length;
  r.send('rpc.request', { rpcId, shiftId, method, params });
  return (await r.waitFor('rpc.response', (f) => f.rpcId === rpcId, 10_000, from)) as {
    ok: boolean;
    result?: any;
    error?: string;
  };
}

/** Card B (the dependency) is created first and moved out of the builder's reach; card A is the builder's card. */
async function twoCards() {
  const b = await w.card({ title: 'Core events', designNeeded: false });
  await q(`UPDATE cards SET stage='review' WHERE id=$1`, [b.id]);
  const a = await w.card({ title: 'Console numbers', designNeeded: false });
  return { a, b };
}

const parkMe = (shiftId: string, b: { ref: string }, topic: string) =>
  p.report(r, shiftId, {
    kind: 'question',
    topic,
    text: `This card has to wait until ${b.ref} has merged, its events are not there yet. Please park it until then.`,
    ...twoOptions(),
    doing: 'checking the dependency before building',
    blocking: true,
  });

describe('a question shift records that the card waits for another card', () => {
  it('an architect answering a question records the dependency; the card waits until it lands', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Ari', 'architect', 'senior');
    const { a, b } = await twoCards();

    const bea = await nextShift('Bea', 'card');
    expect(bea.brief.card.id).toBe(a.id);
    expect(await parkMe(bea.shiftId, b, 'dependency')).toMatchObject({ accepted: true });
    r.ended(bea.shiftId, 'reported');
    expect((await cardRow(a.id)).status).toBe('blocked');
    const item = (await itemsOf(a.id)).at(-1)!;

    const ari = await nextShift('Ari', 'question');
    const res = await rpc(ari.shiftId, 'card.depend', { on: b.ref });
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.result.message).toMatch(/now depends on/);
    expect(
      await q('SELECT 1 FROM card_dependencies WHERE card_id=$1 AND depends_on_card_id=$2', [a.id, b.id]),
    ).toHaveLength(1);

    await p.report(r, ari.shiftId, {
      kind: 'answer',
      itemId: item.id,
      text: `Recorded the dependency on ${b.ref}; the card resumes when it has merged.`,
    });
    r.ended(ari.shiftId, 'reported');
    await r.barrier();
    expect((await cardRow(a.id)).status).toBe('queued');

    // The answer requeued the card, but the dependency holds it out of build: no new shift, no new question.
    for (let i = 0; i < 3; i++) await dispatchOnce();
    expect(untakenStart('Bea', 'card')).toBeUndefined();
    expect(await questionShiftCount(w.t.app.ctx.pool, a.id, new Date(0))).toBe(1);

    // B lands: A goes to its builder again by itself.
    await q(`UPDATE cards SET status='done' WHERE id=$1`, [b.id]);
    const again = await nextShift('Bea', 'card');
    expect(again.brief.card.id).toBe(a.id);
    r.ended(again.shiftId, 'stopped');
  });

  it('a builder answering as a peer still may not record a dependency', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Sam', 'builder', 'senior');
    const { a, b } = await twoCards();

    const bea = await nextShift('Bea', 'card');
    expect(bea.brief.card.id).toBe(a.id);
    expect(await parkMe(bea.shiftId, b, 'code')).toMatchObject({ accepted: true });
    r.ended(bea.shiftId, 'reported');

    const sam = await nextShift('Sam', 'question');
    const res = await rpc(sam.shiftId, 'card.depend', { on: b.ref });
    expect(res.ok).toBe(false);
    // Resolving the question's card does not widen the roles: the answering agent's role is checked.
    expect(res.error).toMatch(/architect, planner or BA/);
    expect(await q('SELECT 1 FROM card_dependencies WHERE card_id=$1', [a.id])).toHaveLength(0);
    r.ended(sam.shiftId, 'stopped');
  });
});
