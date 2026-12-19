import type { BenchmarkCell, BenchmarkMetric, BuilderBenchmarkReport } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuilderBenchmark } from '../pages/BuilderBenchmark.tsx';

afterEach(() => vi.unstubAllGlobals());

const ok = (value: number, n: number): BenchmarkMetric => ({ value, n, state: 'ok' });
const few = (n: number): BenchmarkMetric => ({ value: null, n, state: 'too_few' });
const cell = (over: Partial<BenchmarkCell>): BenchmarkCell => ({
  model: 'Opus',
  size: 'large',
  cards: 13,
  shifts: 15,
  accepted: 12,
  cancelled: 1,
  tooFew: false,
  medianHoursToDone: ok(30.5, 12),
  costPerAcceptedMicros: ok(5_000_000, 12),
  reworkRounds: ok(1.5, 13),
  firstPassApproval: ok(0.62, 13),
  testFailures: { value: null, n: 0, state: 'not_recorded' },
  ...over,
});
const report: BuilderBenchmarkReport = {
  currency: 'USD',
  timezone: 'UTC',
  from: '2026-09-20',
  to: '2026-12-18',
  projectId: null,
  riskTier: null,
  minSample: 5,
  includedCards: 17,
  models: ['Opus', 'Sonnet'],
  sizes: ['small', 'large'],
  cells: [
    cell({}),
    cell({
      model: 'Sonnet',
      size: 'small',
      cards: 4,
      shifts: 4,
      accepted: 4,
      cancelled: 0,
      tooFew: true,
      medianHoursToDone: few(4),
      costPerAcceptedMicros: few(4),
      reworkRounds: few(4),
      firstPassApproval: few(4),
    }),
  ],
  efforts: ['high', 'effort not recorded'],
  effortCells: [
    { ...cell({ cards: 8, shifts: 9, accepted: 8, cancelled: 0 }), effort: 'high' },
    { ...cell({ cards: 5, shifts: 6, accepted: 4, cancelled: 1 }), effort: 'effort not recorded' },
    {
      ...cell({
        model: 'Sonnet',
        size: 'small',
        cards: 4,
        shifts: 4,
        tooFew: true,
        medianHoursToDone: few(4),
      }),
      effort: 'effort not recorded',
    },
  ],
};

function mount() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.includes('/projects')
        ? new Response(JSON.stringify({ projects: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response(JSON.stringify(report), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
    ),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <BuilderBenchmark />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('builder benchmark page', () => {
  it('shows n beside each value, marks a small cell and says not recorded', async () => {
    mount();
    await screen.findByTestId('benchmark-table');
    const big = within(screen.getByTestId('benchmark-cell-Opus-large'));
    expect(big.getByText('62% (n=13)')).toBeTruthy();
    expect(big.getByText('30.5 h (n=12)')).toBeTruthy();
    expect(big.getByText('not recorded')).toBeTruthy();
    const small = screen.getByTestId('benchmark-cell-Sonnet-small');
    expect(small.textContent).toContain('too few to compare (n=4)');
    expect(small.textContent).not.toContain('%');
    expect(small.querySelector('[data-too-few="true"]')).toBeTruthy();
    expect(screen.getByTestId('benchmark-cell-Opus-small').textContent).toBe('-');
    expect(screen.getByTestId('benchmark-included').textContent).toContain('Included cards: 17');
  });

  it('splits each model by effort, shows shift counts and the literal effort not recorded', async () => {
    mount();
    await screen.findByTestId('benchmark-table');
    const high = screen.getByTestId('benchmark-cell-Opus-high-large');
    expect(high.textContent).toContain('8 cards');
    expect(high.textContent).toContain('9 builder shifts');
    const legacy = screen.getByTestId('benchmark-cell-Opus-effort-not-recorded-large');
    expect(legacy.textContent).toContain('5 cards');
    expect(legacy.textContent).toContain('6 builder shifts');
    expect(screen.getAllByText('effort not recorded', { selector: 'th' })).toHaveLength(2);
    expect(screen.getByTestId('benchmark-cell-Opus-large').textContent).toContain('15 builder shifts');
    // Sonnet has no 'high' row: only the efforts present for the model are listed.
    expect(screen.queryByTestId('benchmark-cell-Sonnet-high-small')).toBeNull();
  });

  it('links the export with the filters', async () => {
    mount();
    const a = (await screen.findByTestId('benchmark-export')) as HTMLAnchorElement;
    expect(a.getAttribute('href')).toContain('/api/costs/benchmark/export.csv');
  });
});
