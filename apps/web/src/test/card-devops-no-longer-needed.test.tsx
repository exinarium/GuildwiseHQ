import type { DevOpsRequestDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CardDevOpsRequests } from '../components/devops/CardDevOpsRequests.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-10-12T10:00:00.000Z';

const request = (over: Partial<DevOpsRequestDto>): DevOpsRequestDto => ({
  id: ID(50),
  workstationId: ID(11),
  workstationName: 'Desk',
  devopsAgentId: ID(60),
  devopsAgentName: 'Atlas',
  threadId: ID(70),
  requestedBy: { kind: 'user', id: ID(80) },
  cardId: ID(90),
  cardRef: 'GWP-1',
  summary: 'postgres container',
  status: 'cancelled',
  approval: null,
  resultSummary: null,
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

describe('a request closed as no longer needed', () => {
  it('shows what was checked and still offers Retry', async () => {
    show(
      request({
        resultSummary: 'Closed: no longer needed. Checked: postgres-test already runs with shm 1g',
        cancelled: {
          byName: 'Atlas',
          at,
          source: 'devops',
          reason: 'no_longer_needed',
        } as DevOpsRequestDto['cancelled'],
      }),
    );
    expect(await screen.findByText(/No longer needed \(checked by Atlas/)).toBeTruthy();
    expect(screen.getByTestId('devops-checked-note').textContent).toContain('shm 1g');
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
  });

  it('keeps the plain cancelled line for a cancel by a person', async () => {
    show(request({ cancelled: { byName: 'Pat', at, source: 'desk' } as DevOpsRequestDto['cancelled'] }));
    expect(await screen.findByText(/Cancelled by Pat/)).toBeTruthy();
  });
});
