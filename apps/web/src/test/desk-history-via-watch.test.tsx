import type { DeskHistoryEntry } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { DeskHistory } from '../pages/desk/DeskHistory.tsx';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const entry = (n: number, over: Partial<DeskHistoryEntry> = {}): DeskHistoryEntry => ({
  id: U(n),
  kind: 'question',
  subkind: null,
  title: `Question ${n}`,
  askedBy: { kind: 'agent', agentId: U(90), agentName: 'Barbara', role: 'builder', userName: null },
  project: { key: 'PAW' },
  card: { ref: 'PAW-7', title: 'Database' },
  decision: 'answered',
  answer: 'Postgres',
  decidedBy: { kind: 'user', name: 'Sam', userId: U(91), agentId: null, avatar: null },
  decidedAt: '2026-12-16T10:00:00.000Z',
  device: null,
  restorable: false,
  ...over,
});

afterEach(() => vi.unstubAllGlobals());

describe('Desk history: a decision the owner gave from their watch', () => {
  it('shows "Decided by <owner> from your watch" with the words and the watch; others show no trace', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              entries: [
                entry(1, {
                  viaWatch: { words: 'Postgres', promptId: U(5), deviceLabel: "Sam's Apple Watch" },
                }),
                entry(2),
              ],
              nextCursor: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/desk/history']}>
            <DeskHistory />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const first = await screen.findByTestId(`desk-history-${U(1)}`);
    expect(within(first).getByTestId('desk-history-via-watch')).toHaveTextContent(
      `Decided by Sam from your watch: "Postgres" on Sam's Apple Watch`,
    );
    expect(within(first).queryByTestId('desk-history-via-ada')).toBeNull();
    expect(
      within(screen.getByTestId(`desk-history-${U(2)}`)).queryByTestId('desk-history-via-watch'),
    ).toBeNull();
  });
});
