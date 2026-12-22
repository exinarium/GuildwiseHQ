import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from '../api/queries/journeys.ts';
import { InstanceHistory } from '../components/journeys/InstanceHistory.tsx';

type Entry = InstanceView['history'][number];

const entry = (over: Partial<Entry>): Entry => ({
  visit: 1,
  stepId: 'review',
  stepLabel: 'Review on GitHub',
  handoffId: null,
  status: 'cancelled',
  cardId: null,
  cardRef: null,
  playbookThreadId: null,
  enteredAt: '2026-12-22T10:00:00.000Z',
  startedAt: null,
  endedAt: '2026-12-22T10:05:00.000Z',
  ...over,
});

const show = (history: Entry[]) =>
  render(
    <MemoryRouter>
      <InstanceHistory history={history} />
    </MemoryRouter>,
  );

describe('the journey instance history shows why a Review on GitHub step failed', () => {
  it('a failed step shows its reason and a failed badge', () => {
    show([
      entry({
        failed: true,
        outcome: 'failed',
        failureReason: 'posting to GitHub did not finish (GitHub answered 422)',
      }),
    ]);
    expect(screen.getByTestId('journey-step-failure').textContent).toBe(
      'Why it failed: posting to GitHub did not finish (GitHub answered 422)',
    );
    expect(screen.getByText('failed')).toBeTruthy();
    expect(screen.queryByText('cancelled')).toBeNull();
  });

  it('a step that failed before the reason was stored shows "No reason recorded"', () => {
    show([entry({ failed: true, outcome: null, failureReason: null })]);
    expect(screen.getByTestId('journey-step-failure').textContent).toBe('Why it failed: No reason recorded');
  });

  it('the reason is plain text, never HTML', () => {
    show([entry({ visit: 2, failed: true, failureReason: '<b>bold</b>' })]);
    expect(screen.getByTestId('journey-step-failure').textContent).toBe('Why it failed: <b>bold</b>');
    expect(screen.getByTestId('journey-step-failure').querySelector('b')).toBeNull();
  });

  it('a done step, and an entry from an older server without the fields, show no failure', () => {
    show([
      entry({ status: 'done', failed: false, failureReason: null }),
      entry({ visit: 2, status: 'skipped' }),
    ]);
    expect(screen.queryByTestId('journey-step-failure')).toBeNull();
    expect(screen.getByText('done')).toBeTruthy();
  });
});
