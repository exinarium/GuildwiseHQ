import type { DevOpsRequestDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CardDevOpsRequests } from '../components/devops/CardDevOpsRequests.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-12-24T03:00:00.000Z';

const request = (over: Partial<DevOpsRequestDto>): DevOpsRequestDto => ({
  id: ID(50),
  workstationId: ID(11),
  workstationName: 'Desk',
  devopsAgentId: ID(60),
  devopsAgentName: 'Atlas',
  threadId: ID(70),
  requestedBy: { kind: 'agent', id: ID(80), name: 'Ada' },
  cardId: ID(90),
  cardRef: 'GWP-1',
  summary: 'The card branch lost its last commit',
  status: 'done',
  approval: null,
  resultSummary: 'Branch restored',
  createdAt: at,
  updatedAt: at,
  actions: { cancel: false, retry: true, retryBlocked: null },
  ...over,
});

const show = (r: DevOpsRequestDto) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ requests: [r] }), { status: 200 })),
  );
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CardDevOpsRequests cardId={ID(90)} />
    </QueryClientProvider>,
  );
};

afterEach(() => vi.unstubAllGlobals());

describe("Ada's close and repairs on the card's DevOps requests", () => {
  it('shows "Closed by Ada" with the outcome and note, and the owner keeps Retry', async () => {
    show(
      request({
        closedByAda: { at, outcome: 'fixed', note: 'Branch restored, card moves on', byName: 'Ada' },
      }),
    );
    const line = await screen.findByTestId(`devops-closed-${ID(50)}`);
    expect(line.textContent).toBe('Closed by Ada: fixed. Branch restored, card moves on');
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
  });

  it('shows each repair Ada ran with the ground and its result', async () => {
    show(
      request({
        status: 'running',
        actions: { cancel: true, retry: false, retryBlocked: null },
        repairs: [
          {
            ref: ID(5),
            at,
            action: 'branch-restore',
            ground: 'stuck',
            why: 'no progress for 42 minutes',
            decision: 'done',
            report: 'GWP-1: restored',
          },
        ],
      }),
    );
    const line = await screen.findByTestId(`devops-repair-${ID(5)}`);
    expect(line.textContent).toBe(
      'Ada ran branch-restore (DevOps was stuck: no progress for 42 minutes): done. GWP-1: restored',
    );
    expect(screen.queryByTestId(`devops-closed-${ID(50)}`)).toBeNull();
  });
});

describe('the repairs on a request nobody closed name the CEO by its configured name', () => {
  it('says the CEO ran the repair', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url) === '/api/auth/me'
          ? new Response(
              JSON.stringify({ user: { id: ID(1) }, activeOrg: { id: ID(2), ceoName: 'Morgana' } }),
              {
                status: 200,
              },
            )
          : new Response(
              JSON.stringify({
                requests: [
                  request({
                    status: 'running',
                    actions: { cancel: true, retry: false, retryBlocked: null },
                    repairs: [
                      {
                        ref: ID(5),
                        at,
                        action: 'branch-restore',
                        ground: 'stuck',
                        why: 'no progress for 42 minutes',
                        decision: 'done',
                        report: 'GWP-1: restored',
                      },
                    ],
                  }),
                ],
              }),
              { status: 200 },
            ),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CardDevOpsRequests cardId={ID(90)} />
      </QueryClientProvider>,
    );
    const line = await screen.findByTestId(`devops-repair-${ID(5)}`);
    await waitFor(() =>
      expect(line.textContent).toBe(
        'Morgana ran branch-restore (DevOps was stuck: no progress for 42 minutes): done. GWP-1: restored',
      ),
    );
  });
});
