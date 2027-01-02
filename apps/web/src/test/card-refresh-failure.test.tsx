import type { CardDetailResponse } from '@aom/shared';
import { codeWorkflowV1 } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { CardDetail } from '../pages/CardDetail.tsx';
import { Fail, stubApi } from './ceo-fixtures.tsx';

// A failed refresh of the card page keeps the last good card and the typed comment on screen, with the error above.

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-10-13T10:00:00.000Z';

const clients: QueryClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.cancelQueries();
  vi.unstubAllGlobals();
});

const detail = () =>
  ({
    card: {
      id: ID(10),
      ref: 'TEST01-4',
      title: 'Ship it',
      cardType: 'feature',
      stage: 'build',
      status: 'queued',
      projectId: ID(2),
      number: 4,
      workflowKey: 'code',
      workflowVersion: 1,
      column: 'Build',
      fields: {},
      ownerUserId: ID(1),
      decisionPolicy: 'owner_only',
      riskTierOverridden: false,
      docsNeeded: false,
      completionAction: 'pr',
      repoId: null,
      baseBranch: 'main',
      branchName: 'aom/test01-4-ship-it',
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
  }) as unknown as CardDetailResponse;

function show(state: { card: CardDetailResponse | Fail }) {
  const calls = stubApi('owner', [
    ['GET /api/cards/TEST01-4', () => state.card],
    ['GET /api/workflows', () => ({ workflows: [{ definition: codeWorkflowV1 }] })],
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(qc);
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/cards/TEST01-4']}>
          <Routes>
            <Route path="/cards/:ref" element={<CardDetail />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  const refresh = () => act(() => qc.refetchQueries({ queryKey: ['card', 'TEST01-4'] }));
  return { calls, refresh };
}

describe('card page: a failed refresh keeps the card and the typed comment', () => {
  it('a 500 refresh leaves the card and the comment with the error above; after a good refresh the comment is posted', async () => {
    const user = userEvent.setup();
    const state: { card: CardDetailResponse | Fail } = { card: detail() };
    const { calls, refresh } = show(state);
    const box = await screen.findByLabelText('Comment');
    await user.type(box, 'Looks good to me');

    state.card = new Fail(500, 'boom', 'internal');
    await refresh();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('boom');
    expect(screen.getByRole('heading', { name: /Ship it/ })).toBeInTheDocument();
    // the same element: not remounted, the typed text kept
    expect(screen.getByLabelText('Comment')).toBe(box);
    expect(box).toHaveValue('Looks good to me');
    expect(alert.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    state.card = detail();
    await refresh();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByLabelText('Comment')).toBe(box);
    expect(box).toHaveValue('Looks good to me');

    await user.click(screen.getByRole('button', { name: 'Post comment' }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === 'POST' && c.url === `/api/cards/${ID(10)}/comments`)?.body,
      ).toEqual({
        body: 'Looks good to me',
      }),
    );
  });

  it('a failed first load shows the error screen and no thread, as before', async () => {
    show({ card: new Fail(500, 'boom', 'internal') });
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.queryByLabelText('Comment')).toBeNull();
    expect(screen.queryByTestId('thread')).toBeNull();
  });

  it('a 401 refresh shows the error screen as before', async () => {
    const state: { card: CardDetailResponse | Fail } = { card: detail() };
    const { refresh } = show(state);
    await screen.findByLabelText('Comment');
    state.card = new Fail(401, 'Not signed in', 'unauthenticated');
    await refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent('Not signed in');
    expect(screen.queryByLabelText('Comment')).toBeNull();
  });
});
