import { type DeskItemDto, withCeoName } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { Desk } from '../pages/Desk.tsx';
import { DESK_WORDS } from '../pages/desk/words.ts';
import { deskItem, Fail, stubApi, U } from './ceo-fixtures.tsx';

const realMatchMedia = window.matchMedia;
function setMobile(mobile: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: mobile ? /max-width:\s*767/.test(query) : /min-width:\s*(1024|768|640)px/.test(query),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
afterEach(() => {
  window.matchMedia = realMatchMedia;
  vi.unstubAllGlobals();
});

const q = (n: number, over: Partial<DeskItemDto> = {}) =>
  deskItem({
    id: U(n),
    title: `Question ${n}`,
    attention: 'waiting',
    createdAt: `2026-10-0${n}T10:00:00.000Z`,
    askedBy: { kind: 'agent', agentId: U(80), agentName: 'Kim', role: 'Builder' },
    ...over,
  });

const list = (items: DeskItemDto[]) => ({
  items,
  counts: { open: items.length, waiting: items.length, fyi: 0, blocking: 0, urgent: 0 },
});

function Where() {
  const l = useLocation();
  return <span data-testid="where">{`${l.pathname}${l.hash}`}</span>;
}

/** `open` is read on every request, so a test can change what the server has. */
function show(path: string, state: { open: DeskItemDto[] | Fail }) {
  const calls = stubApi('owner', [
    [
      'GET /api/desk?',
      (c) =>
        c.url.includes('status=closed')
          ? list([])
          : state.open instanceof Fail
            ? state.open
            : list(state.open),
    ],
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/desk" element={<Desk />} />
            <Route path="/desk/:id" element={<Desk />} />
          </Routes>
          <Where />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

describe('the Desk: list and one item', () => {
  it('lists each item with who asks, the question, the project and the level, and opens the first', async () => {
    show('/desk', { open: [q(1, { card: { id: U(70), ref: 'PAW-3', title: 'Paws' } as never }), q(2)] });
    const row = await screen.findByTestId(`desk-card-${U(1)}`);
    expect(within(row).getByTestId('desk-row-title')).toHaveTextContent('Question 1');
    expect(within(row).getByTestId('desk-row-meta')).toHaveTextContent(/^Kim · PAW · PAW-3 · /);
    expect(within(row).getByTestId('desk-level-icon')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Desk');
    expect(screen.getByText(DESK_WORDS.sub)).toBeInTheDocument();
    expect(screen.getByTestId('desk-counts')).toHaveTextContent('2 waiting');
    // one item at a time: the first is open, and only one element carries its anchor id
    expect(screen.getByTestId(`desk-item-${U(1)}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`desk-item-${U(2)}`)).toBeNull();
    expect(document.querySelectorAll(`[id="desk-item-${U(1)}"]`)).toHaveLength(1);
    expect(row).toHaveAttribute('aria-current', 'true');
  });

  it.each([
    ['/desk/', U(2)],
    ['/desk#desk-item-', U(2)],
    ['/desk#', U(2)],
  ])('opens the item %s<id>', async (prefix, id) => {
    show(`${prefix}${id}`, { open: [q(1), q(2), q(3)] });
    expect(await screen.findByTestId(`desk-item-${id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`desk-item-${U(1)}`)).toBeNull();
    expect(screen.getByTestId('desk-position')).toHaveTextContent('2 / 3');
  });

  it('Previous and Next move through the open items', async () => {
    const user = userEvent.setup();
    show('/desk', { open: [q(1), q(2), q(3)] });
    await screen.findByTestId(`desk-item-${U(1)}`);
    expect(screen.getByRole('button', { name: DESK_WORDS.previous })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: DESK_WORDS.next }));
    expect(await screen.findByTestId(`desk-item-${U(2)}`)).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent(`/desk/${U(2)}`);
    await user.click(screen.getByRole('button', { name: DESK_WORDS.next }));
    expect(await screen.findByTestId(`desk-item-${U(3)}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: DESK_WORDS.next })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: DESK_WORDS.previous }));
    expect(await screen.findByTestId(`desk-item-${U(2)}`)).toBeInTheDocument();
  });

  it('after an action the item now at the same place opens, and the list shows when none is left', async () => {
    const user = userEvent.setup();
    const state: { open: DeskItemDto[] | Fail } = { open: [q(1), q(2), q(3)] };
    const calls = show(`/desk/${U(2)}`, state);
    const item = await screen.findByTestId(`desk-item-${U(2)}`);
    state.open = [q(1), q(3)];
    await user.type(within(item).getByLabelText(/^Note/), 'tabs');
    await user.click(within(item).getByRole('button', { name: 'Answer' }));
    await waitFor(() => expect(calls.some((c) => c.url === `/api/desk/${U(2)}/answer`)).toBe(true));
    expect(await screen.findByTestId(`desk-item-${U(3)}`)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/desk/${U(3)}`));
    state.open = [q(1)];
    const third = screen.getByTestId(`desk-item-${U(3)}`);
    await user.type(within(third).getByLabelText(/^Note/), 'tabs');
    await user.click(within(third).getByRole('button', { name: 'Answer' }));
    // the last one went: the one before it opens
    expect(await screen.findByTestId(`desk-item-${U(1)}`)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/desk/${U(1)}`));
  });

  it("shows Ada's recommendation from the item, and one line with no box when there is none", async () => {
    const user = userEvent.setup();
    const withRec = q(1, {
      kind: 'alert',
      options: [],
      ceo: {
        actionId: null,
        agentName: 'Ada',
        reason: 'It is safe to retry',
        confidence: 0.8,
        undoable: false,
        recommendation: { option: null, text: 'Retry it', reason: 'It is safe to retry', confidence: 0.8 },
      } as never,
    });
    show('/desk', { open: [withRec, q(2)] });
    const first = await screen.findByTestId(`desk-item-${U(1)}`);
    expect(within(first).getByTestId('ceo-recommendation')).toHaveTextContent('Retry it');
    expect(within(first).queryByTestId('desk-no-recommendation')).toBeNull();
    await user.click(screen.getByRole('button', { name: DESK_WORDS.next }));
    const second = await screen.findByTestId(`desk-item-${U(2)}`);
    // The fixture's CEO is called Cora, so the line names her instead of Ada.
    await waitFor(() =>
      expect(within(second).getByTestId('desk-no-recommendation')).toHaveTextContent(
        withCeoName(DESK_WORDS.noRecommendation, 'Cora'),
      ),
    );
    expect(within(second).queryByTestId('ceo-recommendation')).toBeNull();
  });

  it('shows Nothing needs you with the spec words when nothing is open', async () => {
    show('/desk', { open: [] });
    const empty = await screen.findByTestId('desk-empty');
    expect(empty).toHaveTextContent('Nothing needs you');
    expect(empty).toHaveTextContent(DESK_WORDS.emptyDesk);
    expect(screen.queryByTestId('desk-see-decided')).toBeNull();
  });

  it('the loading state is the skeleton, and the failed state retries without the empty state', async () => {
    const user = userEvent.setup();
    const state: { open: DeskItemDto[] | Fail } = { open: new Fail(500, 'boom') };
    show('/desk', state);
    expect(screen.getByRole('status')).toHaveTextContent('Loading the desk...');
    const retry = await screen.findByRole('button', { name: /Retry|Try again/ });
    expect(screen.queryByTestId('desk-empty')).toBeNull();
    state.open = [q(1)];
    await user.click(retry);
    expect(await screen.findByTestId(`desk-item-${U(1)}`)).toBeInTheDocument();
  });

  it('on a phone the list shows first, an item opens on its own page with All {n}, and back returns', async () => {
    setMobile(true);
    const user = userEvent.setup();
    show('/desk', { open: [q(1), q(2)] });
    await user.click(await screen.findByTestId(`desk-card-${U(2)}`));
    expect(screen.queryByTestId(`desk-item-${U(1)}`)).toBeNull();
    const view = await screen.findByTestId('desk-item-view');
    expect(within(view).getByTestId(`desk-item-${U(2)}`)).toBeInTheDocument();
    expect(screen.queryByTestId('desk-list')).toBeNull();
    await user.click(screen.getByTestId('desk-back'));
    expect(await screen.findByTestId('desk-list')).toBeInTheDocument();
    expect(screen.getByText(DESK_WORDS.subPhone)).toBeInTheDocument();
  });
});
