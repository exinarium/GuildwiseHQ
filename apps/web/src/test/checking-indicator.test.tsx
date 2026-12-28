import type { HealthComputer, InstallerCheck } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answered,
  askedBy,
  CHECK_ANSWER_TIMEOUT_MS,
  phaseOf,
  requestKey,
} from '../components/health/checkRun.ts';
import { ComputerChecklist } from '../components/setup/ComputerChecklist.tsx';
import { CheckingIndicator } from '../components/ui.tsx';

const R1 = '00000000-0000-4000-8000-000000000101';
const R2 = '00000000-0000-4000-8000-000000000102';
const T = (s: number) => new Date(Date.UTC(2026, 11, 28, 12, 0, s)).toISOString();

const reducedMotion = (reduce: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));

describe('CheckingIndicator', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows a moving mark and the word, as a polite status', () => {
    render(<CheckingIndicator />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Checking…');
    expect(status).toHaveAttribute('aria-live', 'polite');
    const icon = status.querySelector('svg');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(icon).toHaveClass('animate-spin', 'motion-reduce:animate-none');
    expect(icon).toHaveAttribute('data-motion', 'on');
  });

  it('stands still with prefers-reduced-motion and keeps the word', () => {
    reducedMotion(true);
    render(<CheckingIndicator />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Checking…');
    const icon = status.querySelector('svg');
    expect(icon).not.toHaveClass('animate-spin');
    expect(icon).toHaveAttribute('data-motion', 'off');
  });

  it('moves when reduced motion is not asked for', () => {
    reducedMotion(false);
    render(<CheckingIndicator />);
    expect(screen.getByRole('status').querySelector('svg')).toHaveClass('animate-spin');
  });

  it('does not announce inside another live region, and the mark alone is hidden from screen readers', () => {
    const { rerender } = render(<CheckingIndicator announce={false} label="Checking the sign-in…" />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByTestId('checking-indicator')).toHaveTextContent('Checking the sign-in…');
    rerender(<CheckingIndicator mark />);
    const mark = screen.getByTestId('checking-indicator');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark).toHaveTextContent('');
  });
});

const computer = (
  check: HealthComputer['check'],
  preflight: HealthComputer['preflight'],
): HealthComputer => ({
  id: 'c1',
  name: 'Studio',
  platform: 'linux',
  mine: true,
  canManage: true,
  ownerName: 'Mia',
  cloudKind: null,
  connected: true,
  lastSeenAt: T(0),
  runnerVersion: '1.12.0',
  preflight,
  preflightSupport: 'yes',
  check,
  agentsWorking: 0,
  agentCount: 0,
  waiting: null,
});
const report = (checkedAt: string, answersRequestId?: string) => ({
  checkedAt,
  checks: [],
  ...(answersRequestId ? { answersRequestId } : {}),
});

describe('check run: which report answers a request', () => {
  it('with a request id only the report echoing it answers, even when another report is newer', () => {
    const asked = { state: 'checking' as const, requestedAt: T(10), requestId: R1 };
    expect(answered(computer(asked, report(T(20), R1)))).toBe(true);
    // a re-check after a sign-in: newer, but it does not answer this request
    expect(answered(computer(asked, report(T(20))))).toBe(false);
    expect(answered(computer(asked, report(T(20), R2)))).toBe(false);
    expect(answered(computer(asked, null))).toBe(false);
  });

  it('without a request id (an older runner) a report received after the request answers it', () => {
    const asked = { state: 'checking' as const, requestedAt: T(10) };
    expect(answered(computer(asked, report(T(10))))).toBe(true);
    expect(answered(computer(asked, report(T(11))))).toBe(true);
    expect(answered(computer(asked, report(T(9))))).toBe(false);
    expect(answered(computer({ state: 'idle', requestedAt: null }, report(T(9))))).toBe(false);
  });

  it('waits for the computers this request asked and the ones still checking an earlier one', () => {
    const fresh = computer({ state: 'checking', requestedAt: T(10), requestId: R2 }, report(T(0)));
    const byTime = { ...computer({ state: 'checking', requestedAt: T(10) }, null), id: 'c2' };
    const skipped = { ...computer({ state: 'checking', requestedAt: T(5), requestId: R1 }, null), id: 'c3' };
    const untouched = { ...computer({ state: 'idle', requestedAt: T(1), requestId: R1 }, null), id: 'c4' };
    const never = { ...computer({ state: 'idle', requestedAt: null }, null), id: 'c5' };
    const before = new Map<string, string | null>([
      ['c1', R1],
      ['c2', T(1)],
      ['c3', R1],
      ['c4', R1],
      ['c5', null],
    ]);
    expect(askedBy(before, [fresh, byTime, skipped, untouched, never]).map((c) => c.id)).toEqual([
      'c1',
      'c2',
      'c3',
    ]);
    expect(requestKey(fresh)).toBe(R2);
    expect(requestKey(byTime)).toBe(T(10));
  });

  it('is checking until the web time-out, then not answered; the server time-out and an answer end it', () => {
    const c = computer({ state: 'checking', requestedAt: T(10), requestId: R1 }, report(T(0)));
    expect(phaseOf(c, 1000, 1000 + CHECK_ANSWER_TIMEOUT_MS - 1)).toBe('checking');
    expect(phaseOf(c, 1000, 1000 + CHECK_ANSWER_TIMEOUT_MS)).toBe('no_answer');
    expect(phaseOf({ ...c, check: { ...c.check, state: 'timed_out' } }, 1000, 1000)).toBe('no_answer');
    expect(phaseOf({ ...c, preflight: report(T(20), R1) }, 1000, 1000 + CHECK_ANSWER_TIMEOUT_MS)).toBe(
      'idle',
    );
    expect(phaseOf(computer({ state: 'idle', requestedAt: null }, null), undefined, 0)).toBe('idle');
  });
});

describe('ComputerChecklist while a check runs', () => {
  const check = (id: string, state: InstallerCheck['state']): InstallerCheck => ({
    id,
    title: id,
    detail: '',
    state,
    at: T(0),
  });

  it('marks the running row without a second announcement, and says Checking once for the list', () => {
    const { rerender } = render(
      <ComputerChecklist checks={[check('sandbox', 'ok'), check('docker', 'running')]} />,
    );
    expect(screen.getByTestId('computer-checks')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('Checking…');
    expect(screen.getByTestId('check-running-mark')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('check-docker')).toHaveTextContent('Checking…');
    rerender(<ComputerChecklist checks={[check('sandbox', 'ok'), check('docker', 'ok')]} />);
    expect(screen.getByTestId('computer-checks')).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('');
  });
});
