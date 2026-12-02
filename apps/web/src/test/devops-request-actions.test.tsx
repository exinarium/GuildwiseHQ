import type { DevOpsRequestDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DevOpsRequestActions } from '../components/devops/DevOpsRequestActions.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-10-12T10:00:00.000Z';
const calls: Array<{ method: string; url: string; body: any }> = [];

const request = (over: Partial<DevOpsRequestDto> = {}): DevOpsRequestDto => ({
  id: ID(50),
  workstationId: ID(11),
  workstationName: 'Desk',
  devopsAgentId: ID(60),
  devopsAgentName: 'Atlas',
  threadId: ID(70),
  requestedBy: { kind: 'user', id: ID(80) },
  cardId: null,
  cardRef: null,
  summary: 'postgres container',
  status: 'queued',
  approval: null,
  resultSummary: null,
  createdAt: at,
  updatedAt: at,
  actions: { cancel: true, retry: false, retryBlocked: null },
  ...over,
});

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method ?? 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const done = request({
        status: 'cancelled',
        actions: { cancel: false, retry: true, retryBlocked: null },
      });
      if (url.endsWith('/cancel'))
        return new Response(
          JSON.stringify({ request: done, changed: true, message: 'Cancelled. The workstation drops it.' }),
          {
            status: 200,
          },
        );
      return new Response('{}', { status: 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const show = (r: DevOpsRequestDto, source: 'card' | 'desk' | 'list' | 'approvals' = 'desk') =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DevOpsRequestActions request={r} source={source} />
    </QueryClientProvider>,
  );

describe('DevOpsRequestActions', () => {
  it('offers Cancel for an open request and not Retry', () => {
    show(request());
    expect(screen.getByTestId(`devops-cancel-${ID(50)}`)).toBeTruthy();
    expect(screen.queryByTestId(`devops-retry-${ID(50)}`)).toBeNull();
  });

  it('offers Retry for a failed or cancelled request and not Cancel', () => {
    show(request({ status: 'failed', actions: { cancel: false, retry: true, retryBlocked: null } }));
    expect(screen.getByTestId(`devops-retry-${ID(50)}`)).toBeTruthy();
    expect(screen.queryByTestId(`devops-cancel-${ID(50)}`)).toBeNull();
  });

  it('renders nothing when the viewer may not act or the request is finished', () => {
    const { container } = show(
      request({ status: 'done', actions: { cancel: false, retry: false, retryBlocked: null } }),
    );
    expect(container.innerHTML).toBe('');
  });

  it('says why a retry is not possible', () => {
    show(
      request({
        status: 'failed',
        actions: { cancel: false, retry: false, retryBlocked: 'Use "Try again" on the run environment.' },
      }),
    );
    expect(screen.getByTestId(`devops-retry-blocked-${ID(50)}`).textContent).toContain('Try again');
    expect(screen.queryByTestId(`devops-retry-${ID(50)}`)).toBeNull();
  });

  it('asks before cancelling, then posts the source and shows the answer', async () => {
    const user = userEvent.setup();
    show(request(), 'approvals');
    await user.click(screen.getByTestId(`devops-cancel-${ID(50)}`));
    expect(calls.some((c) => c.url.endsWith('/cancel'))).toBe(false);
    const buttons = await screen.findAllByRole('button', { name: 'Cancel request' });
    await user.click(buttons[buttons.length - 1] as HTMLElement);
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/cancel'))?.body).toEqual({ source: 'approvals' }),
    );
    expect(await screen.findByTestId(`devops-action-message-${ID(50)}`)).toBeTruthy();
  });

  it('retry posts the source', async () => {
    const user = userEvent.setup();
    show(
      request({ status: 'cancelled', actions: { cancel: false, retry: true, retryBlocked: null } }),
      'list',
    );
    await user.click(screen.getByTestId(`devops-retry-${ID(50)}`));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/retry'))).toMatchObject({
        method: 'POST',
        body: { source: 'list' },
      }),
    );
  });
});
