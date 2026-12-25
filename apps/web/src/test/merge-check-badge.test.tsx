import type { BoardCard, MergeCheckBrief } from '@aom/shared';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CardTile } from '../components/BoardView.tsx';
import { mergeCheckLabel } from '../components/MergeCheckBadge.tsx';
import { MobileBoard } from '../components/MobileBoard.tsx';
import { durationLabel } from '../lib/time.ts';

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const CARD = '0192f3a0-0000-7000-8000-000000000101';
const CHECK = '0192f3a0-0000-7000-8000-000000000301';
const FIX = '0192f3a0-0000-7000-8000-000000000401';
const T0 = Date.UTC(2026, 11, 20, 10, 0);

const brief = (over: Partial<MergeCheckBrief> = {}): MergeCheckBrief => ({
  checkId: CHECK,
  state: 'queued',
  repoName: 'acme/toy',
  branch: 'development',
  place: 2,
  queueLength: 3,
  batchSize: null,
  retest: null,
  paused: null,
  note: null,
  queuedAt: new Date(T0).toISOString(),
  startedAt: null,
  runningSince: null,
  finishedAt: null,
  durationMs: null,
  failingCount: 0,
  fixCards: [],
  ...over,
});

const tile = (extra: Partial<BoardCard> = {}): BoardCard => ({
  id: CARD,
  ref: 'TOY-1',
  title: 'Big refactor',
  cardType: 'feature',
  stage: 'finalize',
  status: 'waiting',
  waitingFor: 'merge_check',
  assignee: null,
  updatedAt: new Date(T0).toISOString(),
  queuedAt: null,
  riskTier: null,
  blocked: false,
  reworkRound: 0,
  priority: 2,
  ...extra,
});

const renderTile = (card: BoardCard) =>
  render(
    <MemoryRouter>
      <ul>
        <CardTile card={card} projectId={PROJECT} />
      </ul>
    </MemoryRouter>,
  );

afterEach(() => {
  vi.useRealTimers();
});

describe('durationLabel', () => {
  it('reads seconds, minutes and hours', () => {
    expect(durationLabel(45_000)).toBe('45s');
    expect(durationLabel(4 * 60_000 + 10_000)).toBe('4m');
    expect(durationLabel(72 * 60_000)).toBe('1h 12m');
    expect(durationLabel(120 * 60_000)).toBe('2h');
  });
});

describe('mergeCheckLabel', () => {
  it('queued: the place in the queue, split and paused', () => {
    expect(mergeCheckLabel(brief({ place: 1, queueLength: 1 }), T0)).toBe('Merge check · next in queue');
    expect(mergeCheckLabel(brief(), T0)).toBe('Merge check · 2nd in queue of 3');
    expect(mergeCheckLabel(brief({ place: 3, retest: 'split', paused: 'memory limit' }), T0)).toBe(
      'Merge check · 3rd in queue of 3 · split · paused: memory limit',
    );
  });

  it('running: the time so far, the batch and a confirm run', () => {
    const since = new Date(T0).toISOString();
    expect(
      mergeCheckLabel(
        brief({ state: 'running', place: null, runningSince: since, batchSize: 4 }),
        T0 + 4 * 60_000,
      ),
    ).toBe('Merge check running · 4m · batch of 4');
    expect(
      mergeCheckLabel(
        brief({ state: 'running', place: null, runningSince: since, batchSize: 1, retest: 'confirm' }),
        T0 + 30_000,
      ),
    ).toBe('Merge check running · 30s · confirming a failure');
  });

  it('landing, green and red with their duration; "Last merge check" once the card left the queue', () => {
    const done = { place: null, queueLength: null, durationMs: 6 * 60_000 };
    expect(mergeCheckLabel(brief({ ...done, state: 'landing' }), T0)).toBe(
      'Merge check green · landing · 6m',
    );
    expect(mergeCheckLabel(brief({ ...done, state: 'passed' }), T0)).toBe('Merge check green · 6m');
    expect(mergeCheckLabel(brief({ ...done, state: 'failed', failingCount: 3 }), T0)).toBe(
      'Merge check red · 3 failing · 6m',
    );
    expect(mergeCheckLabel(brief({ ...done, state: 'failed', failingCount: 3 }), T0, false)).toBe(
      'Last merge check: red · 3 failing · 6m',
    );
  });
});

describe('merge check row on the board tile', () => {
  it('a queued card shows its place and hides the generic waiting badge', () => {
    renderTile(tile({ mergeCheck: brief() }));
    expect(screen.getByTestId('merge-check').textContent).toContain('Merge check · 2nd in queue of 3');
    expect(screen.queryByTestId('waiting-badge')).toBeNull();
    expect(screen.queryByTestId('merge-check-details')).toBeNull();
  });

  it('a card waiting on something else keeps the waiting badge; a card without a check has no row', () => {
    renderTile(tile({ waitingFor: 'bug' }));
    expect(screen.getByTestId('waiting-badge')).toBeTruthy();
    expect(screen.queryByTestId('merge-check')).toBeNull();
  });

  it('red links to the failing tests and the log on the card page; a fix card is named', () => {
    renderTile(
      tile({
        status: 'queued',
        stage: 'build',
        waitingFor: null,
        mergeCheck: brief({
          state: 'failed',
          place: null,
          queueLength: null,
          durationMs: 6 * 60_000,
          failingCount: 2,
          fixCards: [{ id: FIX, ref: 'TOY-9' }],
        }),
      }),
    );
    expect(screen.getByTestId('merge-check').textContent).toContain('Last merge check: red · 2 failing · 6m');
    expect(screen.getByTestId('merge-check-details').getAttribute('href')).toBe(
      `/cards/${CARD}?check=${CHECK}`,
    );
    const fix = screen.getByTestId('merge-check-fix-card-TOY-9');
    expect(fix.getAttribute('href')).toBe(`/cards/${FIX}`);
    expect(fix.textContent).toBe('also fails on development · fix: TOY-9');
  });

  it("green that lands with a failure that is not the card's fault names the fix card", () => {
    renderTile(
      tile({
        mergeCheck: brief({
          state: 'landing',
          place: null,
          queueLength: null,
          durationMs: 60_000,
          fixCards: [{ id: FIX, ref: 'TOY-9' }],
        }),
      }),
    );
    expect(screen.getByTestId('merge-check').textContent).toContain('Merge check green · landing · 1m');
    expect(screen.getByTestId('merge-check-fix-card-TOY-9')).toBeTruthy();
    expect(screen.queryByTestId('merge-check-details')).toBeNull();
  });

  it('the running clock moves with no new data', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(T0 + 4 * 60_000);
    renderTile(
      tile({
        mergeCheck: brief({
          state: 'running',
          place: null,
          queueLength: null,
          runningSince: new Date(T0).toISOString(),
        }),
      }),
    );
    expect(screen.getByTestId('merge-check').textContent).toContain('Merge check running · 4m');
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId('merge-check').textContent).toContain('Merge check running · 5m');
  });

  it('the phone board shows the compact label instead of the generic waiting badge', () => {
    render(
      <MemoryRouter>
        <MobileBoard
          projectId={PROJECT}
          workflowKey="code"
          columns={[{ name: 'Finalize', cards: [tile({ mergeCheck: brief() })] }]}
          filtering={true}
          flash={new Set()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('merge-check-compact').textContent).toBe('Merge check · 2nd in queue of 3');
    expect(screen.queryByText('In merge check')).toBeNull();
  });
});
