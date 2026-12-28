import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/palette/CommandPalette.tsx';
import { ShortcutsDialog } from '../components/palette/ShortcutsDialog.tsx';
import { buildNav } from '../components/shell/nav-config.ts';
import { useGlobalShortcuts } from '../lib/shortcuts.ts';

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const U = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

vi.mock('../api/queries/agents.ts', () => ({
  useAgents: () => ({
    data: [
      { id: '0192f3a0-0000-7000-8000-000000000003', name: 'Marlowe', roleKey: 'builder', status: 'active' },
    ],
  }),
}));
vi.mock('../api/queries/desk.ts', () => ({
  useDesk: () => ({
    data: {
      items: [
        {
          id: '0192f3a0-0000-7000-8000-000000000009',
          kind: 'approval',
          title: 'Approve the deploy',
          blocking: false,
        },
      ],
    },
  }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/api/search/cards'))
      return json({
        cards: [
          {
            id: U(7),
            ref: 'TOY-7',
            title: 'Autosave drafts',
            status: 'queued',
            projectKey: 'TOY',
            projectName: 'Toy',
          },
        ],
      });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const nav = buildNav({ projectKey: 'TOY', canManage: true });

function Where() {
  const l = useLocation();
  return (
    <>
      <p data-testid="where">{l.pathname + l.search + l.hash}</p>
      <p data-testid="where-state">{JSON.stringify(l.state ?? null)}</p>
    </>
  );
}

function Harness({ askCeo }: { askCeo?: { name: string } | undefined }) {
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [path, setPath] = useState<string[]>([]);
  useGlobalShortcuts({
    palette: () => setOpen((o) => !o),
    help: () => setHelp(true),
    newCard: () => setPath((p) => [...p, 'new']),
    search: () => setPath((p) => [...p, 'search']),
    go: (page) => setPath((p) => [...p, page]),
  });
  return (
    <>
      <input aria-label="a field" />
      <p data-testid="log">{path.join(',')}</p>
      <CommandPalette
        open={open}
        onOpenChange={setOpen}
        ctx={{
          sections: nav.sections,
          footer: nav.footer,
          moved: nav.moved,
          ada: { to: '/ceo-chat' },
          ...(askCeo ? { askCeo } : {}),
          canCreateProject: true,
          projects: [{ id: U(1), key: 'TOY', name: 'Toy' }],
          projectKey: 'TOY',
          onChat: () => {},
          onAskDevOps: () => setPath((p) => [...p, 'devops']),
          onHelp: () => setHelp(true),
        }}
      />
      <ShortcutsDialog open={help} onOpenChange={setHelp} />
      <Where />
    </>
  );
}

const setup = (askCeo?: { name: string }) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Harness askCeo={askCeo} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('keyboard shortcuts', () => {
  it('g b / g d / n / / map to their targets, and are ignored while typing', async () => {
    const user = userEvent.setup();
    setup();
    await user.keyboard('gb');
    await user.keyboard('gd');
    await user.keyboard('n');
    await user.keyboard('/');
    expect(screen.getByTestId('log')).toHaveTextContent('board,desk,new,search');
    await user.click(screen.getByLabelText('a field'));
    await user.keyboard('gdn/');
    expect(screen.getByTestId('log')).toHaveTextContent('board,desk,new,search');
  });

  it('? opens the help dialog listing the shortcuts', async () => {
    const user = userEvent.setup();
    setup();
    await user.keyboard('?');
    const dlg = await screen.findByTestId('shortcuts-dialog');
    expect(dlg).toHaveTextContent('Your desk');
    expect(dlg).toHaveTextContent('New card');
  });
});

describe('command palette', () => {
  it('G-Q1: "Ask DevOps..." is an action, found by install/docker/fix keywords', async () => {
    const user = userEvent.setup();
    setup();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await user.type(input, 'docker');
    await user.click(await screen.findByText('Ask DevOps...'));
    await waitFor(() => expect(screen.getByTestId('log')).toHaveTextContent('devops'));
  });

  it('Ctrl+K opens it; pages, projects, agents and desk items are listed and filterable; Enter jumps', async () => {
    const user = userEvent.setup();
    setup();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    expect(await screen.findByText('Marlowe')).toBeInTheDocument();
    expect(await screen.findByText('Approve the deploy')).toBeInTheDocument();
    expect(screen.getByText('Toggle theme', { exact: false })).toBeInTheDocument();
    await user.type(input, 'workst');
    await waitFor(() => expect(screen.queryByText('Marlowe')).not.toBeInTheDocument());
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/computers');
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
  });

  it('finds a card by its ref or title and opens it', async () => {
    const user = userEvent.setup();
    setup();
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const input = await screen.findByRole('combobox');
    await user.type(input, 'autosave');
    const hit = await screen.findByText('Autosave drafts');
    await user.click(hit);
    expect(screen.getByTestId('where')).toHaveTextContent('/cards/TOY-7');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/search/cards?q=autosave'))).toBe(true);
  });

  it('finds every page of the main menu and every page that moved to Settings, by its new and its old name', async () => {
    const user = userEvent.setup();
    setup();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    const cases: Array<[string, string, string]> = [
      ['Home', 'Home', '/'],
      ['Team', 'Team', '/agents'],
      ['Agents', 'Team', '/agents'],
      ['Apps & forms', 'Apps & forms', '/forms'],
      ['Forms', 'Apps & forms', '/forms'],
      ['Journeys', 'Journeys', '/journeys'],
      ['Computers', 'Computers', '/settings/computers'],
      ['Workstations', 'Computers', '/settings/computers'],
      ['Ada', 'Ada', '/ceo-chat'],
      ...nav.moved
        .filter((m) => m.id !== 'help')
        .map((m): [string, string, string] => [m.label, m.label, m.to]),
    ];
    for (const [query, label, to] of cases) {
      await user.clear(input);
      await user.type(input, query);
      const opts = await screen.findAllByRole('option');
      expect(
        opts.some((o) => o.textContent?.startsWith(label)),
        `${query} lists ${label}`,
      ).toBe(true);
      expect(to.length).toBeGreaterThan(0);
    }
  });

  it('opens a moved page from search: "Workstations" opens Computers', async () => {
    const user = userEvent.setup();
    setup();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await user.type(input, 'workstations');
    await user.click(await screen.findByRole('option', { name: /^Computers/ }));
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/computers');
  });

  it('New project is an action for Owners and Admins', async () => {
    const user = userEvent.setup();
    setup();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await user.click(await screen.findByText('New project'));
    expect(screen.getByTestId('where')).toHaveTextContent('/new');
  });

  it('New card goes to the new-card form of the current project', async () => {
    const user = userEvent.setup();
    setup();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await user.click(await screen.findByText('New card'));
    expect(screen.getByTestId('where')).toHaveTextContent('/cards/new?project=TOY');
  });
});

describe('Ask the CEO from the command palette', () => {
  const ceoChatOk = (threadId = U(42)) =>
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/ceo/chat' && init?.method === 'POST') return json({ threadId });
      if (String(url).startsWith('/api/search/cards'))
        return json({
          cards: [
            {
              id: U(7),
              ref: 'TOY-7',
              title: 'Autosave drafts',
              status: 'queued',
              projectKey: 'TOY',
              projectName: 'Toy',
            },
          ],
        });
      return json({});
    });
  const open = async () => {
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    return screen.findByRole('combobox');
  };
  const state = () => JSON.parse(screen.getByTestId('where-state').textContent ?? 'null');
  const asked = () =>
    fetchMock.mock.calls.filter(([u, i]) => String(u) === '/api/ceo/chat' && i?.method === 'POST').length;

  it('typed text makes "Ask Ada: <text>" the first result, selected, above the matching page', async () => {
    const user = userEvent.setup();
    setup({ name: 'Ada' });
    const input = await open();
    await user.type(input, 'board');
    await waitFor(() => expect(screen.getAllByRole('option')[0]).toHaveTextContent('Ask Ada: board'));
    const opts = screen.getAllByRole('option');
    expect(opts[0]).toHaveAttribute('aria-selected', 'true');
    expect(opts.slice(1).some((o) => o.textContent?.startsWith('Board'))).toBe(true);
  });

  it('a question that matches nothing shows Ask Ada instead of only "Nothing matches"', async () => {
    const user = userEvent.setup();
    setup({ name: 'Ada' });
    const input = await open();
    await user.type(input, 'zzqx why is it slow?');
    expect(await screen.findByRole('option', { name: 'Ask Ada: zzqx why is it slow?' })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByText('Nothing matches.')).not.toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });

  it('Enter opens the CEO chat with the typed text prefilled (not sent) and closes the palette', async () => {
    ceoChatOk();
    const user = userEvent.setup();
    setup({ name: 'Ada' });
    const input = await open();
    await user.type(input, 'what is blocked today?');
    await waitFor(() => expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/ceo-chat/${U(42)}`));
    expect(state()).toEqual({ ceoPrefill: 'what is blocked today?' });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(asked()).toBe(1);
  });

  it('a click does the same and keeps the text exact: inner spaces, punctuation, non-ASCII and long text', async () => {
    ceoChatOk();
    const user = userEvent.setup();
    setup({ name: 'Ada' });
    const input = await open();
    const text = `Ça  va? Größe — 東京, 3 × 4! ${'x'.repeat(3000)}`;
    fireEvent.change(input, { target: { value: `  ${text}  ` } });
    await user.click(await screen.findByRole('option', { name: /^Ask Ada: / }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/ceo-chat/${U(42)}`));
    expect(state().ceoPrefill).toBe(text);
    expect(state().ceoPrefill).toHaveLength(text.length);
  });

  it('shows no Ask item for an empty or blank box', async () => {
    const user = userEvent.setup();
    setup({ name: 'Ada' });
    const input = await open();
    await screen.findByText('Marlowe');
    expect(screen.queryByRole('option', { name: /^Ask Ada/ })).not.toBeInTheDocument();
    await user.type(input, '   ');
    expect(screen.queryByRole('option', { name: /^Ask Ada/ })).not.toBeInTheDocument();
  });

  it('shows no Ask item without a CEO to ask (not the Owner, or no live CEO)', async () => {
    const user = userEvent.setup();
    setup();
    const input = await open();
    await user.type(input, 'workst');
    await screen.findByRole('option', { name: /^Computers/ });
    expect(screen.queryByRole('option', { name: /^Ask / })).not.toBeInTheDocument();
  });

  it("uses the organization's CEO name", async () => {
    const user = userEvent.setup();
    setup({ name: 'Margo' });
    const input = await open();
    await user.type(input, 'hi');
    expect(await screen.findByRole('option', { name: 'Ask Margo: hi' })).toBeInTheDocument();
  });

  it('card results stay below Ask and still open with the arrow keys', async () => {
    ceoChatOk();
    const user = userEvent.setup();
    setup({ name: 'Ada' });
    const input = await open();
    await user.type(input, 'autosave');
    await screen.findByText('Autosave drafts');
    const opts = screen.getAllByRole('option');
    expect(opts[0]).toHaveTextContent('Ask Ada: autosave');
    expect(opts[1]).toHaveTextContent('Autosave drafts');
    await user.keyboard('{ArrowDown}{Enter}');
    expect(screen.getByTestId('where')).toHaveTextContent('/cards/TOY-7');
    expect(asked()).toBe(0);
  });

  it('keeps the palette open with an alert when the chat cannot be opened', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url) === '/api/ceo/chat')
        return new Response(JSON.stringify({ error: 'boom' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      return json({});
    });
    const user = userEvent.setup();
    setup({ name: 'Ada' });
    const input = await open();
    await user.type(input, 'hello');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the chat with Ada');
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/$/);
  });
});
