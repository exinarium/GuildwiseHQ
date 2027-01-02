import type { DeskHistoryEntry, DeskHistoryResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceHint } from '../api/client.ts';
import { ToastProvider } from '../components/ui.tsx';
import { deskTargetId } from '../pages/Desk.tsx';
import { DeskHistory } from '../pages/desk/DeskHistory.tsx';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const entry = (n: number, over: Partial<DeskHistoryEntry> = {}): DeskHistoryEntry => ({
  id: U(n),
  kind: 'question',
  subkind: null,
  title: `Question ${n}`,
  askedBy: { kind: 'agent', agentId: U(90), agentName: 'Barbara', role: 'builder', userName: null },
  project: { key: 'PAW' },
  card: null,
  decision: 'answered',
  answer: 'Use port 8080',
  decidedBy: { kind: 'user', name: 'Sam', userId: U(91), agentId: null, avatar: null },
  decidedAt: '2026-12-16T10:00:00.000Z',
  device: 'phone',
  restorable: false,
  ...over,
});

function stubHistory(pages: DeskHistoryResponse[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url);
      const page = url.includes('cursor=') ? pages[1] : pages[0];
      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return calls;
}

function renderHistory() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/desk/history']}>
          <DeskHistory />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('Desk history', () => {
  it('shows the decision, who asked, who decided and the device', async () => {
    stubHistory([
      {
        entries: [
          entry(1),
          entry(2, { decision: 'rejected', answer: null, device: null, title: 'Merge PAW-12' }),
          entry(3, {
            decision: 'acknowledged',
            decidedBy: { kind: 'system', name: null, userId: null, agentId: null, avatar: null },
            device: null,
          }),
        ],
        nextCursor: null,
      },
    ]);
    renderHistory();
    expect(await screen.findByRole('heading', { name: 'What you decided' })).toBeInTheDocument();
    const first = await screen.findByTestId(`desk-history-${U(1)}`);
    expect(within(first).getByText('Barbara · PAW')).toBeInTheDocument();
    expect(within(first).getByText('Use port 8080')).toBeInTheDocument();
    expect(within(first).getByTestId('desk-history-device')).toHaveTextContent('on your phone');
    const second = screen.getByTestId(`desk-history-${U(2)}`);
    expect(within(second).getByText('Not now')).toBeInTheDocument();
    expect(within(second).getByTestId('desk-history-device')).toHaveTextContent('device not recorded');
    // a system close shows no device
    expect(
      within(screen.getByTestId(`desk-history-${U(3)}`)).queryByTestId('desk-history-device'),
    ).toBeNull();
  });

  it('pages with Show more', async () => {
    const calls = stubHistory([
      { entries: [entry(1)], nextCursor: 'abc' },
      { entries: [entry(2)], nextCursor: null },
    ]);
    renderHistory();
    await screen.findByTestId(`desk-history-${U(1)}`);
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByTestId(`desk-history-${U(2)}`)).toBeInTheDocument();
    expect(calls.some((c) => c.includes('cursor=abc'))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('says Nothing yet. with no decisions', async () => {
    stubHistory([{ entries: [], nextCursor: null }]);
    renderHistory();
    expect(await screen.findByText('Nothing yet.')).toBeInTheDocument();
  });
});

describe('Desk links', () => {
  it('finds the item from the path, the card link or the palette hash', () => {
    expect(deskTargetId(U(1), '')).toBe(U(1));
    expect(deskTargetId(undefined, `#desk-item-${U(2)}`)).toBe(U(2));
    expect(deskTargetId(undefined, `#${U(3)}`)).toBe(U(3));
    expect(deskTargetId(undefined, '#something')).toBeNull();
    expect(deskTargetId(undefined, '')).toBeNull();
  });

  it('hints phone or computer only', () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: /max-width/.test(q),
    })) as unknown as typeof window.matchMedia;
    expect(deviceHint()).toBe('phone');
    window.matchMedia = ((_q: string) => ({ matches: false })) as unknown as typeof window.matchMedia;
    expect(deviceHint()).toBe('computer');
    window.matchMedia = real;
  });
});
