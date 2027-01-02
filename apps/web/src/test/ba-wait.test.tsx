import type { CardDetailResponse, PhaseDetailDto } from '@aom/shared';
import { codeWorkflowV1 } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { formatClockTime } from '../lib/time.ts';
import { CardDetailView } from '../pages/CardDetail.tsx';
import { PhaseTaskList } from '../pages/Phase.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-12-25T10:00:00.000Z';
const SINCE = '2026-12-25T10:20:00.000Z';

const detail = (extra: Partial<CardDetailResponse> = {}) =>
  ({
    card: {
      id: ID(10),
      ref: 'TEST01-4',
      title: 'Draft it',
      cardType: 'feature',
      stage: 'draft',
      status: 'draft',
      projectId: ID(2),
      number: 4,
      workflowKey: 'code',
      workflowVersion: 1,
      column: 'Draft',
      fields: {},
      ownerUserId: ID(1),
      decisionPolicy: 'owner_only',
      riskTierOverridden: false,
      docsNeeded: false,
      completionAction: 'pr',
      repoId: null,
      baseBranch: 'main',
      branchName: null,
      homeWorkstationId: null,
      parentCardId: null,
      origin: 'manual',
      scheduled: false,
      claimedByAgentId: null,
      claimedByAgentName: null,
      claimedAt: null,
      blockedSince: null,
      dependencies: [],
      createdAt: NOW,
      updatedAt: NOW,
      queuedAt: null,
      finalizedAt: null,
      riskTier: null,
      assignee: null,
      blocked: false,
      reworkRound: 0,
      priority: 3,
    },
    handoffs: [],
    transitions: [],
    activity: [],
    threadId: ID(10),
    thread: [],
    currentShift: null,
    permissions: {
      canEdit: false,
      canSpecify: false,
      canMove: false,
      canRelease: false,
      canCancel: false,
      canReopen: false,
      canComment: true,
      canSetRisk: false,
    },
    blockers: [],
    ...extra,
  }) as unknown as CardDetailResponse;

function viewCard(d: CardDetailResponse) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <CardDetailView data={d} workflow={codeWorkflowV1} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const task = (extra: Partial<PhaseDetailDto['tasks'][number]> = {}): PhaseDetailDto['tasks'][number] => ({
  id: ID(20),
  kind: 'phase_report',
  status: 'queued',
  note: null,
  createdAt: NOW,
  ...extra,
});

describe('a BA task that waits for a free shift', () => {
  it('the card page says so, and since when', () => {
    viewCard(detail({ baWait: { reason: 'shift_limit', since: SINCE } }));
    expect(screen.getByTestId('card-ba-wait')).toHaveTextContent(
      `BA task waits for a free shift since ${formatClockTime(SINCE)}`,
    );
    expect(screen.getByTestId('card-ba-wait')).toHaveTextContent("The BA's computer is at its shift limit");
    expect(screen.getByTestId('card-ba-wait').textContent).not.toMatch(/workstation/i);
  });

  it('the card page shows nothing without a wait', () => {
    viewCard(detail());
    expect(screen.queryByTestId('card-ba-wait')).toBeNull();
  });

  it('the phase page task list says so, and since when', () => {
    render(
      <PhaseTaskList tasks={[task({ waitReason: 'shift_limit', waitSince: SINCE }), task({ id: ID(21) })]} />,
    );
    const waits = screen.getAllByTestId('ba-task-wait');
    expect(waits).toHaveLength(1);
    expect(waits[0]).toHaveTextContent(`waits for a free shift since ${formatClockTime(SINCE)}`);
    expect(screen.getByTestId('ba-tasks')).toHaveTextContent('phase report: queued');
  });

  it('the phase page task list shows no wait for a task that does not wait', () => {
    render(<PhaseTaskList tasks={[task({ status: 'running', waitReason: null, waitSince: null })]} />);
    expect(screen.queryByTestId('ba-task-wait')).toBeNull();
  });
});
