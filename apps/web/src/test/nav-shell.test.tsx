import * as Tooltip from '@radix-ui/react-tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildNav, isActive } from '../components/shell/nav-config.ts';
import { SidebarBody } from '../components/shell/Sidebar.tsx';
import { navIdForPath } from '../lib/videos.ts';

const U = '0192f3a0-0000-7000-8000-000000000001';
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

const full = (canManage: boolean, extra: Partial<Parameters<typeof buildNav>[0]> = {}) =>
  buildNav({ projectKey: 'P', hasResearch: true, hasEnvironments: true, canManage, ...extra });

describe('the navigation model', () => {
  it('has Home, Desk, Projects, Team, then Business: Journeys, Apps & forms, and Settings at the foot', () => {
    const { sections, footer } = full(true);
    expect(sections.map((s) => s.label)).toEqual(['Main', 'Business']);
    expect(sections[0]?.showLabel).toBe(false);
    expect(sections.flatMap((s) => s.items).map((e) => [e.id, e.label])).toEqual([
      ['home', 'Home'],
      ['desk', 'Desk'],
      ['projects', 'Projects'],
      ['agents', 'Team'],
      ['journeys', 'Journeys'],
      ['forms', 'Apps & forms'],
    ]);
    expect(footer.map((e) => e.id)).toEqual(['settings']);
  });

  it('is the same main menu for every role', () => {
    const ids = (canManage: boolean) => {
      const n = full(canManage);
      return [...n.sections.flatMap((s) => s.items), ...n.footer].map((e) => e.id);
    };
    expect(ids(false)).toEqual(ids(true));
  });

  it('keeps every other page in `moved`, with the old gating: Members have no Intake, CEO, Tools, Costs or Vaults', () => {
    const owner = full(true).moved.map((e) => e.id);
    expect(owner).toEqual([
      'board',
      'backlog',
      'environments',
      'research',
      'intake',
      'discovery',
      'boardroom',
      'schedules',
      'workstations',
      'org-chart',
      'ceo',
      'org',
      'releases',
      'integrations',
      'tools',
      'metrics',
      'costs',
      'organization',
      'interests',
      'ledger',
      'documents',
      'vaults',
      'capabilities',
      'help',
    ]);
    const member = full(false).moved.map((e) => e.id);
    expect(owner.filter((id) => !member.includes(id))).toEqual(['intake', 'ceo', 'tools', 'costs', 'vaults']);
    expect(
      full(true, { features: { interests: false, integrations: false } }).moved.map((e) => e.id),
    ).not.toEqual(expect.arrayContaining(['interests']));
    expect(full(true, { business: true }).moved.map((e) => e.id)).not.toEqual(
      expect.arrayContaining(['environments']),
    );
  });

  it('calls Workstations Computers and keeps the old names as aliases', () => {
    const { sections, moved } = full(true);
    const all = [...sections.flatMap((s) => s.items), ...moved];
    expect(all.find((e) => e.id === 'workstations')).toMatchObject({
      label: 'Computers',
      aliases: ['Workstations'],
    });
    expect(all.find((e) => e.id === 'agents')?.aliases).toContain('Agents');
    expect(all.find((e) => e.id === 'forms')?.aliases).toContain('Forms');
  });

  it.each([
    ['/', 'home'],
    ['/desk', 'desk'],
    ['/projects', 'projects'],
    ['/p/P/board', 'projects'],
    ['/p/P/backlog', 'projects'],
    ['/cards/P-1', 'projects'],
    ['/agents', 'agents'],
    ['/team', 'agents'],
    ['/hr', 'agents'],
    ['/journeys/x', 'journeys'],
    ['/forms/x', 'forms'],
    ['/settings', 'settings'],
    ['/settings/org', 'settings'],
    ['/settings/vaults', 'settings'],
    ['/settings/computers', 'settings'],
    ['/settings/computers/x/integrations', 'settings'],
    ['/metrics', 'settings'],
    ['/help', 'settings'],
    ['/delivery/releases', 'settings'],
  ])('lights up the right entry on %s', (path, id) => {
    const { sections, footer } = full(true);
    const lit = [...sections.flatMap((s) => s.items), ...footer]
      .filter((e) => isActive(e, path))
      .map((e) => e.id);
    expect(lit).toEqual([id]);
  });

  it('still maps every former sidebar page to its own section (videos)', () => {
    expect(navIdForPath('/settings/computers')).toBe('workstations');
    expect(navIdForPath('/settings/computers/x/integrations')).toBe('integrations');
    expect(navIdForPath('/p/X/backlog')).toBe('backlog');
    expect(navIdForPath('/p/X/board')).toBe('board');
    expect(navIdForPath('/settings/vaults')).toBe('vaults');
    expect(navIdForPath('/settings')).toBe('settings');
    expect(navIdForPath('/agents')).toBe('agents');
    expect(navIdForPath('/')).toBe('home');
  });
});

// ---------------------------------------------------------------- the sidebar and its health line

type Reply = unknown | 'pending' | 'fail';
function stub(setup: Reply, workstations: Reply) {
  const reply = (r: Reply, body: () => unknown) =>
    r === 'pending'
      ? new Promise<Response>(() => {})
      : r === 'fail'
        ? json({ error: 'x' }, 500)
        : json(body());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/me')
        return json({ user: { id: U }, activeOrg: { id: U, role: 'owner', features: {} } });
      if (url === '/api/setup-checklist') return reply(setup, () => setup);
      if (url === '/api/workstations') return reply(workstations, () => ({ workstations }));
      return json({});
    }),
  );
}
afterEach(() => vi.unstubAllGlobals());

function sidebar(
  opts: { collapsed?: boolean; holds?: number; path?: string; canCreateProject?: boolean } = {},
) {
  const nav = full(true);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[opts.path ?? '/']}>
        <Tooltip.Provider>
          <SidebarBody
            sections={nav.sections}
            footer={nav.footer}
            collapsed={opts.collapsed ?? false}
            counts={{ open: 2, blocking: 0 }}
            holds={opts.holds}
            project={null}
            canCreateProject={opts.canCreateProject ?? true}
            user={{ name: 'U', email: 'u@example.test', roleLabel: 'Owner' }}
            onSignOut={() => undefined}
            onSearch={() => undefined}
          />
        </Tooltip.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const hub = (allRequiredDone: boolean) => ({
  steps: [],
  doneCount: allRequiredDone ? 4 : 0,
  requiredCount: 4,
  allRequiredDone,
  resumeAt: allRequiredDone ? null : 'computer',
  landOnStart: false,
});
const done = {
  steps: [{ id: 'project', done: true }],
  doneCount: 1,
  dismissed: false,
  complete: true,
  hub: hub(true),
};
const open = {
  steps: [{ id: 'project', done: false }],
  doneCount: 0,
  dismissed: false,
  complete: false,
  hub: hub(false),
};
const offlineSince = new Date(Date.now() - 30 * 60_000).toISOString();

describe('the sidebar', () => {
  it('lists exactly the main menu with its words, the health line and Settings, and no Workstations box', async () => {
    stub(done, []);
    sidebar();
    const main = screen.getByRole('navigation', { name: 'Main' });
    expect(
      within(main)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Home', 'Desk2', 'Projects', 'Team', 'Journeys', 'Apps & forms']);
    expect(within(main).getByRole('heading', { name: 'Business' })).not.toHaveClass('sr-only');
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');
    expect(screen.getByTestId('health-line')).toBeInTheDocument();
    for (const gone of ['nav-workstations', 'workstations-badge', 'nav-releases', 'setup-widget'])
      expect(screen.queryByTestId(gone)).toBeNull();
    expect(screen.getByTestId('sidebar-search')).toHaveTextContent('Ask Ada or search');
    expect(screen.getByTestId('sidebar-create')).toHaveAttribute('href', '/new');
  });

  it('offers a member New card instead of New project', () => {
    stub(done, []);
    sidebar({ canCreateProject: false });
    expect(screen.getByTestId('sidebar-create')).toHaveAttribute('href', '/cards/new');
    expect(screen.getByTestId('sidebar-create')).toHaveAccessibleName('New card');
  });

  it('the collapsed rail shows the same entries as icons, the labels kept for tooltips and screen readers', () => {
    stub(done, []);
    sidebar({ collapsed: true });
    const main = screen.getByRole('navigation', { name: 'Main' });
    const links = within(main).getAllByRole('link');
    expect(links.map((a) => a.querySelector('.sr-only')?.textContent)).toEqual([
      'Home',
      'Desk',
      'Projects',
      'Team',
      'Journeys',
      'Apps & forms',
    ]);
    for (const a of links) expect(a).toHaveAttribute('data-state'); // the Radix tooltip trigger
  });

  it('highlights Settings on a page that moved there, and Projects on a project page', () => {
    stub(done, []);
    const v = sidebar({ path: '/settings/computers' });
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    v.unmount();
    sidebar({ path: '/p/P/backlog' });
    expect(screen.getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Settings' })).not.toHaveAttribute('aria-current');
  });
});

describe('the health line', () => {
  const state = () => screen.getByTestId('health-line').getAttribute('data-state');

  it('says Checking… while its data loads', async () => {
    stub('pending', 'pending');
    sidebar();
    await waitFor(() => expect(screen.getByTestId('health-line')).toHaveTextContent('Checking…'));
    expect(state()).toBe('loading');
  });

  it('says Could not check when a fetch fails, and the navigation still works', async () => {
    stub(done, 'fail');
    sidebar();
    await waitFor(() => expect(state()).toBe('failed'));
    expect(screen.getByTestId('health-line')).toHaveTextContent('Could not check');
    expect(screen.getByTestId('health-line')).toHaveAttribute('href', '/settings');
    expect(screen.getByRole('link', { name: 'Team' })).toHaveAttribute('href', '/team');
  });

  it('counts offline computers and holds as things to check, and links to Computers', async () => {
    stub(done, [{ id: U, status: 'active', connected: false, lastSeenAt: offlineSince }]);
    sidebar({ holds: 2 });
    await waitFor(() => expect(state()).toBe('check'));
    const line = screen.getByTestId('health-line');
    expect(line).toHaveTextContent('3 things to check');
    expect(line).toHaveAttribute('href', '/settings');
    expect(line).toHaveAttribute('title', 'Computers: 1 offline, 2 waiting for your approval');
  });

  it('says 1 thing to check for a single hold', async () => {
    stub(done, []);
    sidebar({ holds: 1 });
    await waitFor(() => expect(screen.getByTestId('health-line')).toHaveTextContent('1 thing to check'));
  });

  it('says Setup not finished and opens the setup page', async () => {
    stub(open, []);
    sidebar();
    await waitFor(() => expect(state()).toBe('setup'));
    expect(screen.getByTestId('health-line')).toHaveTextContent('Setup not finished');
    expect(screen.getByTestId('health-line')).toHaveAttribute('href', '/start');
  });

  it('says Everything is running otherwise', async () => {
    stub(done, [{ id: U, status: 'active', connected: true, lastSeenAt: offlineSince }]);
    sidebar();
    await waitFor(() => expect(state()).toBe('ok'));
    expect(screen.getByTestId('health-line')).toHaveTextContent('Everything is running');
  });
});
