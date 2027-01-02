import type { DeskHistoryEntry } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserBubble } from '../components/chat/AgentTurn.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { DeskHistory } from '../pages/desk/DeskHistory.tsx';
import { withMe } from './ceo-fixtures.tsx';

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

describe("Desk history: a decision Ada carried out on the owner's word", () => {
  it('shows "Decided by <owner> via Ada" with the words and a link to the message; others show no trace', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              entries: [
                entry(1, { viaAda: { words: 'Postgres please', threadId: U(5), messageId: U(6) } }),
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
    const trace = within(first).getByTestId('desk-history-via-ada');
    expect(trace).toHaveTextContent('Decided by Sam via Ada: "Postgres please"');
    expect(within(trace).getByRole('link', { name: 'Open the message' })).toHaveAttribute(
      'href',
      `/ceo-chat/${U(5)}#message-${U(6)}`,
    );
    expect(
      within(screen.getByTestId(`desk-history-${U(2)}`)).queryByTestId('desk-history-via-ada'),
    ).toBeNull();
  });
});

describe("the owner's message in the conversation", () => {
  it('is the target of the link: #message-<id>', () => {
    const { container } = render(
      <ul>
        <UserBubble body="Postgres please" anchorId={U(5)} />
      </ul>,
      { wrapper: withMe() },
    );
    expect(container.querySelector(`#message-${U(5)}`)?.textContent).toContain('Postgres please');
  });
});
