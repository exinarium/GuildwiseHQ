import type { MergeCheckDetail, MergeCheckLogDto } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MergeCheckPanel, MergeCheckShown } from '../components/MergeCheckPanel.tsx';

const state = vi.hoisted(() => ({
  data: undefined as MergeCheckLogDto | undefined,
  calls: [] as Array<{ cardId: string; checkId: string; suite: string; enabled: boolean }>,
}));
vi.mock('../api/queries/merge-check.ts', () => ({
  useMergeCheckLog: (cardId: string, checkId: string, suite: string, enabled: boolean) => {
    state.calls.push({ cardId, checkId, suite, enabled });
    return { data: enabled ? state.data : undefined, isLoading: false, isError: false };
  },
}));

const CARD = '0192f3a0-0000-7000-8000-000000000101';
const CHECK = '0192f3a0-0000-7000-8000-000000000301';
const OLD = '0192f3a0-0000-7000-8000-000000000302';
const FIX = '0192f3a0-0000-7000-8000-000000000401';
const OTHER = '0192f3a0-0000-7000-8000-000000000102';

const check = (over: Partial<MergeCheckDetail> = {}): MergeCheckDetail => ({
  checkId: CHECK,
  state: 'failed',
  repoName: 'acme/toy',
  branch: 'development',
  place: null,
  queueLength: null,
  batchSize: null,
  retest: null,
  paused: null,
  note: null,
  queuedAt: '2026-12-20T10:00:00.000Z',
  startedAt: '2026-12-20T10:01:00.000Z',
  runningSince: null,
  finishedAt: '2026-12-20T10:07:00.000Z',
  durationMs: 6 * 60_000,
  failingCount: 1,
  fixCards: [{ id: FIX, ref: 'TOY-9' }],
  commit: 'e'.repeat(40),
  baseCommit: 'b'.repeat(40),
  mergeCommit: null,
  redWith: [{ id: OTHER, ref: 'TOY-2' }],
  suites: [
    {
      name: 'server',
      outcome: 'failed',
      reason: null,
      passed: 10,
      failed: 2,
      skipped: 0,
      durationMs: 1000,
      failing: [
        { label: 'a.test.ts > adds', message: 'expected 2, got 3', base: null, known: null, flaky: false },
        {
          label: 'b.test.ts > base',
          message: null,
          base: { fixCard: { id: FIX, ref: 'TOY-9' } },
          known: null,
          flaky: false,
        },
      ],
      hasLog: true,
    },
    {
      name: 'web',
      outcome: 'passed',
      reason: null,
      passed: 4,
      failed: 0,
      skipped: 0,
      durationMs: 500,
      failing: [],
      hasLog: false,
    },
  ],
  baseFailures: [{ suite: 'server', label: 'b.test.ts > base', fixCard: { id: FIX, ref: 'TOY-9' } }],
  ...over,
});

beforeEach(() => {
  state.data = undefined;
  state.calls = [];
});

const inRouter = (node: React.ReactNode) => render(<MemoryRouter>{node}</MemoryRouter>);

describe('merge check panel on the card page', () => {
  it('lists the failing tests per suite, the cards it was red with and the fix card', () => {
    inRouter(<MergeCheckPanel cardId={CARD} checks={[check()]} />);
    expect(screen.getByTestId('merge-check-panel').textContent).toContain('Merge check red · 1 failing · 6m');
    expect(screen.getAllByTestId('merge-check-failing-test').map((li) => li.textContent)).toEqual([
      'a.test.ts > addsexpected 2, got 3',
      'b.test.ts > base · also fails without this card',
    ]);
    expect(screen.getByTestId('merge-check-red-with').textContent).toBe('Red together with TOY-2');
    expect(screen.getByTestId('merge-check-fix-TOY-9').getAttribute('href')).toBe(`/cards/${FIX}`);
    expect(screen.queryByTestId('merge-check-show-log-web')).toBeNull();
  });

  it('fetches the stored output of a suite only when asked', async () => {
    state.data = { checkId: CHECK, suite: 'server', text: 'FAIL a.test.ts > adds', truncated: true };
    inRouter(<MergeCheckPanel cardId={CARD} checks={[check()]} />);
    expect(state.calls.every((c) => !c.enabled)).toBe(true);
    await userEvent.click(screen.getByTestId('merge-check-show-log-server'));
    expect(state.calls.at(-1)).toEqual({ cardId: CARD, checkId: CHECK, suite: 'server', enabled: true });
    expect(screen.getByTestId('merge-check-log-server').textContent).toBe('FAIL a.test.ts > adds');
  });

  it('older checks are one line each; no checks, no panel', () => {
    inRouter(
      <MergeCheckPanel
        cardId={CARD}
        checks={[
          check({ state: 'queued', place: 1, queueLength: 1, durationMs: null }),
          check({ checkId: OLD }),
        ]}
      />,
    );
    expect(screen.getByTestId('merge-check-panel').textContent).toContain('Earlier merge checks (1)');
    expect(screen.getByText('Last merge check: red · 1 failing · 6m')).toBeTruthy();
    const { container } = inRouter(<MergeCheckPanel cardId={CARD} checks={[]} />);
    expect(container.textContent).toBe('');
  });

  it('?check= shows that check at the top of the card page', () => {
    inRouter(
      <MergeCheckShown
        cardId={CARD}
        checkId={OLD}
        checks={[check(), check({ checkId: OLD, failingCount: 4 })]}
      />,
    );
    expect(screen.getByTestId('merge-check-shown').textContent).toContain('Merge check red · 4 failing · 6m');
    expect(screen.getByTestId(`merge-check-${OLD}`)).toBeTruthy();
  });
});
