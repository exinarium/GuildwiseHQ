import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { DeskItem } from '../pages/Desk.tsx';

// A required item the card would finish without: the owner finishes anyway or keeps the card open.
afterEach(() => vi.unstubAllGlobals());

const item = (): DeskItemDto =>
  ({
    id: '0192f3a0-0000-7000-8000-000000000077',
    kind: 'approval',
    subkind: 'requirement_gap',
    status: 'open',
    routedTo: 'manager',
    title: 'GWP-1 would finish without: pin the digests. Finish anyway, or keep it open?',
    body: '- [requirement] pin the digests: not met, no approved values.',
    doing: null,
    options: [],
    recommendation: null,
    blocking: false,
    pinned: true,
    urgent: false,
    affectedCardIds: [],
    affectedCount: 0,
    askedBy: { kind: 'system' },
    card: null,
    projectId: null,
    dedupEntries: [],
    answer: null,
    answerOption: null,
    answeredAt: null,
    answeredByName: null,
    decisionPolicy: 'owner_only',
    canAnswer: true,
    createdAt: '2026-10-24T10:00:00.000Z',
  }) as unknown as DeskItemDto;

function renderItem() {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({}), { status: 200 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <DeskItem item={item()} bare />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

describe('the requirement gap on the desk', () => {
  it('offers Keep it open, with no Dismiss, and sends the rejection', async () => {
    const user = userEvent.setup();
    const calls = renderItem();
    expect(screen.getByText(/pin the digests: not met/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /dismiss/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Keep it open' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.includes('/resolve'))?.body).toEqual({ resolution: 'rejected' }),
    );
  });

  it('finishes anyway with one click', async () => {
    const user = userEvent.setup();
    const calls = renderItem();
    expect(screen.getByTestId('desk-approve')).toHaveTextContent('Finish anyway');
    await user.click(screen.getByTestId('desk-approve'));
    await waitFor(() =>
      expect(calls.find((c) => c.url.includes('/resolve'))?.body).toEqual({ resolution: 'approved' }),
    );
  });
});
