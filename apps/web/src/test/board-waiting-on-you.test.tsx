import type { BoardCard, DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSnoozeDeskItem, useUnsnoozeDeskItem } from '../api/queries/agent-ux.ts';
import { useDismissDeskItem, useResolveDeskItem } from '../api/queries/desk.ts';
import { CardTile } from '../components/BoardView.tsx';
import { MobileBoard, needsAttention } from '../components/MobileBoard.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { Desk } from '../pages/Desk.tsx';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const id = (n: number) => `0192f3a0-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`;
const item = (n: number) => `0192f3a0-0000-7000-8000-0000000002${String(n).padStart(2, '0')}`;

const card = (n: number, extra: Partial<BoardCard> = {}): BoardCard => ({
  id: id(n),
  ref: `TOY-${n}`,
  title: `Card ${n}`,
  cardType: 'feature',
  stage: 'build',
  status: 'queued',
  assignee: null,
  updatedAt: new Date().toISOString(),
  queuedAt: null,
  riskTier: null,
  blocked: false,
  reworkRound: 0,
  priority: 2,
  waitingOnYou: [],
  ...extra,
});

const question = (n: number) => ({
  deskItemId: item(n),
  action: 'answer_question' as const,
  label: 'answer question',
});
const merge = (n: number) => ({ deskItemId: item(n), action: 'merge' as const, label: 'merge' });

const A = card(1, { waitingOnYou: [question(1)] });
const B = card(2); // only FYI items: the server sends an empty list
const C = card(3, { waitingOnYou: undefined }); // an older server: no field at all
const D = card(4, { status: 'waiting', waitingFor: 'approval', waitingOnYou: [question(2), merge(3)] });

const wrap = (node: ReactNode) => (
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter>{node}</MemoryRouter>
  </QueryClientProvider>
);
const renderTile = (c: BoardCard) =>
  render(
    wrap(
      <ul>
        <CardTile card={c} projectId={PROJECT} />
      </ul>,
    ),
  );

describe('board: Waiting on you marker', () => {
  it('one waiting item: names its action and links to that item on the desk', () => {
    renderTile(A);
    expect(screen.getByTestId('waiting-on-you-text').textContent).toBe('Waiting on you: answer question');
    expect(screen.getByTestId('waiting-on-you-link').getAttribute('href')).toBe(`/desk#desk-item-${item(1)}`);
  });

  it('several items: joins the actions and opens the desk filtered to the card', () => {
    renderTile(D);
    expect(screen.getByTestId('waiting-on-you-text').textContent).toBe(
      'Waiting on you: answer question / merge',
    );
    expect(screen.getByTestId('waiting-on-you-link').getAttribute('href')).toBe(`/desk?card=${D.id}`);
    // The status badge is neutral: the only claim about you is the marker.
    expect(screen.getByTestId('waiting-badge').textContent).toBe('Awaiting merge approval');
  });

  it('shows the same label once when two items ask the same', () => {
    renderTile(card(5, { waitingOnYou: [question(4), question(5)] }));
    expect(screen.getByTestId('waiting-on-you-text').textContent).toBe('Waiting on you: answer question');
  });

  it('shows nothing on a card with only FYI items or none', () => {
    renderTile(B);
    expect(screen.queryByTestId('waiting-on-you')).toBeNull();
    renderTile(C);
    expect(screen.queryByTestId('waiting-on-you')).toBeNull();
  });

  it('a blocked card whose blocking item waits on you: the blocked notice drops its own desk claim', () => {
    renderTile(
      card(6, {
        status: 'blocked',
        blocked: true,
        blockedReason: { deskItemId: item(6), kind: 'question', title: 'Which database?', others: 0 },
        waitingOnYou: [question(6)],
      }),
    );
    expect(screen.getByTestId('blocked-reason-text').textContent).toBe('Blocked: Which database?');
    expect(screen.queryByTestId('blocked-reason-fix')).toBeNull();
    expect(screen.getByTestId('waiting-on-you-link').getAttribute('href')).toBe(`/desk#desk-item-${item(6)}`);
  });

  it('a blocked card whose item does not wait on you keeps the blocked notice as it was', () => {
    renderTile(
      card(7, {
        status: 'blocked',
        blocked: true,
        blockedReason: { deskItemId: item(7), kind: 'question', title: 'Which database?', others: 0 },
      }),
    );
    expect(screen.getByTestId('blocked-reason-fix').getAttribute('href')).toBe('/desk');
    expect(screen.queryByTestId('waiting-on-you')).toBeNull();
  });

  it('the phone board shows the marker outside the card link and opens the column', () => {
    render(
      wrap(
        <MobileBoard
          projectId={PROJECT}
          workflowKey="code"
          columns={[{ name: 'Build', cards: [A, B, card(8, { waitingOnYou: [question(8), merge(9)] })] }]}
          filtering={false}
          flash={new Set()}
        />,
      ),
    );
    const markers = screen.getAllByTestId('waiting-on-you');
    expect(markers).toHaveLength(2);
    expect(
      within(markers[0] as HTMLElement)
        .getByTestId('waiting-on-you-link')
        .getAttribute('href'),
    ).toBe(`/desk#desk-item-${item(1)}`);
    for (const m of markers) expect(m.closest('a[data-testid^="card-tile-"]')).toBeNull();
    expect(needsAttention(A)).toBe(true);
    expect(needsAttention(B)).toBe(false);
  });
});

describe('board: the marker follows Desk changes', () => {
  const hook = <T,>(use: () => T) => {
    stubApi('owner', [['POST /api/desk/', () => ({})]]);
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(use, {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    const invalidatedBoard = () =>
      spy.mock.calls.some(([f]) => (f as { queryKey?: unknown[] })?.queryKey?.[0] === 'board');
    return { result, invalidatedBoard };
  };

  it('dismissing, resolving, snoozing or unsnoozing an item refetches the board', async () => {
    const dismiss = hook(useDismissDeskItem);
    await act(() => dismiss.result.current.mutateAsync(item(1)));
    expect(dismiss.invalidatedBoard()).toBe(true);

    const resolve = hook(useResolveDeskItem);
    await act(() => resolve.result.current.mutateAsync({ id: item(1), body: { resolution: 'approved' } }));
    expect(resolve.invalidatedBoard()).toBe(true);

    const snooze = hook(useSnoozeDeskItem);
    await act(() => snooze.result.current.mutateAsync({ id: item(1), days: 3 }));
    await waitFor(() => expect(snooze.invalidatedBoard()).toBe(true));

    const unsnooze = hook(useUnsnoozeDeskItem);
    await act(() => unsnooze.result.current.mutateAsync(item(1)));
    await waitFor(() => expect(unsnooze.invalidatedBoard()).toBe(true));
  });
});

describe('the desk filtered to a card', () => {
  const CARD = U(70);
  const items: DeskItemDto[] = [
    deskItem({
      id: U(71),
      title: 'About the card',
      card: {
        id: CARD,
        ref: 'TOY-70',
        title: 'Card 70',
        stage: 'build',
        status: 'blocked',
        projectKey: 'TOY',
      },
    }),
    deskItem({ id: U(72), title: 'Holds the card too', card: null, affectedCardIds: [CARD] }),
    deskItem({ id: U(73), title: 'Something else', card: null, affectedCardIds: [] }),
  ];

  function show(initial: string) {
    stubApi('owner', [
      [
        'GET /api/desk?',
        (c) =>
          c.url.includes('status=closed')
            ? { items: [], counts: { open: 0, blocking: 0, urgent: 0 } }
            : { items, counts: { open: 3, blocking: 0, urgent: 0 } },
      ],
    ]);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <MemoryRouter initialEntries={[initial]}>
            <Desk />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  it('?card= lists only the items about that card, and the chip clears the filter', async () => {
    const user = userEvent.setup();
    show(`/desk?card=${CARD}`);
    expect(await screen.findByRole('button', { name: 'About the card' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Holds the card too' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Something else' })).toBeNull();
    expect(screen.getByTestId('desk-card-filter')).toHaveTextContent('Only TOY-70');
    await user.click(screen.getByTestId('desk-card-filter-clear'));
    expect(await screen.findByRole('button', { name: 'Something else' })).toBeInTheDocument();
    expect(screen.queryByTestId('desk-card-filter')).toBeNull();
  });
});
