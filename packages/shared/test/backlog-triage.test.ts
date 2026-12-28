import { describe, expect, it } from 'vitest';
import {
  backlogItemReservation,
  capReleaseNow,
  isRareCase,
  renderOperatorSection,
  renderTriageLines,
  similarity,
  type TriageDecision,
  type TriageGateInput,
  type TriageItemFacts,
  triageGate,
  triageVerdict,
} from '../src/index.ts';

const now = new Date('2026-12-22T10:00:00Z');
const old = new Date('2026-01-01T00:00:00Z');

const item = (over: Partial<TriageItemFacts> = {}): TriageItemFacts => ({
  id: 'i1',
  title: 'Export to CSV',
  description: '',
  priority: 'normal',
  tags: [],
  flagged: false,
  source: 'agent',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  liveLinkedCards: [],
  previous: [],
  ...over,
});
const repeat = (kind: 'item_dropped' | 'item_done' | 'item_open' | 'card_done', reason?: string) => ({
  kind,
  id: 'x1',
  label: kind === 'card_done' ? 'PAW-40' : 'Retry login on DNS error',
  at: new Date('2026-12-02T00:00:00Z'),
  reason,
});

describe('triageVerdict', () => {
  it('1 covered by a live card: park', () => {
    const d = triageVerdict(item({ priority: 'critical', liveLinkedCards: ['PAW-9'] }), now);
    expect([d.verdict, d.rule]).toEqual(['park', 'covered_by_card']);
    expect(d.reason).toContain('PAW-9');
  });
  it('2 repeat of a dropped item: drop with its reason, even for a critical rare case', () => {
    const d = triageVerdict(
      item({ priority: 'critical', title: 'rare crash', repeatOf: repeat('item_dropped', 'not worth it') }),
      now,
    );
    expect([d.verdict, d.rule]).toEqual(['drop', 'repeat_dropped']);
    expect(d.reason).toContain('not worth it');
    expect(d.repeatOfId).toBe('x1');
  });
  it('3 rare case that repeats a fixed one: drop; otherwise park', () => {
    const rare = triageVerdict(item({ title: 'Rare DNS error', repeatOf: repeat('card_done') }), now);
    expect([rare.verdict, rare.reason]).toEqual([
      'drop',
      'Rare case already fixed in PAW-40 on 2026-12-02. Not fixing it again.',
    ]);
    const plain = triageVerdict(item({ priority: 'high', repeatOf: repeat('item_done') }), now);
    expect([plain.verdict, plain.rule]).toEqual(['park', 'repeat_fixed']);
  });
  it('4 duplicate of another open item: drop', () => {
    const d = triageVerdict(item({ repeatOf: repeat('item_open') }), now);
    expect([d.verdict, d.rule]).toEqual(['drop', 'repeat_open']);
  });
  it('5 a rare case is parked, never released, whatever its priority', () => {
    for (const priority of ['critical', 'high', 'normal', 'low'] as const) {
      const d = triageVerdict(item({ priority, flagged: true, tags: ['rare-case'] }), now);
      expect([d.verdict, d.rule]).toEqual(['park', 'rare_case']);
    }
    expect(
      triageVerdict(item({ title: 'Fails intermittently on resize', priority: 'high' }), now).verdict,
    ).toBe('park');
  });
  it('5 an item that waited a batch but is a rare case stays parked', () => {
    const prev = [
      { verdict: 'next_batch' as const, state: 'acted' as const, runKey: 'r1', at: old, rule: 'normal' },
    ];
    expect(triageVerdict(item({ tags: ['edge-case'], previous: prev }), now).verdict).toBe('park');
  });
  it('6 parked twice and unchanged: drop; edited after the park: not dropped', () => {
    const parks = [
      {
        verdict: 'park' as const,
        state: 'acted' as const,
        runKey: 'r2',
        at: new Date('2026-06-01'),
        rule: 'low',
      },
      {
        verdict: 'park' as const,
        state: 'acted' as const,
        runKey: 'r1',
        at: new Date('2026-05-01'),
        rule: 'low',
      },
    ];
    const d = triageVerdict(
      item({ priority: 'low', previous: parks, updatedAt: new Date('2026-04-01') }),
      now,
    );
    expect([d.verdict, d.rule]).toEqual(['drop', 'parked_unchanged']);
    const edited = triageVerdict(
      item({ priority: 'low', previous: parks, updatedAt: new Date('2026-06-05') }),
      now,
    );
    expect(edited.verdict).toBe('park');
  });
  it('7 stale low priority that was parked once: drop', () => {
    const prev = [
      {
        verdict: 'park' as const,
        state: 'acted' as const,
        runKey: 'r1',
        at: new Date('2026-12-01'),
        rule: 'low',
      },
    ];
    const d = triageVerdict(
      item({ priority: 'low', createdAt: old, updatedAt: new Date('2026-12-05'), previous: prev }),
      now,
    );
    expect([d.verdict, d.rule]).toEqual(['drop', 'stale_low']);
  });
  it('8 waited a batch: release now', () => {
    const prev = [
      { verdict: 'next_batch' as const, state: 'acted' as const, runKey: 'r1', at: old, rule: 'normal' },
    ];
    expect(triageVerdict(item({ previous: prev }), now).rule).toBe('waited_a_batch');
  });
  it('9 urgent or flagged: release now', () => {
    expect(triageVerdict(item({ priority: 'high' }), now).verdict).toBe('release_now');
    expect(triageVerdict(item({ priority: 'critical' }), now).verdict).toBe('release_now');
    expect(triageVerdict(item({ flagged: true, priority: 'low' }), now).verdict).toBe('release_now');
  });
  it('10 normal: next batch, 11 low: park', () => {
    expect(triageVerdict(item(), now).verdict).toBe('next_batch');
    expect(triageVerdict(item({ priority: 'low' }), now).verdict).toBe('park');
  });
  it('is deterministic: the same facts give the same verdict', () => {
    const f = item({ priority: 'high' });
    expect(triageVerdict(f, now)).toEqual(triageVerdict(f, now));
  });
});

describe('capReleaseNow', () => {
  it('keeps 5 of 7 urgent items, ranked by priority, flag and age; the rest go to the next batch', () => {
    const ds = Array.from({ length: 7 }, (_, n) => {
      const it = item({
        id: `i${n}`,
        priority: n < 2 ? 'critical' : 'high',
        flagged: n === 6,
        createdAt: new Date(2026, 10, 1 + n),
      });
      return { item: it, d: triageVerdict(it, now) as TriageDecision };
    });
    capReleaseNow(ds, 5);
    expect(ds.filter((x) => x.d.verdict === 'release_now')).toHaveLength(5);
    const over = ds.filter((x) => x.d.verdict === 'next_batch').map((x) => x.item.id);
    expect(over).toEqual(['i4', 'i5']);
    expect(ds.find((x) => x.item.id === 'i4')?.d.reason).toContain('limit of 5');
  });
});

describe('similarity and rare cases', () => {
  it('matches reworded titles and ignores unrelated ones', () => {
    expect(
      similarity('Fix: retry login on rare DNS error', 'Retry login when DNS fails (rare)'),
    ).toBeGreaterThanOrEqual(0.7);
    expect(similarity('Export to CSV', 'Dark mode for the settings page')).toBeLessThan(0.7);
    expect(similarity('', 'x')).toBe(0);
  });
  it('finds a rare case by tag or text', () => {
    expect(isRareCase({ title: 'x', description: '', tags: ['corner-case'] })).toBe(true);
    expect(isRareCase({ title: 'Crash once in a while', description: '', tags: [] })).toBe(true);
    expect(isRareCase({ title: 'Export to CSV', description: 'plain', tags: [] })).toBe(false);
  });
});

describe('backlogItemReservation', () => {
  it('reserves by tag and by title; a plain item is not reserved', () => {
    expect(backlogItemReservation({ title: 'x', tags: ['billing'] })?.hardNever).toBe(true);
    expect(backlogItemReservation({ title: 'x', tags: ['production'] })?.key).toBe('production_deploy');
    expect(backlogItemReservation({ title: 'x', tags: ['owner'] })?.why).toContain('owner');
    expect(backlogItemReservation({ title: 'Change the pricing page', tags: [] })?.hardNever).toBe(true);
    expect(backlogItemReservation({ title: 'Export to CSV', tags: ['ui'] })).toBeNull();
  });
});

describe('triageGate', () => {
  const g = (over: Partial<TriageGateInput> = {}): ReturnType<typeof triageGate> =>
    triageGate({
      verdict: 'drop',
      level: 'check_ins',
      classMode: () => 'decide',
      reserved: null,
      reservedDelegated: false,
      ownersOwn: false,
      ownerCorrected: false,
      ownerKept: false,
      ...over,
    });
  it('Hands-on only suggests', () => {
    expect(g({ level: 'hands_on' }).state).toBe('suggested');
    expect(g({ level: 'hands_on', reserved: { why: 'x', hardNever: true } }).state).toBe('suggested');
  });
  it('a setting that keeps it from the CEO names the configured name, Ada by default', () => {
    expect(g({ classMode: () => 'never', ceoName: 'Cora' })).toEqual({
      state: 'suggested',
      why: 'your setting keeps this from Cora',
    });
    expect(g({ classMode: () => 'never' })).toEqual({
      state: 'suggested',
      why: 'your setting keeps this from Ada',
    });
  });
  it('acts at the other levels', () => {
    expect(g().state).toBe('act');
    expect(g({ level: 'hands_off', verdict: 'release_now' }).state).toBe('act');
  });
  it('hard-never goes to the owner even when delegated; a reserved key only until delegated', () => {
    expect(g({ reserved: { why: 'x', hardNever: true }, reservedDelegated: true }).state).toBe('with_owner');
    expect(g({ reserved: { why: 'x', key: 'outbound' } }).state).toBe('with_owner');
    expect(g({ reserved: { why: 'x', key: 'outbound' }, reservedDelegated: true }).state).toBe('act');
  });
  it("the owner's own items: release is acted, park and drop go to the owner", () => {
    expect(g({ ownersOwn: true, verdict: 'release_now' }).state).toBe('act');
    expect(g({ ownersOwn: true, verdict: 'next_batch' }).state).toBe('act');
    expect(g({ ownersOwn: true, verdict: 'drop' }).state).toBe('with_owner');
    expect(g({ ownersOwn: true, verdict: 'park' }).state).toBe('with_owner');
  });
  it('an undo by the owner sends the next verdict to the owner', () => {
    expect(g({ ownerCorrected: true }).state).toBe('with_owner');
  });
  it('kept items are not asked again', () => {
    expect(g({ ownerKept: true, ownersOwn: true }).state).toBe('suggested');
  });
  it('class mode: recommend goes to the owner, never is only suggested', () => {
    expect(g({ classMode: () => 'recommend' }).state).toBe('with_owner');
    expect(g({ classMode: () => 'never' }).state).toBe('suggested');
    expect(
      g({ verdict: 'release_now', classMode: (c) => (c === 'card.create_via_ba' ? 'never' : 'decide') })
        .state,
    ).toBe('suggested');
    expect(
      g({ verdict: 'park', classMode: (c) => (c === 'card.create_via_ba' ? 'never' : 'decide') }).state,
    ).toBe('act');
  });
});

describe('renderTriageLines', () => {
  const e = (over: Record<string, unknown>) => ({
    runKey: 'release:s1',
    releaseLabel: 'PAW v1.4.0',
    itemId: 'i',
    title: 'Item',
    verdict: 'park' as const,
    state: 'acted' as const,
    reason: 'because',
    ...over,
  });
  it('is empty for nothing', () => expect(renderTriageLines([])).toEqual([]));
  it('groups per run and per verdict, owner items and suggestions apart', () => {
    const lines = renderTriageLines([
      e({ title: 'A', verdict: 'release_now', cardRef: 'PAW-61', reason: 'High priority' }),
      e({ title: 'B', verdict: 'drop', reason: 'Duplicate' }),
      e({ title: 'C', state: 'with_owner', why: 'billing is always yours' }),
      e({ title: 'D', state: 'suggested', verdict: 'next_batch' }),
    ]);
    expect(lines[0]).toBe('Backlog after PAW v1.4.0 (4 items):');
    expect(lines.join('\n')).toContain('Released now: "A" → PAW-61 (High priority).');
    expect(lines.join('\n')).toContain('Dropped: "B" (Duplicate).');
    expect(lines.join('\n')).toContain('Left for you: "C" (billing is always yours).');
    expect(lines.join('\n')).toContain('I suggest: "D": next batch (because).');
  });
  it('keeps owner_kept and pending items out of the verdict lines', () => {
    const text = renderTriageLines([
      e({ title: 'K', verdict: 'release_now', state: 'owner_kept' }),
      e({ title: 'P', verdict: 'drop', state: 'pending' }),
      e({ title: 'O', verdict: 'drop', state: 'owner_decided' }),
    ]).join('\n');
    expect(text).toContain('You kept open: "K".');
    expect(text).toContain('Waiting for the hourly limit: "P": dropped');
    expect(text).toContain('Dropped: "O" (because).');
    expect(text).not.toContain('Released now');
    expect(text).not.toContain('Dropped: "P"');
  });
  it('renderOperatorSection prints the triage children and the in_progress wording', () => {
    const md = renderOperatorSection([
      {
        key: 'backlog:release:s1',
        kind: 'release_backlog',
        at: '2026-12-22T10:00:00Z',
        saw: 'PAW released',
        did: 'triaged 2 items',
        outcome: 'in_progress',
        triage: [e({ title: 'A', verdict: 'drop' })],
      },
    ]);
    expect(md).toContain('Doing: triaged 2 items');
    expect(md).toContain('  - Backlog after PAW v1.4.0 (1 item):');
    expect(md).toContain('Dropped: "A"');
  });
});
