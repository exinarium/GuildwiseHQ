import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ShownChange } from '../pages/CardDetail.tsx';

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
        change="abc123"
        handoffs={[h('first', { sha: 'abc123' }), h('second', {})]}
        transitions={t}
      />,
    );
    expect(screen.getByTestId('shown-change')).toHaveTextContent('first');
    expect(screen.getByTestId('shown-change')).toHaveTextContent('build → review'.replace('build', 'build'));
  });
  it('falls back to the latest handoff for latest', () => {
    render(<ShownChange change="latest" handoffs={[h('first', {}), h('second', {})]} transitions={t} />);
    expect(screen.getByTestId('shown-change')).toHaveTextContent('second');
  });
});
