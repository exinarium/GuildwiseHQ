import { describe, expect, it } from 'vitest';
import {
  aggregateBenchmark,
  BENCHMARK_CARDS_SQL,
  type BenchmarkCardRow,
  benchmarkEffort,
  benchmarkSize,
} from '../src/costs/benchmark.ts';

const ctx = { orgId: 'o', currency: 'USD', usdRate: 1, timezone: 'UTC' };
const T0 = Date.parse('2026-11-01T00:00:00Z');

function card(over: Partial<BenchmarkCardRow> & { hours?: number } = {}): BenchmarkCardRow {
  const { hours = 10, ...rest } = over;
  return {
    status: 'done',
    risk_tier: 'small',
    design_needed: false,
    models: ['claude-sonnet-4-5'],
    builder_shifts: 1,
    efforts: ['medium'],
    effort_missing: false,
    first_build_at: new Date(T0),
    finished_at: new Date(T0 + hours * 3_600_000),
    cost_usd_micros: '1000000',
    rework: 0,
    first_review: 'approve',
    test_runs: 0,
    test_failures: 0,
    ...rest,
  };
}
const many = (n: number, f: (i: number) => Partial<BenchmarkCardRow> & { hours?: number } = () => ({})) =>
  Array.from({ length: n }, (_, i) => card(f(i)));
const cell = (r: ReturnType<typeof aggregateBenchmark>, model: string, size: string) =>
  r.cells.find((c) => c.model === model && c.size === size);

describe('aggregateBenchmark', () => {
  it('hides a cell with 4 cards and shows one with 5, always with n', () => {
    const four = aggregateBenchmark(many(4), ctx);
    const c4 = four.cells[0];
    expect(c4?.tooFew).toBe(true);
    expect(c4?.medianHoursToDone).toEqual({ value: null, n: 4, state: 'too_few' });
    expect(c4?.reworkRounds).toEqual({ value: null, n: 4, state: 'too_few' });
    expect(c4?.costPerAcceptedMicros.value).toBeNull();
    const five = aggregateBenchmark(many(5), ctx);
    const c5 = five.cells[0];
    expect(c5?.tooFew).toBe(false);
    expect(c5?.medianHoursToDone).toEqual({ value: 10, n: 5, state: 'ok' });
    expect(c5?.costPerAcceptedMicros).toEqual({ value: 1_000_000, n: 5, state: 'ok' });
  });

  it('takes a true median for odd and even counts', () => {
    const odd = aggregateBenchmark(
      many(5, (i) => ({ hours: [1, 2, 3, 4, 100][i] })),
      ctx,
    );
    expect(odd.cells[0]?.medianHoursToDone.value).toBe(3);
    const even = aggregateBenchmark(
      many(6, (i) => ({ hours: [1, 2, 3, 4, 5, 100][i] })),
      ctx,
    );
    expect(even.cells[0]?.medianHoursToDone.value).toBe(3.5);
  });

  it('counts a cancelled card cost in the numerator but not the denominator, and not in the time median', () => {
    const cs = [...many(5), card({ status: 'cancelled', cost_usd_micros: '5000000', hours: 9999 })];
    const c = aggregateBenchmark(cs, ctx).cells[0];
    expect(c?.cards).toBe(6);
    expect(c?.accepted).toBe(5);
    expect(c?.cancelled).toBe(1);
    expect(c?.costPerAcceptedMicros).toEqual({ value: 2_000_000, n: 5, state: 'ok' });
    expect(c?.medianHoursToDone.value).toBe(10);
  });

  it('converts the cost to the org currency', () => {
    const c = aggregateBenchmark(many(5), { ...ctx, currency: 'ZAR', usdRate: 18 }).cells[0];
    expect(c?.costPerAcceptedMicros.value).toBe(18_000_000);
  });

  it('means rework, first-pass approval from the first review only, and test failures over tested cards', () => {
    const cs = many(5, (i) => ({
      rework: i, // 0..4 -> mean 2
      first_review: i < 2 ? 'changes' : i === 4 ? null : 'approve', // 2 of 4 reviewed cards approved
      test_runs: i < 2 ? 0 : 2,
      test_failures: i < 2 ? 0 : i, // tested: 2,3,4 -> mean 3
    }));
    const c = aggregateBenchmark(cs, ctx).cells[0];
    expect(c?.reworkRounds).toEqual({ value: 2, n: 5, state: 'ok' });
    expect(c?.firstPassApproval).toEqual({ value: null, n: 4, state: 'too_few' });
    expect(c?.testFailures).toEqual({ value: null, n: 3, state: 'too_few' });
    const big = aggregateBenchmark(
      many(10, (i) => ({ first_review: i < 4 ? 'changes' : 'approve', test_runs: 1, test_failures: 1 })),
      ctx,
    ).cells[0];
    expect(big?.firstPassApproval).toEqual({ value: 0.6, n: 10, state: 'ok' });
    expect(big?.testFailures).toEqual({ value: 1, n: 10, state: 'ok' });
  });

  it('says not recorded when no card has a test run', () => {
    const c = aggregateBenchmark(many(6), ctx).cells[0];
    expect(c?.testFailures).toEqual({ value: null, n: 0, state: 'not_recorded' });
  });

  it('puts a mixed-model card in mixed only and an untiered card in unsized only; the total is the input', () => {
    const cs = [
      ...many(2, () => ({ models: ['claude-opus-4-5'], risk_tier: 'large' })),
      card({ models: ['claude-opus-4-5', 'claude-sonnet-4-5'] }),
      card({ risk_tier: null }),
      card({ risk_tier: null, status: 'cancelled' }),
      card({ design_needed: true }),
    ];
    const r = aggregateBenchmark(cs, ctx);
    expect(r.includedCards).toBe(6);
    expect(r.cells.reduce((a, c) => a + c.cards, 0)).toBe(6);
    expect(cell(r, 'mixed', 'small')?.cards).toBe(1);
    expect(cell(r, 'Opus', 'large')?.cards).toBe(2);
    expect(cell(r, 'Opus', 'small')).toBeUndefined();
    expect(cell(r, 'Sonnet', 'unsized')?.cards).toBe(2);
    expect(cell(r, 'Sonnet', 'medium')?.cards).toBe(1);
    expect(r.models.at(-1)).toBe('mixed');
    expect(r.sizes).toEqual(['small', 'medium', 'large', 'unsized']);
  });

  it('lists unsized only when a card has it', () => {
    expect(aggregateBenchmark(many(1), ctx).sizes).toEqual(['small', 'medium', 'large']);
  });

  it('sizes by risk tier, design and a missing tier', () => {
    expect(benchmarkSize({ risk_tier: 'large', design_needed: false })).toBe('large');
    expect(benchmarkSize({ risk_tier: 'small', design_needed: true })).toBe('medium');
    expect(benchmarkSize({ risk_tier: 'small', design_needed: false })).toBe('small');
    expect(benchmarkSize({ risk_tier: null, design_needed: true })).toBe('unsized');
  });

  it('keeps the query read only', () => {
    expect(BENCHMARK_CARDS_SQL).not.toMatch(/\b(insert|update|delete)\b/i);
  });
});

describe('effort split', () => {
  it('names the effort of a card: not recorded wins, one level, or mixed', () => {
    expect(benchmarkEffort({ efforts: [], effort_missing: true })).toBe('effort not recorded');
    expect(benchmarkEffort({ efforts: [], effort_missing: false })).toBe('effort not recorded');
    expect(benchmarkEffort({ efforts: ['high'], effort_missing: true })).toBe('effort not recorded');
    expect(benchmarkEffort({ efforts: ['high'], effort_missing: false })).toBe('high');
    expect(benchmarkEffort({ efforts: ['high', 'low'], effort_missing: false })).toBe('mixed');
  });

  it('splits model x size into effort cells whose cards and shifts add up to the unsplit cell', () => {
    const cards = [
      ...many(6, () => ({ efforts: ['medium'], builder_shifts: 2 })),
      ...many(5, () => ({ efforts: ['xhigh'], builder_shifts: 1 })),
      ...many(3, () => ({ efforts: [], effort_missing: true, builder_shifts: 1 })),
      ...many(2, () => ({ efforts: ['high'], effort_missing: true, builder_shifts: 3 })),
      ...many(1, () => ({ efforts: ['low', 'high'], builder_shifts: 2 })),
      ...many(4, () => ({ efforts: ['high'], risk_tier: 'large', builder_shifts: 1 })),
    ];
    const r = aggregateBenchmark(cards, ctx);
    expect(r.efforts).toEqual(['medium', 'high', 'xhigh', 'mixed', 'effort not recorded']);
    const small = r.effortCells.filter((c) => c.size === 'small');
    expect(small.map((c) => [c.effort, c.cards, c.shifts])).toEqual([
      ['medium', 6, 12],
      ['xhigh', 5, 5],
      ['mixed', 1, 2],
      ['effort not recorded', 5, 9],
    ]);
    expect(small.find((c) => c.effort === 'effort not recorded')?.tooFew).toBe(false);
    expect(small.find((c) => c.effort === 'mixed')?.tooFew).toBe(true);
    for (const total of r.cells) {
      const parts = r.effortCells.filter((c) => c.model === total.model && c.size === total.size);
      expect(parts.reduce((a, c) => a + c.cards, 0)).toBe(total.cards);
      expect(parts.reduce((a, c) => a + c.shifts, 0)).toBe(total.shifts);
      expect(parts.reduce((a, c) => a + c.accepted, 0)).toBe(total.accepted);
    }
    expect(r.cells.reduce((a, c) => a + c.cards, 0)).toBe(cards.length);
  });

  it('puts every card of a legacy-only range under effort not recorded', () => {
    const r = aggregateBenchmark(
      many(5, () => ({ efforts: [], effort_missing: true })),
      ctx,
    );
    expect(r.effortCells).toHaveLength(1);
    expect(r.effortCells[0]?.effort).toBe('effort not recorded');
    expect(r.effortCells[0]?.cards).toBe(5);
  });
});
