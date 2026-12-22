import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ShownChange } from '../pages/CardDetail.tsx';

vi.mock('../api/queries/approval.ts', () => ({
  useCardDiff: () => ({
    isLoading: false,
    data: { body: 'diff --git a/x.ts b/x.ts\n+added line', truncated: false, files: 1 },
  }),
}));

const h = (note: string, data: Record<string, unknown>) =>
  ({
    id: note,
    cardId: 'c',
    shiftId: null,
    agentId: null,
    agentName: null,
    stage: 'build',
    outcome: 'handoff',
    note,
    data,
    createdAt: '2026-12-22T00:00:00.000Z',
  }) as never;
const t = [
  {
    id: 1,
    fromStage: 'build',
    toStage: 'review',
    fromStatus: null,
    toStatus: 'queued',
    agentId: null,
    userId: null,
    reason: 'done',
    at: '2026-12-22T00:00:00.000Z',
  },
] as never;

describe('ShownChange', () => {
  it('shows the handoff that carries the sha', () => {
    render(
      <ShownChange
        cardId="c"
        change="abc123"
        handoffs={[h('first', { sha: 'abc123' }), h('second', {})]}
        transitions={t}
      />,
    );
    expect(screen.getByTestId('shown-change')).toHaveTextContent('first');
    expect(screen.getByTestId('shown-change')).toHaveTextContent('build → review'.replace('build', 'build'));
  });
  it('falls back to the latest handoff for latest', () => {
    render(
      <ShownChange cardId="c" change="latest" handoffs={[h('first', {}), h('second', {})]} transitions={t} />,
    );
    expect(screen.getByTestId('shown-change')).toHaveTextContent('second');
    expect(screen.getByTestId('shown-change-diff')).toBeInTheDocument();
  });
});
