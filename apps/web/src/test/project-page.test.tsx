import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyAddressRow } from '../components/copy-address/CopyAddress.tsx';
import { Board } from '../pages/Board.tsx';
import { ProjectAlias } from '../pages/project/ProjectAlias.tsx';
import { ProjectOverview } from '../pages/project/ProjectOverview.tsx';
import { ProjectStack } from '../pages/project/ProjectStack.tsx';
import { ProjectWhereItRuns } from '../pages/project/ProjectWhereItRuns.tsx';

afterEach(() => vi.unstubAllGlobals());

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const ORG = '0192f3a0-0000-7000-8000-0000000000a1';

const project = {
  id: PROJECT,
  orgId: ORG,
  key: 'TOY',
  name: 'Toy',
  workflowKey: 'code',
  rank: 1,
  branchPrefix: 'aom/',
  workingBranch: 'main',
  subCategories: [],
  vaultFolder: null,
  architecturalGlobs: [],
  e2eGlobs: [],
  status: 'active',
  createdAt: '2026-10-01T10:00:00.000Z',
  myRole: 'owner',
};

const card = (n: number, stage: string) => ({
  id: `0192f3a0-0000-7000-8000-00000000010${n}`,
  ref: `TOY-${n}`,
  title: `Card ${n}`,
  stage,
  status: 'queued',
  reworkRound: 0,
  cardType: 'feature',
  assignee: null,
  updatedAt: '2026-12-01T10:00:00.000Z',
  queuedAt: null,
  riskTier: null,
  blocked: false,
  priority: 5,
});

const WS = '0192f3a0-0000-7000-8000-0000000000b1';
const REPO = '0192f3a0-0000-7000-8000-0000000000c1';
const DESK = '0192f3a0-0000-7000-8000-0000000000d1';

/** A project with one GitHub repository on Sam’s PC, a commit name and a tool asked about on the Desk. */
const STACKED = {
  detail: {
    project,
    members: [],
    repos: [
      {
        id: REPO,
        projectId: PROJECT,
        name: 'web',
        remoteUrl: 'https://github.com/paw/web.git',
        remoteUrlNormalized: 'github.com/paw/web',
        workingBranch: 'main',
        removedAt: null,
        accessMethod: null,
      },
    ],
    environments: [
      {
        workstationId: WS,
        workstationName: 'Sam’s PC',
        state: 'needs_access',
        summary: null,
        updatedAt: '2026-12-01T10:00:00.000Z',
        report: {
          state: 'needs_access',
          stacks: [{ id: 'node', name: 'Node', repo: 'web' }],
          tools: [
            { stack: 'node', tool: 'node', status: 'ok', version: '22' },
            { stack: 'node', tool: 'pnpm', status: 'needs_access' },
          ],
          summary: 'pnpm needs your approval',
        },
      },
    ],
  },
  commitAs: { commitAs: { name: 'Sam Okafor', email: 'sam@example.com' }, clones: [] },
  tools: {
    policy: 'ask',
    canChange: true,
    computers: [],
    waiting: [{ deskItemId: DESK, title: 'Install pnpm?', label: 'pnpm', onList: true }],
  },
};

function stub(
  opts: {
    canEdit?: boolean;
    cards?: boolean;
    runs?: unknown[];
    detail?: unknown;
    commitAs?: unknown;
    tools?: unknown;
  } = {},
) {
  const board = {
    projectId: PROJECT,
    workflowKey: 'code',
    columns: [
      { name: 'Spec', cards: opts.cards === false ? [] : [card(1, 'spec'), card(2, 'spec')] },
      { name: 'Done', cards: [] },
    ],
  };
  const body = (url: string): unknown => {
    if (opts.detail && url === `/api/projects/${PROJECT}`) return opts.detail;
    if (opts.commitAs && url.endsWith('/commit-as')) return opts.commitAs;
    if (opts.tools && url === '/api/tools') return opts.tools;
    if (url.startsWith('/api/auth/me'))
      return {
        user: { id: 'u1' },
        orgs: [{ id: ORG, name: 'Org', status: 'active', role: 'member' }],
        activeOrg: { id: ORG, name: 'Org', status: 'active', role: 'member', features: {} },
      };
    if (url === '/api/projects') return { projects: [project] };
    if (url.startsWith('/api/board')) return board;
    if (url.startsWith('/api/runs')) return { environments: opts.runs ?? [] };
    if (url.endsWith('/delivery/setup')) return { canEdit: opts.canEdit ?? true };
    if (url.endsWith('/phases')) return { phases: [] };
    if (url.endsWith('/copy-addresses')) return [];
    if (url.startsWith('/api/desk')) return { items: [], counts: {} };
    if (url.startsWith('/api/shifts')) return { shifts: [] };
    if (url.startsWith('/api/interests'))
      return { interests: [], quietCap: 0, deliveredToday: 0, canSetCap: false };
    return {};
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => new Response(JSON.stringify(body(url)), { status: 200 })),
  );
}

function Where() {
  const l = useLocation();
  return <span data-testid="where">{`${l.pathname}${l.search}`}</span>;
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/p/:projectKey" element={<ProjectOverview />} />
          <Route path="/p/:projectKey/board" element={<Board />} />
          <Route path="/p/:projectKey/stack" element={<ProjectStack />} />
          <Route path="/p/:projectKey/where-it-runs" element={<ProjectWhereItRuns />} />
          <Route path="/p/:projectKey/setup" element={<ProjectAlias to="stack" />} />
          <Route path="/project/:projectKey/:tab" element={<ProjectAlias />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const LABELS = ['Overview', 'Board', 'Stack and tools', 'Where it runs'];

describe('the project page tabs', () => {
  it.each([
    ['/p/TOY', 'Overview'],
    ['/p/TOY/board', 'Board'],
    ['/p/TOY/stack', 'Stack and tools'],
    ['/p/TOY/where-it-runs', 'Where it runs'],
  ])('%s shows the four tabs in order with %s selected', async (path, selected) => {
    stub();
    renderAt(path);
    const list = await screen.findByRole('tablist', { name: 'Project sections' });
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(LABELS);
    expect(within(list).getByRole('tab', { name: selected })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('project-more')).toBeInTheDocument();
  });

  it('a click opens the tab at its own address', async () => {
    stub();
    renderAt('/p/TOY');
    await userEvent.click(await screen.findByTestId('project-tab-where-it-runs'));
    expect(screen.getByTestId('where')).toHaveTextContent('/p/TOY/where-it-runs');
    await userEvent.click(screen.getByTestId('project-tab-stack'));
    expect(screen.getByTestId('where')).toHaveTextContent('/p/TOY/stack');
  });

  it("the design's addresses lead to the tabs", async () => {
    stub();
    renderAt('/project/TOY/env');
    expect(await screen.findByTestId('project-tab-where-it-runs')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('where')).toHaveTextContent('/p/TOY/where-it-runs');
  });

  it('an unknown key shows the missing project', async () => {
    stub();
    renderAt('/p/NOPE/stack');
    expect(await screen.findByTestId('project-missing')).toHaveTextContent('No project with the key NOPE');
  });

  it('the board tab shows the same cards and no starter frame', async () => {
    stub();
    renderAt('/p/TOY/board');
    expect(await screen.findByText('Card 1')).toBeInTheDocument();
    expect(screen.getByText('Card 2')).toBeInTheDocument();
    expect(screen.queryByTestId('copy-address-frame')).toBeNull();
  });

  it('the board tab: an empty column says Nothing here yet, and the header has the key chip', async () => {
    stub();
    renderAt('/p/TOY/board');
    expect(await screen.findByText('Card 1')).toBeInTheDocument();
    const done = screen.getByTestId('column-Done');
    if (done.getAttribute('data-folded') === 'true') await userEvent.click(done);
    expect(screen.getByText('Nothing here yet')).toBeInTheDocument();
    expect(screen.queryByText('No cards')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Toy' }).parentElement).toHaveTextContent('TOY');
  });
});

describe('Overview', () => {
  it('shows progress, working now, needs you and next up', async () => {
    stub();
    renderAt('/p/TOY');
    expect(await screen.findByTestId('overview-progress')).toHaveTextContent(
      '2 cards planned · first one in spec',
    );
    expect(screen.getByTestId('overview-working')).toHaveTextContent('Nobody is working on it right now.');
    expect(screen.getByTestId('overview-needs-you')).toHaveTextContent('Open Desk');
    expect(screen.getByTestId('overview-next-up')).toHaveTextContent('TOY-1');
  });

  it('a project with no cards shows the empty state', async () => {
    stub({ cards: false });
    renderAt('/p/TOY');
    expect(await screen.findByText('No cards yet')).toBeInTheDocument();
  });
});

describe('Stack and tools', () => {
  it('with no detected stack shows the empty state', async () => {
    stub();
    renderAt('/p/TOY/stack');
    expect(await screen.findByTestId('stack-built-with')).toBeInTheDocument();
    expect(screen.getByTestId('stack-built-with-state')).toHaveAttribute('data-state', 'unknown');
    expect(screen.getByText('Not known yet')).toBeInTheDocument();
    expect(screen.queryByTestId('stack-ask-ada')).toBeNull();
  });

  it('Code shows Repository, Access, Commits as and Main branch in the drawn order', async () => {
    stub(STACKED);
    renderAt('/p/TOY/stack');
    const block = await screen.findByTestId(`stack-code-${REPO}`);
    const terms = within(block)
      .getAllByRole('term')
      .map((t) => t.textContent);
    expect(terms).toEqual(['Repository', 'Access', 'Commits as', 'Main branch']);
    expect(block).toHaveTextContent('github.com/paw/web');
    expect(block).toHaveTextContent('GitHub sign-in on Sam’s PC. No keys.');
    expect(block).toHaveTextContent('Sam Okafor');
  });

  it('a tool asked about on the Desk is waiting for you, and Decide opens that Desk item', async () => {
    stub(STACKED);
    renderAt('/p/TOY/stack');
    const decide = await screen.findByTestId('stack-decide-pnpm');
    expect(decide).toHaveTextContent('Decide');
    expect(decide).toHaveAttribute('href', `/desk/${DESK}`);
    expect(screen.getByTestId(`stack-tools-${WS}`)).toHaveTextContent('Waiting for you');
    expect(screen.getByTestId(`stack-tools-${WS}`)).toHaveTextContent('Installed');
  });

  it('with no commit name, Commits as is Not set', async () => {
    stub({ ...STACKED, commitAs: { commitAs: null, clones: [] } });
    renderAt('/p/TOY/stack');
    expect(await screen.findByTestId(`stack-code-${REPO}`)).toHaveTextContent(/Commits as\s*Not set/);
  });
});

describe('Where it runs', () => {
  const HOSTING = /host|domain|server|ssh|sign[ -]?in|password|key/i;

  it('never live: the drawn words, and nothing asks about hosting', async () => {
    stub();
    renderAt('/p/TOY/where-it-runs');
    const live = await screen.findByTestId('where-live-site');
    expect(live).toHaveTextContent('The team offers hosting choices with costs when version 1 is ready.');
    expect(screen.getByTestId('where-test-site')).toHaveTextContent(
      'A shared address for people you invite. Not set up yet.',
    );
    expect(screen.getByTestId('where-copies')).toHaveTextContent('Test copies');
    expect(screen.getByTestId('where-not-yet')).toHaveTextContent('You do not need to decide hosting today.');
    expect(screen.queryByTestId('where-hosting')).toBeNull();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
    const panel = screen.getByRole('tabpanel');
    const text = (panel.textContent ?? '')
      .replace('You do not need to decide hosting today.', '')
      .replace('offers hosting choices', '');
    expect(text).not.toMatch(HOSTING);
  });

  it('the hosting step shows only after Go live, and Not now hides it', async () => {
    stub();
    renderAt('/p/TOY/where-it-runs');
    await userEvent.click(await screen.findByTestId('go-live'));
    expect(screen.getByTestId('where-hosting')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('step=go-live');
    await userEvent.click(screen.getByTestId('go-live-not-now'));
    expect(screen.queryByTestId('where-hosting')).toBeNull();
  });

  it('someone who may not change environments has no Go live', async () => {
    stub({ canEdit: false });
    renderAt('/p/TOY/where-it-runs?step=go-live');
    await screen.findByTestId('where-not-yet');
    expect(screen.queryByTestId('go-live')).toBeNull();
    expect(screen.queryByTestId('where-hosting')).toBeNull();
  });
});

describe('on a phone (p-07)', () => {
  it('keeps the header, the four tabs and More, and the overview blocks in order', async () => {
    const before = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: /max-width:\s*767/.test(query),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    stub();
    renderAt('/p/TOY');
    const progress = await screen.findByTestId('overview-progress');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(LABELS);
    expect(screen.getByTestId('project-more')).toBeInTheDocument();
    expect(screen.getByTestId('project-new-card')).toHaveTextContent('New card');
    const order = [
      progress,
      screen.getByTestId('overview-working'),
      screen.getByTestId('overview-needs-you'),
      screen.getByTestId('overview-next-up'),
    ];
    for (let i = 1; i < order.length; i++)
      expect(order[i - 1]?.compareDocumentPosition(order[i] as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    window.matchMedia = before;
  });
});

describe('CopyAddressRow', () => {
  const addr = {
    id: 'a1',
    projectId: PROJECT,
    kind: 'card' as const,
    card: { id: 'c1', ref: 'TOY-1' },
    url: 'https://toy-1.pc.guildwise.run',
    host: 'toy-1.pc.guildwise.run',
    computerName: 'PC',
    failure: null,
    canRetry: false,
    updatedAt: '2026-12-17T10:00:00.000Z',
  };
  const wrap = (el: React.ReactElement) =>
    render(<QueryClientProvider client={new QueryClient()}>{el}</QueryClientProvider>);

  it('running: link and Copy; waiting: host only; empty: nothing', () => {
    const { unmount } = wrap(<CopyAddressRow address={{ ...addr, state: 'running' }} />);
    expect(screen.getByTestId('copy-address-link')).toHaveAttribute('href', addr.url);
    expect(screen.getByTestId('copy-address-copy')).toBeInTheDocument();
    unmount();
    const w = wrap(<CopyAddressRow address={{ ...addr, state: 'waiting' }} />);
    expect(screen.getByTestId('copy-address-host')).toHaveTextContent(addr.host);
    expect(screen.queryByTestId('copy-address-link')).toBeNull();
    w.unmount();
    wrap(<CopyAddressRow address={{ ...addr, state: 'empty' }} />);
    expect(screen.queryByTestId('copy-address-row')).toBeNull();
  });

  it('failed: the reason', () => {
    wrap(<CopyAddressRow address={{ ...addr, state: 'failed' }} />);
    expect(screen.getByTestId('copy-address-row')).toHaveAttribute('data-state', 'failed');
  });
});

describe('Stack and tools: the CEO by its configured name', () => {
  it('the Owner asks the CEO by name to change the stack', async () => {
    stub(STACKED);
    const base = fetch as unknown as (url: string) => Promise<Response>;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/auth/me'))
          return new Response(
            JSON.stringify({
              user: { id: 'u1' },
              orgs: [{ id: ORG, name: 'Org', status: 'active', role: 'owner' }],
              activeOrg: {
                id: ORG,
                name: 'Org',
                status: 'active',
                role: 'owner',
                features: {},
                ceoName: 'Morgana',
              },
            }),
            { status: 200 },
          );
        if (url.startsWith('/api/ceo/status'))
          return new Response(
            JSON.stringify({ hired: true, state: 'active', agent: { id: 'c1', name: 'Morgana' } }),
            { status: 200 },
          );
        return base(url);
      }),
    );
    renderAt('/p/TOY/stack');
    expect(await screen.findByTestId('stack-ask-ada')).toHaveTextContent('Ask Morgana to change it');
  });
});
