import { describe, expect, it } from 'vitest';
import { HANDOFF_WORK_BUDGET_MS, handoffBudget, handoffBudgetLine } from '../src/cards/lean-v6.ts';
import { IntegrationTestsSchema } from '../src/runs/integration.ts';

const unit = (min: number | undefined, handoff = true) => ({
  ...(handoff ? { handoffCmd: ['npx', 'vitest', '{files}'] } : {}),
  ...(min === undefined ? {} : { handoffTimeoutMin: min }),
});

describe('handoffBudget', () => {
  it('three 10-minute suites with the default cap get 20 minutes', () => {
    const b = handoffBudget({ checks: [], units: [unit(10), unit(10), unit(10)] });
    expect(b).toMatchObject({ totalMin: 20, sumMin: 30, capMin: 20, capped: true, fallback: false });
    expect(handoffBudgetLine(b)).toBe('Total handoff budget: 20 min (sum 30 min, capped at 20)');
  });

  it('a sum below the cap is used as is', () => {
    const b = handoffBudget({ checks: [], units: [unit(3), unit(4)] });
    expect(b).toMatchObject({ totalMin: 7, sumMin: 7, capped: false });
  });

  it('a higher cap lets three 10-minute suites have 30 minutes', () => {
    expect(handoffBudget({ checks: [], units: [unit(10), unit(10), unit(10)] }, 40).totalMin).toBe(30);
  });

  it('counts the checks and the default unit limit, not unit suites without a handoff command', () => {
    const b = handoffBudget({
      checks: [{ timeoutMin: 5 }, { timeoutMin: 5 }],
      units: [unit(undefined), unit(9, false)],
    });
    expect(b.sumMin).toBe(15);
    expect(b.totalMin).toBe(15);
  });

  it('falls back to the fixed total when nothing counts', () => {
    const b = handoffBudget({ checks: [], units: [unit(9, false)] });
    expect(b).toMatchObject({ totalMin: HANDOFF_WORK_BUDGET_MS / 60_000, fallback: true });
  });
});

describe('handoffBudgetCapMin', () => {
  it('defaults to 20, accepts 8 to 60 and rejects 7 and 61', () => {
    expect(IntegrationTestsSchema.parse({}).handoffBudgetCapMin).toBe(20);
    expect(IntegrationTestsSchema.parse({ handoffBudgetCapMin: 40 }).handoffBudgetCapMin).toBe(40);
    expect(IntegrationTestsSchema.parse({ handoffBudgetCapMin: 8 }).handoffBudgetCapMin).toBe(8);
    expect(IntegrationTestsSchema.parse({ handoffBudgetCapMin: 60 }).handoffBudgetCapMin).toBe(60);
    expect(IntegrationTestsSchema.safeParse({ handoffBudgetCapMin: 7 }).success).toBe(false);
    expect(IntegrationTestsSchema.safeParse({ handoffBudgetCapMin: 61 }).success).toBe(false);
  });
});
