import { describe, expect, it } from 'vitest';
import {
  fingerprintOf,
  OPERATOR,
  operatorWakeDecision,
  type WakeMemory,
  type WakeNow,
} from '../src/index.ts';

const T0 = new Date('2026-12-01T00:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const HOUR = 60;

describe('fingerprintOf', () => {
  it('is the sorted id=state pairs, whatever the insertion order', () => {
    expect(fingerprintOf({ b: 'build|blocked', a: 'test|waiting' })).toBe('a=test|waiting,b=build|blocked');
    expect(fingerprintOf({})).toBe('');
  });
});

describe('operatorWakeDecision: unclaimed (a member set)', () => {
  const set = { c1: 'build|blocked', c2: 'build|blocked' };

  it('a condition never seen wakes Ada (new) and remembers every member', () => {
    const d = operatorWakeDecision(null, { members: set }, at(0));
    expect(d).toMatchObject({ wake: true, why: 'new', added: ['c1', 'c2'] });
    expect(Object.keys(d.memory.members)).toEqual(['c1', 'c2']);
    expect(d.memory.wokeAt).toBe(at(0).toISOString());
    expect(d.memory.state).toBe(fingerprintOf(set));
  });

  it('an unchanged set is known: no wake, the memory is refreshed', () => {
    const first = operatorWakeDecision(null, { members: set }, at(0));
    const d = operatorWakeDecision(first.memory, { members: set }, at(5));
    expect(d).toMatchObject({ wake: false, why: 'known', added: [] });
    expect(d.memory.members.c1?.seenAt).toBe(at(5).toISOString());
    expect(d.memory.wokeAt).toBe(at(0).toISOString());
  });

  it('a card added to the set wakes Ada (changed) and names it', () => {
    const first = operatorWakeDecision(null, { members: set }, at(0));
    const d = operatorWakeDecision(first.memory, { members: { ...set, c3: 'test|waiting' } }, at(5));
    expect(d).toMatchObject({ wake: true, why: 'changed', added: ['c3'] });
  });

  it('a member whose state changed (blocked -> waiting) wakes Ada', () => {
    const first = operatorWakeDecision(null, { members: set }, at(0));
    const d = operatorWakeDecision(first.memory, { members: { ...set, c2: 'build|waiting' } }, at(5));
    expect(d).toMatchObject({ wake: true, why: 'changed', added: ['c2'] });
  });

  it('a set that only shrinks (a card was claimed) does not wake', () => {
    const first = operatorWakeDecision(null, { members: set }, at(0));
    const d = operatorWakeDecision(first.memory, { members: { c1: 'build|blocked' } }, at(5));
    expect(d).toMatchObject({ wake: false, why: 'known' });
    // The card that left is still remembered, for the flap guard.
    expect(d.memory.members.c2?.seenAt).toBe(at(0).toISOString());
  });

  it('a card that flaps out and back within the cooldown is not new; after the cooldown it is', () => {
    const first = operatorWakeDecision(null, { members: set }, at(0));
    const out = operatorWakeDecision(first.memory, { members: { c1: 'build|blocked' } }, at(5));
    const back = operatorWakeDecision(out.memory, { members: set }, at(5 * HOUR));
    expect(back.wake).toBe(false);
    const late = operatorWakeDecision(out.memory, { members: set }, at(OPERATOR.cooldownHours * HOUR + 3));
    expect(late).toMatchObject({ wake: true, why: 'changed', added: ['c2'] });
  });

  it('a cleared condition remembered on its closed row does not wake again for the same cards', () => {
    const first = operatorWakeDecision(null, { members: set }, at(0));
    // The row closed at 0:05 (the set emptied); the same cards are back at 1:00.
    const d = operatorWakeDecision(first.memory, { members: set }, at(HOUR));
    expect(d.wake).toBe(false);
  });

  it('a deadline that fell due wakes Ada once, even for a known set', () => {
    const first = operatorWakeDecision(null, { members: set }, at(0));
    const due = { members: set, dueAt: at(30) };
    expect(operatorWakeDecision(first.memory, due, at(25)).wake).toBe(false);
    const d = operatorWakeDecision(first.memory, due, at(30));
    expect(d).toMatchObject({ wake: true, why: 'due' });
    expect(operatorWakeDecision(d.memory, due, at(35))).toMatchObject({ wake: false, why: 'known' });
  });
});

describe('operatorWakeDecision: keyed conditions (blocked, stop_loss)', () => {
  it('blocked: unchanged state is known, a changed state wakes, a legacy row with no state wakes once', () => {
    const first = operatorWakeDecision(null, { state: 'blocked:q1' }, at(0));
    expect(first).toMatchObject({ wake: true, why: 'new' });
    expect(operatorWakeDecision(first.memory, { state: 'blocked:q1' }, at(5)).why).toBe('known');
    expect(operatorWakeDecision(first.memory, { state: 'blocked:q2' }, at(5))).toMatchObject({
      wake: true,
      why: 'changed',
    });
    const legacy: WakeMemory = { state: null, members: {}, wokeAt: at(0).toISOString() };
    expect(operatorWakeDecision(legacy, { state: 'blocked:q1' }, at(5)).why).toBe('changed');
  });

  it('a condition with no state (the key says it all) wakes when new, then stays known', () => {
    const first = operatorWakeDecision(null, {}, at(0));
    expect(first.why).toBe('new');
    expect(first.memory.state).toBeNull();
    expect(operatorWakeDecision(first.memory, {}, at(5)).why).toBe('known');
  });

  it('stop_loss with an escalation deadline: due once at the deadline, then once at the next one', () => {
    const first = operatorWakeDecision(null, { dueAt: at(15) }, at(0));
    expect(first.why).toBe('new');
    expect(operatorWakeDecision(first.memory, { dueAt: at(15) }, at(10)).why).toBe('known');
    const due = operatorWakeDecision(first.memory, { dueAt: at(15) }, at(15));
    expect(due.why).toBe('due');
    expect(operatorWakeDecision(due.memory, { dueAt: at(15) }, at(20)).why).toBe('known');
    expect(operatorWakeDecision(due.memory, { dueAt: at(60) }, at(60)).why).toBe('due');
  });

  it('a deadline already past when the condition is first seen is one wake (new), not two', () => {
    const first = operatorWakeDecision(null, { dueAt: at(-5) }, at(0));
    expect(first.why).toBe('new');
    expect(operatorWakeDecision(first.memory, { dueAt: at(-5) }, at(5)).why).toBe('known');
  });
});

/** A small deterministic generator (LCG), so the simulation is the same on every run. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('operatorWakeDecision: 48 hours of operator passes', () => {
  it('a static unclaimed set wakes once in 576 passes, and every injected condition wakes on the pass it appears', () => {
    const PASSES = (48 * 60) / OPERATOR.intervalMinutes;
    expect(PASSES).toBe(576);
    const rnd = lcg(601);
    const unclaimed = { c1: 'build|blocked', c2: 'review|waiting', c3: 'build|blocked' };
    const open = new Map<string, WakeMemory>();
    const closed = new Map<string, { memory: WakeMemory; at: Date }>();
    const injected = new Map<string, { from: number; until: number; now: (p: number) => WakeNow }>();
    const wakes: Array<{ key: string; pass: number }> = [];
    let n = 0;
    for (let pass = 0; pass < PASSES; pass++) {
      const now = at(pass * OPERATOR.intervalMinutes);
      // Up to three new conditions at random passes: keyed ones, a changing state and a deadline.
      const count = rnd() < 0.08 ? 1 + Math.floor(rnd() * 3) : 0;
      for (let i = 0; i < count; i++) {
        const key = `injected:${n++}`;
        const life = 1 + Math.floor(rnd() * 40);
        const kind = Math.floor(rnd() * 3);
        const due = now.getTime() + 15 * 60_000;
        injected.set(key, {
          from: pass,
          until: pass + life,
          now:
            kind === 0
              ? () => ({ state: 'blocked' })
              : kind === 1
                ? () => ({ members: { [`x${key}`]: 'build|blocked' } })
                : () => ({ dueAt: new Date(due) }),
        });
      }
      const live = new Map<string, WakeNow>([['stuck:unclaimed', { members: unclaimed }]]);
      for (const [key, c] of injected) if (pass >= c.from && pass < c.until) live.set(key, c.now(pass));
      for (const [key, cur] of live) {
        const was = closed.get(key);
        const prev =
          open.get(key) ??
          (was && now.getTime() - was.at.getTime() < OPERATOR.cooldownHours * 3_600_000 ? was.memory : null);
        const d = operatorWakeDecision(prev, cur, now);
        open.set(key, d.memory);
        closed.delete(key);
        if (d.wake) wakes.push({ key, pass });
      }
      for (const [key, memory] of open)
        if (!live.has(key)) {
          open.delete(key);
          closed.set(key, { memory, at: now });
        }
    }
    expect(wakes.filter((w) => w.key === 'stuck:unclaimed')).toEqual([{ key: 'stuck:unclaimed', pass: 0 }]);
    expect(injected.size).toBeGreaterThan(20);
    for (const [key, c] of injected) {
      const first = wakes.find((w) => w.key === key);
      expect(first, key).toBeDefined();
      expect(first?.pass, key).toBe(c.from);
    }
    // Every deadline condition that lived past its deadline woke a second time, exactly once.
    for (const [key, c] of injected) {
      const cur = c.now(c.from);
      if (!cur.dueAt) continue;
      const lived = Math.min(c.until, PASSES) - c.from > 3;
      expect(wakes.filter((w) => w.key === key).length, key).toBe(lived ? 2 : 1);
    }
  });
});
