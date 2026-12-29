import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { Ledger } from '../pages/Ledger.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const entry = (over: Record<string, unknown> = {}) => ({
  id: ID(20),
  scope: 'standing_order',
  projectId: null,
  projectKey: null,
  cardId: null,
  cardRef: null,
  title: 'Working Branch',
  body: 'Ask which branch to use.',
  tags: [],
  sourceDeskItemId: null,
  vaultPath: null,
  createdByKind: 'user',
  createdByName: 'Pieter',
  supersededBy: null,
  createdAt: '2026-10-13T10:00:00.000Z',
  version: 1,
  editedAt: null,
  editedByName: null,
  canEdit: true,
  canRetire: true,
  retiredAt: null,
  retiredReason: null,
  conflictsWith: [],
  ...over,
});

let list: Array<ReturnType<typeof entry>>;
let patched: unknown[];
let retired: Array<{ url: string; body: unknown }>;
let includeRetired: boolean[];
beforeEach(() => {
  patched = [];
  retired = [];
  includeRetired = [];
  list = [
    entry(),
    entry({ id: ID(21), title: 'Read only rule', canEdit: false }),
    entry({ id: ID(22), scope: 'decision', title: 'Use pnpm', canEdit: false }),
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (url === '/api/projects') return json({ projects: [] });
      if (method === 'GET' && url.startsWith('/api/ledger/') && url.endsWith('/history'))
        return json({
          entry: list[0],
          versions: [
            {
              version: 2,
              title: 'Working Branch',
              body: 'Never ask which branch.',
              tags: [],
              savedAt: '2026-10-15T10:00:00.000Z',
              savedByName: 'Pieter',
              current: true,
            },
            {
              version: 1,
              title: 'Working Branch',
              body: 'Ask which branch to use.',
              tags: [],
              savedAt: '2026-10-13T10:00:00.000Z',
              savedByName: 'Pieter',
              current: false,
            },
          ],
        });
      if (method === 'PATCH' && url === `/api/ledger/${ID(20)}`) {
        const body = JSON.parse(String(init.body));
        patched.push(body);
        list = [
          entry({ ...body, version: 2, editedAt: '2026-10-15T10:00:00.000Z', editedByName: 'Pieter' }),
          ...list.slice(1),
        ];
        return json({ entry: list[0] });
      }
      if (method === 'POST' && url.endsWith('/retire')) {
        const body = JSON.parse(String(init.body));
        retired.push({ url, body });
        const id = url.split('/')[3];
        list = list.map((e) =>
          e.id === id
            ? entry({
                ...e,
                retiredAt: '2026-10-17T10:00:00.000Z',
                retiredReason: body.reason,
                canRetire: false,
              })
            : e,
        );
        return json({ entry: list.find((e) => e.id === id) });
      }
      if (url.startsWith('/api/ledger')) {
        const showRetired = url.includes('includeRetired=true');
        includeRetired.push(showRetired);
        return json({ entries: list.filter((e) => showRetired || !e.retiredAt) });
      }
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <Ledger />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

describe('editing a standing order on the Ledger page', () => {
  it('shows Edit only on standing orders the person may manage', async () => {
    wrap();
    const rows = await screen.findAllByTestId('ledger-entry');
    expect(
      within(rows[0] as HTMLElement).getByRole('button', { name: 'Edit Working Branch' }),
    ).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(within(rows[2] as HTMLElement).queryByRole('button', { name: /^Edit/ })).toBeNull();
  });

  it('saves the new text, then shows it with an edited note and its history', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByRole('button', { name: 'Edit Working Branch' }));
    const form = await screen.findByRole('form', { name: 'Edit standing order' });
    const text = within(form).getByLabelText('Text');
    await user.clear(text);
    await user.type(text, 'Never ask which branch.');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(patched).toEqual([{ title: 'Working Branch', body: 'Never ask which branch.' }]),
    );
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit standing order' })).toBeNull());
    expect(await screen.findByText('Never ask which branch.')).toBeInTheDocument();
    expect(screen.getByTestId('ledger-edited')).toHaveTextContent('edited');

    await user.click(screen.getByRole('button', { name: 'History of Working Branch' }));
    const hist = await screen.findByTestId('ledger-history');
    expect(hist).toHaveTextContent('Version 2 (current)');
    expect(hist).toHaveTextContent('Ask which branch to use.');
  });

  it('an unchanged form sends nothing', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByRole('button', { name: 'Edit Working Branch' }));
    const form = await screen.findByRole('form', { name: 'Edit standing order' });
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(patched).toEqual([]);
  });

  it('asks for text', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByRole('button', { name: 'Edit Working Branch' }));
    const form = await screen.findByRole('form', { name: 'Edit standing order' });
    await user.clear(within(form).getByLabelText('Text'));
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(await within(form).findByText('A title and the text are required')).toBeInTheDocument();
    expect(patched).toEqual([]);
  });
});

describe('retiring a ledger entry', () => {
  it('asks for a reason, retires the entry and lists it greyed out only when retired entries are shown', async () => {
    const user = userEvent.setup();
    wrap();
    await user.click(await screen.findByRole('button', { name: 'Retire Working Branch' }));
    const form = await screen.findByRole('form', { name: 'Retire entry' });
    // a reason is required
    await user.click(within(form).getByRole('button', { name: 'Retire' }));
    expect(retired).toEqual([]);
    expect(await within(form).findByText('Say why it is retired')).toBeInTheDocument();
    await user.type(within(form).getByLabelText('Reason'), 'one-off order');
    await user.click(within(form).getByRole('button', { name: 'Retire' }));
    await waitFor(() => expect(retired).toHaveLength(1));
    expect(retired[0]).toEqual({ url: `/api/ledger/${ID(20)}/retire`, body: { reason: 'one-off order' } });
    // retired entries leave the default list
    await waitFor(() => expect(screen.queryByText('Working Branch')).toBeNull());
    // and come back, marked Retired with the reason, behind the filter
    await user.click(screen.getByRole('button', { name: 'Show retired' }));
    const row = (await screen.findAllByTestId('ledger-entry')).find((r) => r.dataset.retired === 'true');
    expect(row).toBeDefined();
    // not dimmed with opacity: the text keeps its contrast, the badge says it is retired
    expect((row as HTMLElement).className).not.toMatch(/opacity-/);
    expect(within(row as HTMLElement).getByTestId('ledger-retired')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByTestId('ledger-retired-reason')).toHaveTextContent(
      'one-off order',
    );
    expect(within(row as HTMLElement).queryByRole('button', { name: /^Retire/ })).toBeNull();
    expect(includeRetired).toContain(true);
  });

  it('shows Retire only where the person may', async () => {
    list = [entry(), entry({ id: ID(21), title: 'Not yours', canRetire: false, canEdit: false })];
    wrap();
    const rows = await screen.findAllByTestId('ledger-entry');
    expect(
      within(rows[0] as HTMLElement).getByRole('button', { name: 'Retire Working Branch' }),
    ).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).queryByRole('button', { name: /^Retire/ })).toBeNull();
  });

  it('marks an order that may contradict another', async () => {
    list = [entry({ conflictsWith: [ID(21)] })];
    wrap();
    expect(await screen.findByTestId('ledger-conflict')).toHaveTextContent('May contradict another order');
  });
});
