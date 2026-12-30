import { businessWorkflow, type CardDetailResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { CardDetailView } from '../pages/CardDetail.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-10-01T10:00:00.000Z';
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => json({})),
  ),
);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(extra: Record<string, unknown>) {
  const wf = businessWorkflow('enquiry');
  const data = {
    card: {
      id: ID(10),
      ref: 'OFFICE-4',
      title: 'Leave request #1',
      cardType: 'enquiry',
      stage: 'request',
      status: 'draft',
      assignee: null,
      updatedAt: NOW,
      queuedAt: null,
      riskTier: null,
      blocked: false,
      reworkRound: 0,
      priority: 3,
      projectId: ID(70),
      number: 4,
      workflowKey: wf.key,
      workflowVersion: 1,
      column: 'Request',
      fields: {},
      ownerUserId: ID(1),
      decisionPolicy: 'owner_only',
      riskTierOverridden: false,
      docsNeeded: false,
      completionAction: null,
      repoId: null,
      baseBranch: null,
      branchName: null,
      homeWorkstationId: null,
      parentCardId: null,
      origin: 'form',
      scheduled: false,
      claimedByAgentId: null,
      claimedByAgentName: null,
      claimedAt: null,
      blockedSince: null,
      dependencies: [],
      createdAt: NOW,
      finalizedAt: null,
    },
    handoffs: [],
    transitions: [],
    activity: [],
    threadId: ID(11),
    thread: [],
    currentShift: null,
    permissions: {
      canEdit: false,
      canSpecify: false,
      canMove: true,
      canRelease: false,
      canCancel: true,
      canComment: true,
    },
    blockers: [],
    ...extra,
  } as unknown as CardDetailResponse;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <CardDetailView data={data} workflow={wf} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('the card made by a form', () => {
  it('links to the submission by query and says agents cannot read the answers', async () => {
    open({ formSubmission: { formId: ID(1), formTitle: 'Leave request', submissionId: ID(2) } });
    const link = await screen.findByTestId('card-form-submission-link');
    expect(link.textContent).toBe('See where the answers are');
    expect(link.getAttribute('href')).toBe(`/forms/${ID(1)}?tab=share&submission=${ID(2)}`);
    expect(screen.getByTestId('card-form-note').textContent).toContain('Write on the card');
    expect(screen.queryByText('Open the answers')).toBeNull();
  });

  it('shows neither link nor note on a card without a form submission', async () => {
    open({});
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByTestId('card-form-submission-link')).toBeNull();
    expect(screen.queryByTestId('card-form-note')).toBeNull();
  });
});
