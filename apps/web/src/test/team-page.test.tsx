import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leastBusyComputer } from '../components/team/defaults.ts';
import { Team } from '../pages/Team.tsx';
import { fakeAiCapacity } from './ai-capacity-fake.ts';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const USER = ID(1);
const WS1 = ID(10);
const WS2 = ID(11);
const PROJ = ID(70);
// A fixed local clock (Thu 15 Oct 2026, no DST change near it): the page must not depend on when the test runs.
const at = (h: number, m: number) => new Date(2026, 9, 15, h, m, 0, 0).getTime();
const NOW = at(12, 0);
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const account = (usage: 'ok' | 'limited' = 'ok', until?: string) => ({
  key: 'main',
  main: true,
  source: 'config_dir',
  email: 'a@x.test',
  plan: 'claude_max',
  login: 'ok',
  usage,
  ...(until ? { limitedUntil: until } : {}),
});
const station = (
  id: string,
  name: string,
  usage: 'ok' | 'limited' = 'ok',
  until?: string,
  accounts = true,
) => ({
  id,
  userId: USER,
  name,
  platform: 'linux',
  hostname: 'h',
  runnerVersion: '1',
  status: 'active',
  connected: true,
  lastSeenAt: null,
  runtimes: accounts
    ? [
        {
          id: 'claude-code',
          version: '1',
          available: true,
          capabilities: ['shell'],
          sandbox: 'enforced',
          accounts: [account(usage, until)],
        },
      ]
    : [],
  repos: [],
  pairedAt: new Date(0).toISOString(),
  shifts: { running: 0, limit: null },
});

const agent = (
  n: number,
  name: string,
  roleKey: string,
  over: Record<string, unknown> = {},
  blockedOn: unknown[] = [],
) => ({
  agent: {
    id: ID(100 + n),
    orgId: USER,
    hiredForProjectId: null,
    allowedProjectIds: [PROJ],
    focusProjectIds: [],
    hiredByUserId: USER,
    managerUserId: USER,
    workstationId: WS1,
    workstationState: 'connected',
    name,
    roleKey,
    roleVersion: 1,
    seniority: 'junior',
    runtime: 'claude-code',
    model: 'm',
    effort: null,
    skills: [],
    permissions: {},
    capacity: 1,
    isDevops: false,
    status: 'active',
    hiredAt: new Date(0).toISOString(),
    retiredAt: null,
    lastShiftEndedAt: null,
    activeCards: [],
    ...over,
  },
  hiredByName: 'Olga',
  blockedOn,
  stats: {
    agentId: ID(100 + n),
    windowDays: 30,
    from: new Date(0).toISOString(),
    to: new Date(0).toISOString(),
    cardsTouched: 0,
    cardsDone: { value: 0, team: 0 },
    blockedRate: { value: 0, team: 0 },
    reworkRate: { value: 0, team: 0 },
    bugsEscaped: { value: null, team: null },
    utilisation: { value: 0, team: 0 },
    tokensPerCard: { value: 0, team: 0 },
    doneByDay: [],
  },
  quality: {
    reviewScoreAvg: null,
    reviewCount: 0,
    reworkByReason: [],
    reworkRoundsPerCard: { avg: null, max: 0, cardsWithThreeOrMore: 0 },
    bugsEscaped: 0,
    criteriaMissed: 0,
    testCoverage: { cardsWithTests: 0, cardsMeasured: 0, rate: null },
  },
});

const shift = (agentN: number, cardRef: string | null, startedMsAgo: number) => ({
  id: ID(500 + agentN),
  agentId: ID(100 + agentN),
  workstationId: WS1,
  cardId: cardRef ? ID(600 + agentN) : null,
  cardRef,
  kind: 'card',
  stage: 'build',
  status: 'running',
  outcome: null,
  reportOutcome: null,
  runtime: 'claude-code',
  model: 'm',
  overflow: false,
  startedAt: iso(startedMsAgo),
  endedAt: null,
  durationMs: null,
  tokensInput: null,
  tokensOutput: null,
  tokensCacheRead: null,
  tokensCacheWrite: null,
  progressTail: [],
});

const roleDef = (key: string, name: string, levels: string[] = ['junior', 'senior']) => ({
  definition: {
    key,
    name,
    purpose: `${name} does the work. And more.`,
    seniorityLevels: levels,
    defaultModel: { runtime: 'claude-code', model: 'sonnet', effort: 'medium' },
  },
  orgId: null,
  status: 'active',
  extensions: null,
});

const deskItem = (subkind: string, over: Record<string, unknown> = {}) => ({
  id: ID(900),
  kind: subkind === 'tester_bottleneck' ? 'alert' : 'approval',
  subkind,
  status: 'open',
  routedTo: 'manager',
  title: 'title',
  body: 'Reason one.\n\nConfidence 80%.',
  doing: '',
  options: [],
  recommendation: null,
  blocking: false,
  pinned: false,
  urgent: false,
  affectedCardIds: [],
  affectedCount: 0,
  askedBy: { kind: 'system', agentId: null, agentName: null, role: null },
  card: null,
  projectId: PROJ,
  dedupEntries: [],
  answer: null,
  answerOption: null,
  answeredAt: null,
  answeredByName: null,
  decisionPolicy: null,
  ...over,
});

let hrAgents: unknown[] = [];
let shifts: unknown[] = [];
let stations: unknown[] = [];
let deskItems: unknown[] = [];
let deskFails = false;
let boardFails = false;
let hirePost: { status: number; body: unknown } = { status: 201, body: {} };
let hired: Record<string, unknown> | undefined;
let role = 'owner';
let projects: unknown[] = [];
const fetchMock = vi.fn();

const me = () => ({
  user: {
    id: USER,
    email: 'o@x.test',
    displayName: 'Olga',
    kind: 'user',
    twoFactorEnabled: false,
    status: 'active',
    createdAt: '2026-10-01T10:00:00.000Z',
    lastLoginAt: null,
  },
  account: { kind: 'user' },
  isAdmin: true,
  orgs: [{ id: USER, name: 'Olga org', role, status: 'active' }],
  activeOrg: {
    id: USER,
    name: 'Olga org',
    role,
    status: 'active',
    plan: 'founding',
    planName: 'Founding',
    features: {},
    banners: [],
  },
  guestIn: [],
  guestProjectIds: [],
  visibleProjectIds: [],
  pendingInvitations: 0,
  twoFactor: { enabled: false, required: false, setupRequired: false },
  mustChangePassword: false,
  features: { mockUi: false },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  hired = undefined;
  hrAgents = [];
  shifts = [];
  stations = [station(WS1, 'Olga PC')];
  deskItems = [];
  deskFails = false;
  boardFails = false;
  hirePost = { status: 201, body: {} };
  role = 'owner';
  projects = [{ id: PROJ, key: 'SHOP', name: 'Shop', orgId: USER, orgName: null }];
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0];
    if (path === '/api/workstations') return json({ workstations: stations });
    if (path === '/api/ai-capacity') return json(fakeAiCapacity(stations as never));
    if (path === '/api/hr/board') {
      if (boardFails) return json({ error: { code: 'boom', message: 'The board is down' } }, 500);
      return json({ windowDays: 30, agents: hrAgents, recommendations: [], roleUpdates: [] });
    }
    if (path === '/api/shifts') return json({ shifts });
    if (path === '/api/desk') {
      if (deskFails) return json({ error: { code: 'boom', message: 'no desk' } }, 500);
      return json({ items: deskItems, counts: { open: deskItems.length, blocking: 0, urgent: 0 } });
    }
    if (path === '/api/agents' && init?.method === 'POST') {
      hired = JSON.parse(String(init.body));
      return json(hirePost.body, hirePost.status);
    }
    if (path === '/api/agents/name-suggestions') return json({ names: ['Kestrel', 'Wren'] });
    if (path === '/api/agents') return json({ agents: [] });
    if (path === '/api/roles')
      return json({
        roles: [
          roleDef('ba', 'Business analyst'),
          roleDef('builder', 'Builder'),
          roleDef('tester', 'Tester'),
        ],
      });
    if (path === '/api/projects') return json({ projects });
    if (path === '/api/auth/me' || path === '/api/me') return json(me());
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const mount = (qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => {
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <Team />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
};

const fullTeam = () => [
  agent(0, 'Ada', 'ceo', { allowedProjectIds: null }),
  agent(1, 'Linus', 'builder'),
  agent(2, 'Barbara', 'tester'),
  agent(3, 'Margaret', 'ba'),
  agent(4, 'Atlas', 'devops', { isDevops: true, allowedProjectIds: null }),
];
const tile = (name: string) => screen.findByTestId(`team-tile-${name}`);
const activity = async (name: string) => within(await tile(name)).getByTestId('team-activity');

describe('Team grid', () => {
  it('shows one tile per agent, Ada first and DevOps last, with role, projects and activity', async () => {
    hrAgents = fullTeam();
    shifts = [shift(1, 'SHOP-44', 4 * 60_000), shift(0, null, 60_000)];
    mount();
    const grid = await screen.findByTestId('team-grid');
    const names = within(grid)
      .getAllByTestId(/^team-tile-/)
      .map((t) => t.getAttribute('data-testid'));
    expect(names).toEqual([
      'team-tile-Ada',
      'team-tile-Margaret',
      'team-tile-Linus',
      'team-tile-Barbara',
      'team-tile-Atlas',
    ]);
    const linus = await tile('Linus');
    expect(within(linus).getByText('Builder')).toBeTruthy();
    expect(within(linus).getByTestId('team-projects')).toHaveTextContent('SHOP');
    expect(within(linus).getByRole('link', { name: 'Linus' })).toHaveAttribute('href', `/agents#${ID(101)}`);
    expect(await activity('Linus')).toHaveTextContent('Building SHOP-44 · 4 min');
    expect(await activity('Ada')).toHaveTextContent('Planning the week');
    expect(within(await tile('Ada')).getByText('Chief of staff')).toBeTruthy();
    expect(within(await tile('Ada')).getByTestId('team-projects')).toHaveTextContent('Any project');
    expect(await activity('Barbara')).toHaveTextContent('Free');
  });

  it('words each state: waiting for a card, waiting on you, paused, offline, needs a computer', async () => {
    hrAgents = [
      agent(0, 'Ada', 'ceo'),
      agent(1, 'Linus', 'builder', { activeCards: [{ cardId: ID(1), ref: 'PAW-1', title: 't' }] }),
      agent(2, 'Barbara', 'tester', {}, [{ cardId: ID(2), ref: 'SHOP-41', title: 't' }]),
      agent(3, 'Margaret', 'ba', { pausedAt: iso(1000), pausedByCeo: true }),
      agent(4, 'Edsger', 'reviewer', { workstationState: 'offline' }),
      agent(5, 'Hopper', 'writer', { status: 'needs_rehome', workstationState: null }),
    ];
    mount();
    expect(await activity('Linus')).toHaveTextContent('Waiting for PAW-1');
    expect(await activity('Barbara')).toHaveTextContent('Waiting on you, SHOP-41');
    expect(await activity('Margaret')).toHaveTextContent('Paused by Ada');
    expect(await activity('Edsger')).toHaveTextContent('Computer offline');
    expect(await activity('Hopper')).toHaveTextContent('Needs a new computer');
  });

  it('switches a tile to working when a shift starts, with no reload', async () => {
    hrAgents = fullTeam();
    const qc = mount();
    expect(await activity('Barbara')).toHaveTextContent('Free');
    shifts = [shift(2, 'SHOP-37', 2 * 60_000)];
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['shifts'] });
    });
    await waitFor(async () => expect(await activity('Barbara')).toHaveTextContent('Testing SHOP-37 · 2 min'));
    shifts = [];
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['shifts'] });
    });
    await waitFor(async () => expect(await activity('Barbara')).toHaveTextContent('Free'));
  });

  it('shows the drawn empty state when there is only Ada and DevOps', async () => {
    hrAgents = [agent(0, 'Ada', 'ceo'), agent(4, 'Atlas', 'devops', { isDevops: true })];
    mount();
    const empty = await screen.findByTestId('team-empty');
    expect(empty).toHaveTextContent('So far it is you and Ada');
    expect(screen.getByRole('link', { name: 'Start a project' })).toHaveAttribute('href', '/projects');
    expect(screen.queryByTestId('team-grid')).toBeNull();
    expect(screen.queryByTestId('ada-suggestion')).toBeNull();
    expect(screen.queryByTestId('team-capacity')).toBeNull();
  });

  it('shows a loading state, then a failed state with a retry', async () => {
    boardFails = true;
    mount();
    expect(screen.getByRole('status')).toHaveTextContent('Loading the team');
    expect(await screen.findByText('The board is down')).toBeTruthy();
    boardFails = false;
    hrAgents = fullTeam();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('team-grid')).toBeTruthy();
  });

  it('keeps the old board one link away', async () => {
    hrAgents = fullTeam();
    mount();
    expect(await screen.findByRole('link', { name: 'Manage the team' })).toHaveAttribute('href', '/agents');
  });
});

describe("Ada's suggestion", () => {
  it('says nobody else yet, with the project name', async () => {
    hrAgents = fullTeam();
    mount();
    const ada = await screen.findByTestId('ada-suggestion');
    await waitFor(() => expect(ada).toHaveTextContent('Ada suggests: nobody else yet'));
    expect(ada).toHaveTextContent('This crew fits Shop. I will say when a card waits too long for someone.');
  });

  it('uses the plural line for several projects', async () => {
    hrAgents = fullTeam();
    projects = [...projects, { id: ID(71), key: 'PAW', name: 'Paw', orgId: USER, orgName: null }];
    mount();
    await waitFor(() =>
      expect(screen.getByTestId('ada-suggestion')).toHaveTextContent('This team fits your projects.'),
    );
  });

  it('suggests a second tester from the tester bottleneck and opens the sheet prefilled', async () => {
    hrAgents = fullTeam();
    deskItems = [deskItem('tester_bottleneck')];
    mount();
    const ada = await screen.findByTestId('ada-suggestion');
    await waitFor(() => expect(ada).toHaveTextContent('Ada suggests: a second tester'));
    expect(ada).toHaveTextContent('Cards are waiting for Barbara.');
    await userEvent.setup().click(within(ada).getByRole('button', { name: 'Hire a tester' }));
    const sheet = await screen.findByTestId('hire-sheet');
    await waitFor(() => expect(within(sheet).getByRole('radio', { name: 'Tester' })).toBeChecked());
    expect(within(sheet).getByRole('combobox', { name: 'Works on' })).toHaveValue(PROJ);
  });

  it("shows Ada's hire recommendation with a link to the Desk, and ignores other classes", async () => {
    hrAgents = fullTeam();
    deskItems = [
      deskItem('ceo_recommendation', {
        id: ID(901),
        title: 'Ada recommends: Hire a junior tester for SHOP',
        data: { actionClass: 'agent.fire', action: 'fire' },
      }),
      deskItem('ceo_recommendation', {
        id: ID(902),
        title: 'Ada recommends: Hire a junior tester for SHOP',
        data: { actionClass: 'agent.hire', action: 'hire' },
      }),
    ];
    mount();
    const ada = await screen.findByTestId('ada-suggestion');
    await waitFor(() => expect(ada).toHaveTextContent('Ada recommends: Hire a junior tester for SHOP'));
    expect(ada).toHaveTextContent('Reason one.');
    expect(ada).not.toHaveTextContent('Confidence');
    expect(within(ada).getByRole('link', { name: 'Open on the Desk' })).toHaveAttribute(
      'href',
      `/desk#desk-item-${ID(902)}`,
    );
  });

  it('says it could not load, with a retry', async () => {
    hrAgents = fullTeam();
    deskFails = true;
    mount();
    const ada = await screen.findByTestId('ada-suggestion');
    await waitFor(() => expect(ada).toHaveTextContent('Ada’s suggestion could not load.'));
    expect(within(ada).getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('Capacity', () => {
  const state = async () => (await screen.findByTestId('team-capacity-state')).textContent;

  it('shows seats busy and that the agents take turns', async () => {
    hrAgents = fullTeam();
    shifts = [shift(1, 'SHOP-44', 60_000), shift(2, 'SHOP-37', 60_000)];
    mount();
    const cap = await screen.findByTestId('team-capacity');
    await waitFor(() => expect(cap).toHaveTextContent('2 of 3 seats busy'));
    expect(cap).toHaveTextContent('AI PLAN CAPACITY');
    expect(cap).toHaveTextContent('4 agents take turns on 3 seats.');
    expect(within(cap).getByRole('link', { name: 'Add an AI account' })).toBeTruthy();
  });

  it('says there is room for more when the team is smaller than the plan', async () => {
    hrAgents = [agent(0, 'Ada', 'ceo'), agent(1, 'Linus', 'builder')];
    mount();
    const cap = await screen.findByTestId('team-capacity');
    await waitFor(() => expect(cap).toHaveTextContent('0 of 3 seats busy'));
    expect(cap).toHaveTextContent('Room for 2 more at once.');
  });

  it.each([
    ['23:59', at(23, 59), 'Fri 16 Oct 00:59'], // the reset falls tomorrow: the day is named
    ['00:00', at(0, 0), '01:00'],
    ['12:00', at(12, 0), '13:00'],
  ])('says it is at the limit, with the reset time (clock at %s)', async (_label, clock, shown) => {
    vi.setSystemTime(clock);
    hrAgents = fullTeam();
    stations = [station(WS1, 'Olga PC', 'limited', new Date(clock + 3_600_000).toISOString())];
    mount();
    const cap = await screen.findByTestId('team-capacity');
    await waitFor(() => expect(cap).toHaveTextContent('At the limit of your AI plan'));
    expect(cap).toHaveTextContent(`Work goes on by itself when it resets at ${shown}.`);
    expect(await state()).toBe('limited');
  });

  it('says it is at the limit without a time when none is known', async () => {
    hrAgents = fullTeam();
    stations = [station(WS1, 'Olga PC', 'limited')];
    mount();
    await waitFor(() =>
      expect(screen.getByTestId('team-capacity')).toHaveTextContent('Work goes on by itself when it resets.'),
    );
  });

  it('says to sign in when no AI account is connected', async () => {
    hrAgents = fullTeam();
    stations = [station(WS1, 'Olga PC', 'ok', undefined, false)];
    mount();
    const cap = await screen.findByTestId('team-capacity');
    await waitFor(() => expect(cap).toHaveTextContent('Sign in to your AI'));
    expect(within(cap).getByRole('link', { name: 'Do this' })).toBeTruthy();
  });
});

describe('Hire sheet', () => {
  const open = async () => {
    hrAgents = hrAgents.length ? hrAgents : fullTeam();
    mount();
    await userEvent.setup().click(await screen.findByTestId('team-hire'));
    const sheet = await screen.findByTestId('hire-sheet');
    await waitFor(() => expect(within(sheet).getByRole('textbox', { name: 'Name' })).toHaveValue('Kestrel'));
    return sheet;
  };

  it('opens with role, name and project only; model, effort and computer are under a closed more', async () => {
    const sheet = await open();
    expect(within(sheet).getByRole('radio', { name: 'Business analyst' })).toBeTruthy();
    expect(within(sheet).getByRole('combobox', { name: 'Works on' })).toHaveValue(PROJ);
    const more = within(sheet).getByTestId('hire-more') as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(more).toHaveTextContent('Model, effort, computer');
    expect(sheet).toHaveTextContent('Ada picks these: balanced model, on the least busy computer.');
    expect(sheet).toHaveTextContent('No extra charge. Shares your AI plan.');
  });

  it('hires with the defaults when more is not opened', async () => {
    const sheet = await open();
    const user = userEvent.setup();
    await user.click(within(sheet).getByRole('radio', { name: 'Tester' }));
    await user.click(within(sheet).getByRole('button', { name: 'Hire' }));
    await waitFor(() => expect(hired).toBeDefined());
    expect(hired).toEqual({
      name: 'Kestrel',
      roleKey: 'tester',
      seniority: 'junior',
      workstationId: WS1,
      allowedProjectIds: [PROJ],
      capacity: 1,
    });
    await waitFor(() => expect(screen.queryByTestId('hire-sheet')).toBeNull());
  });

  it('hires with exactly the model, effort and computer chosen under more', async () => {
    stations = [station(WS1, 'Olga PC'), station(WS2, 'Second PC')];
    const sheet = await open();
    const user = userEvent.setup();
    const more = within(sheet).getByTestId('hire-more');
    await user.click(within(more).getByText('Model, effort, computer'));
    await user.selectOptions(within(more).getByRole('combobox', { name: 'Computer' }), WS2);
    const model = within(more).getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
    const pick = [...model.options].find((o) => o.value.startsWith('claude-code/') && o.value !== '');
    expect(pick).toBeTruthy();
    await user.selectOptions(model, pick?.value ?? '');
    await user.selectOptions(within(more).getByRole('combobox', { name: 'Effort' }), 'high');
    await user.click(within(sheet).getByRole('button', { name: 'Hire' }));
    await waitFor(() => expect(hired).toBeDefined());
    expect(hired).toMatchObject({
      workstationId: WS2,
      runtime: 'claude-code',
      model: (pick?.value ?? '').slice('claude-code/'.length),
      effort: 'high',
    });
  });

  it('shows the server error, keeps the entered values and stays open when the hire fails', async () => {
    hirePost = { status: 409, body: { error: { code: 'name_taken', message: 'That name is taken' } } };
    const sheet = await open();
    const user = userEvent.setup();
    const name = within(sheet).getByRole('textbox', { name: 'Name' });
    await user.clear(name);
    await user.type(name, 'Wren');
    await user.click(within(sheet).getByRole('radio', { name: 'Tester' }));
    await user.click(within(sheet).getByRole('button', { name: 'Hire' }));
    expect(await within(sheet).findByText('That name is taken')).toBeTruthy();
    expect(screen.getByTestId('hire-sheet')).toBeTruthy();
    expect(within(sheet).getByRole('textbox', { name: 'Name' })).toHaveValue('Wren');
    expect(within(sheet).getByRole('radio', { name: 'Tester' })).toBeChecked();
  });

  it('asks the owner for All projects, and not a member', async () => {
    const sheet = await open();
    expect(
      within(within(sheet).getByRole('combobox', { name: 'Works on' })).getByText('All projects'),
    ).toBeTruthy();
  });

  it('does not offer All projects to a member', async () => {
    role = 'member';
    const sheet = await open();
    expect(within(sheet).queryByText('All projects')).toBeNull();
  });

  it('points to connecting a computer when there is none, and does not allow Hire', async () => {
    stations = [];
    hrAgents = fullTeam();
    mount();
    await userEvent.setup().click(await screen.findByTestId('team-hire'));
    const sheet = await screen.findByTestId('hire-sheet');
    expect(await within(sheet).findByTestId('hire-no-computer')).toHaveTextContent('Connect this computer');
    expect(within(sheet).getByRole('button', { name: 'Hire' })).toBeDisabled();
  });

  it('asks for the sandbox acknowledgement outside more when the default computer is unsandboxed', async () => {
    const s = station(WS1, 'Olga PC') as { runtimes: Array<Record<string, unknown>> };
    s.runtimes[0] = { ...s.runtimes[0], sandbox: 'unsandboxed', sandboxReason: 'Native Windows' };
    stations = [s];
    const sheet = await open();
    const warn = within(sheet).getByTestId('hire-unsandboxed');
    expect((within(sheet).getByTestId('hire-more') as HTMLElement).contains(warn)).toBe(false);
    const user = userEvent.setup();
    await user.click(within(sheet).getByRole('button', { name: 'Hire' }));
    expect(await within(sheet).findByText(/Confirm that you accept/)).toBeTruthy();
    expect(hired).toBeUndefined();
    await user.click(within(warn).getByRole('checkbox'));
    await user.click(within(sheet).getByRole('button', { name: 'Hire' }));
    await waitFor(() => expect(hired).toMatchObject({ acknowledgeUnsandboxed: true }));
  });
});

describe('leastBusyComputer', () => {
  const s = (id: string, name: string, connected = true, status = 'active') => ({
    id,
    name,
    connected,
    status,
  });
  it('prefers connected, then the fewest agents, then the name', () => {
    const agents = [
      { workstationId: 'a', status: 'active' },
      { workstationId: 'a', status: 'active' },
      { workstationId: 'b', status: 'active' },
    ];
    expect(leastBusyComputer([s('a', 'A'), s('b', 'B'), s('c', 'C', false)], agents)?.id).toBe('b');
    expect(leastBusyComputer([s('b', 'B'), s('a', 'A')], [])?.id).toBe('a');
    expect(leastBusyComputer([s('a', 'A', true, 'retired')], [])).toBeUndefined();
  });
});

describe('Team page: the CEO by its configured name', () => {
  beforeEach(() => {
    const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0];
      if (path === '/api/auth/me' || path === '/api/me') {
        const m = me();
        return json({ ...m, activeOrg: { ...m.activeOrg, ceoName: 'Morgana' } });
      }
      return base(url, init);
    });
  });

  it('the empty state names the CEO', async () => {
    hrAgents = [agent(0, 'Morgana', 'ceo'), agent(4, 'Atlas', 'devops', { isDevops: true })];
    mount();
    const empty = await screen.findByTestId('team-empty');
    await waitFor(() => expect(empty).toHaveTextContent('So far it is you and Morgana'));
    expect(empty).toHaveTextContent('Start a project and Morgana proposes the team it needs');
    expect(empty.textContent).not.toMatch(/\bAda\b/);
  });

  it('an agent the CEO paused is paused by the CEO, by name', async () => {
    hrAgents = [
      agent(0, 'Morgana', 'ceo'),
      agent(3, 'Margaret', 'ba', { pausedAt: iso(1000), pausedByCeo: true }),
    ];
    mount();
    await waitFor(async () => expect(await activity('Margaret')).toHaveTextContent('Paused by Morgana'));
  });

  it('the hire sheet says the CEO picks the model and the computer', async () => {
    hrAgents = fullTeam();
    mount();
    await userEvent.setup().click(await screen.findByTestId('team-hire'));
    const sheet = await screen.findByTestId('hire-sheet');
    await waitFor(() =>
      expect(sheet).toHaveTextContent('Morgana picks these: balanced model, on the least busy computer.'),
    );
    expect(within(sheet).getByTestId('hire-more').textContent).not.toMatch(/\bAda\b/);
  });
});

describe('Team page: rename the CEO', () => {
  let put: { url: string; body: unknown } | undefined;
  let putAnswer: { status: number; body: unknown };
  beforeEach(() => {
    put = undefined;
    putAnswer = { status: 200, body: { name: 'Max' } };
    const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.split('?')[0] === '/api/ceo/name' && init?.method === 'PUT') {
        put = { url, body: JSON.parse(String(init.body)) };
        return json(putAnswer.body, putAnswer.status);
      }
      return base(url, init);
    });
    hrAgents = fullTeam();
  });

  it('the owner renames the CEO: the name is sent as typed and the dialog closes', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('team-ceo-rename'));
    const input = await screen.findByTestId('team-ceo-rename-input');
    expect(input).toHaveValue('Ada');
    expect(input).toHaveAttribute('maxlength', '60');
    await user.clear(input);
    await user.type(input, '  Max ');
    await user.click(screen.getByTestId('team-ceo-rename-save'));
    await waitFor(() => expect(put?.body).toEqual({ name: '  Max ' }));
    await waitFor(() => expect(screen.queryByTestId('team-ceo-rename-input')).toBeNull());
  });

  it('cannot be saved while the name is empty', async () => {
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('team-ceo-rename'));
    await user.clear(await screen.findByTestId('team-ceo-rename-input'));
    expect(screen.getByTestId('team-ceo-rename-save')).toBeDisabled();
    await user.type(screen.getByTestId('team-ceo-rename-input'), '   ');
    expect(screen.getByTestId('team-ceo-rename-save')).toBeDisabled();
  });

  it("shows the server's plain error in the dialog and keeps it open", async () => {
    putAnswer = {
      status: 409,
      body: {
        error: { code: 'name_taken', message: "the name 'Atlas' is already used in this organization" },
      },
    };
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('team-ceo-rename'));
    const input = await screen.findByTestId('team-ceo-rename-input');
    await user.clear(input);
    await user.type(input, 'Atlas');
    await user.click(screen.getByTestId('team-ceo-rename-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('already used');
    expect(screen.getByTestId('team-ceo-rename-input')).toBeInTheDocument();
  });

  it.each(['admin', 'member'])('a %s has no rename control', async (r) => {
    role = r as typeof role;
    mount();
    await screen.findByTestId('team-grid');
    expect(screen.queryByTestId('team-ceo-rename')).toBeNull();
  });
});
