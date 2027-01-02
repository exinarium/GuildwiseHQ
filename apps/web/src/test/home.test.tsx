import type { HomeSummary, SetupHub, SetupHubStep } from '@aom/shared';
import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentsTile,
  aiPlanTile,
  cardsTile,
  chipTitle,
  computersTile,
  greetingFor,
  stageVerb,
} from '../components/home/format.ts';
import { Home } from '../pages/Home.tsx';
import { invalidateForEvent, keysForEvent } from '../ws/invalidate.ts';

const U = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

type Q = { data?: any; isPending: boolean; isError: boolean; refetch: ReturnType<typeof vi.fn> };
const q = (data: any): Q => ({ data, isPending: false, isError: false, refetch: vi.fn() });
const pending = (): Q => ({ data: undefined, isPending: true, isError: false, refetch: vi.fn() });
const failed = (): Q => ({ data: undefined, isPending: false, isError: true, refetch: vi.fn() });

const state: {
  desk: Q;
  summary: Q;
  projects: Q;
  mobile: boolean;
  role: string;
  setupHub: SetupHub | null;
} = {
  desk: q(null),
  summary: q(null),
  projects: q([]),
  mobile: false,
  role: 'owner',
  setupHub: null,
};

const hubStep = (id: SetupHubStep['id'], done: boolean): SetupHubStep => ({
  id,
  optional: false,
  state: done ? 'done' : 'todo',
  reason: null,
  actionable: true,
  link: null,
  values: {},
});
const setupHubAt = (doneCount: number): SetupHub => ({
  steps: (['computer', 'ai', 'code', 'project'] as const).map((id, i) => hubStep(id, i < doneCount)),
  doneCount,
  requiredCount: 4,
  allRequiredDone: doneCount === 4,
  resumeAt: doneCount === 4 ? null : (['computer', 'ai', 'code', 'project'] as const)[doneCount]!,
  landOnStart: false,
});

const ORG = '0192f3a0-0000-7000-8000-00000000aaaa';
const OTHER_ORG = '0192f3a0-0000-7000-8000-00000000bbbb';
vi.mock('../api/queries/auth.ts', () => ({
  useMe: () => ({
    data: {
      user: { displayName: 'Sam Rivers' },
      activeOrg: { id: '0192f3a0-0000-7000-8000-00000000aaaa', role: state.role },
    },
    isPending: false,
  }),
}));
vi.mock('../api/queries/bootstrap.ts', () => ({ useOpenBootstrapJobs: () => ({ data: [] }) }));
vi.mock('../api/queries/desk.ts', () => ({ useDesk: () => state.desk }));
vi.mock('../api/queries/home.ts', () => ({ useHomeSummary: () => state.summary }));
vi.mock('../api/queries/projects.ts', () => ({ useProjects: () => state.projects }));
vi.mock('../hooks/useIsMobile.ts', () => ({ useIsMobile: () => state.mobile }));
vi.mock('../components/setup/FinishSetupCard.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/setup/FinishSetupCard.tsx')>();
  return {
    ...actual,
    FinishSetupCard: () => <actual.FinishSetupCardView hub={state.setupHub} />,
  };
});
vi.mock('../components/Face.tsx', () => ({
  AgentAvatar: ({ name }: { name: string }) => <span>{name[0]}</span>,
}));

const project = (n: number, key: string, name: string, orgId = ORG) => ({ id: U(n), key, name, orgId });
const deskOf = (items: any[]) => ({
  items,
  counts: { open: items.length, blocking: 0, urgent: 0 },
});
const item = (n: number, title: string, kind = 'question', projectId: string | null = U(1)) => ({
  id: U(100 + n),
  kind,
  title,
  attention: 'waiting',
  projectId,
});

const busy: HomeSummary = {
  weekStartsAt: '2026-12-14T00:00:00.000Z',
  timezone: 'UTC',
  agents: { working: 5, total: 9, workingNames: ['Grace', 'Edsger', 'Atlas'] },
  aiPlan: { usedToday: true, share: null, provider: 'Claude', resetsAt: null },
  computers: { total: 3, online: 2, onlyName: null, offlineNames: ['Cloud VPS'] },
  cardsDone: { thisWeek: 9, lastWeek: 7, firstOpenStage: null },
  live: [
    {
      shiftId: U(201),
      agentId: U(301),
      agentName: 'Grace',
      kind: 'card',
      card: { id: U(401), ref: 'GWP-212', title: 'Checkout page', projectKey: 'GWP' },
      stage: 'build',
      startedAt: '2026-12-16T09:00:00.000Z',
    },
  ],
  projects: [
    {
      projectId: U(1),
      phase: { number: 3, name: 'Checkout' },
      cardsDone: 14,
      cardsTotal: 24,
      noneDone: false,
    },
  ],
};

const dayOne: HomeSummary = {
  ...busy,
  agents: { working: 1, total: 4, workingNames: ['Grace'] },
  aiPlan: { usedToday: false, share: null, provider: 'Claude', resetsAt: null },
  computers: { total: 1, online: 1, onlyName: "Sam's PC", offlineNames: [] },
  cardsDone: { thisWeek: 0, lastWeek: 0, firstOpenStage: 'Spec' },
  live: [],
  projects: [{ projectId: U(1), phase: null, cardsDone: 0, cardsTotal: 4, noneDone: true }],
};

const show = () =>
  render(
    <MemoryRouter>
      <Home />
    </MemoryRouter>,
  );

beforeEach(() => {
  state.role = 'owner';
  state.mobile = false;
  state.setupHub = null;
  state.desk = q(deskOf([]));
  state.summary = q(busy);
  state.projects = q([project(1, 'GWP', 'Guildwise')]);
});

describe('Home', () => {
  it('empty organization: the w-01 card and no stats, projects or live now', () => {
    state.projects = q([]);
    state.summary = q({ ...busy, agents: { working: 0, total: 0, workingNames: [] } });
    show();
    expect(screen.getByText('Your organization is empty, for now')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Start your first project' })).toHaveAttribute('href', '/new');
    expect(screen.queryByText('Agents working')).toBeNull();
    expect(screen.queryByTestId('home-projects')).toBeNull();
    expect(screen.queryByTestId('home-live')).toBeNull();
    expect(screen.queryByText('Nothing needs you.')).toBeNull();
  });

  it('empty organization with the setup open: Finish setting up (back to the setup) and Start your first project', () => {
    state.projects = q([]);
    state.summary = q({ ...busy, agents: { working: 0, total: 0, workingNames: [] } });
    state.setupHub = setupHubAt(1);
    show();
    const card = screen.getByTestId('finish-setup-card');
    expect(within(card).getByText('Finish setting up')).toBeInTheDocument();
    expect(within(card).getByTestId('finish-setup-count')).toHaveTextContent('1 of 4 steps done');
    expect(within(card).getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/start');
    expect(screen.getByTestId('home-empty')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Start your first project' })).toHaveAttribute('href', '/new');
  });

  it('with the setup complete there is no Finish setting up; a project shows Home as before', () => {
    state.setupHub = setupHubAt(4);
    show();
    expect(screen.queryByTestId('finish-setup-card')).toBeNull();
    expect(screen.queryByTestId('home-empty')).toBeNull();
    expect(screen.getByTestId('home-projects')).toBeInTheDocument();
  });

  it('empty organization seen by a Member: the card without "Start your first project"', () => {
    state.role = 'member';
    state.projects = q([]);
    state.summary = q({ ...busy, agents: { working: 0, total: 0, workingNames: [] } });
    show();
    expect(screen.getByText('Your organization is empty, for now')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Start your first project' })).toBeNull();
  });

  it('empty organization with projects elsewhere: still w-01, no other organization project shows', () => {
    state.projects = q([project(7, 'OTH', 'Other org project', OTHER_ORG)]);
    state.summary = q({ ...busy, projects: [] });
    show();
    expect(screen.getByTestId('home-empty')).toBeInTheDocument();
    expect(screen.queryByText(/Other org project/i)).toBeNull();
    expect(screen.queryByTestId('home-projects')).toBeNull();
  });

  it('lists only the active organization projects and picks the current one among them', () => {
    state.projects = q([project(7, 'OTH', 'Shared elsewhere', OTHER_ORG), project(1, 'GWP', 'Guildwise')]);
    show();
    expect(screen.queryByText(/Shared elsewhere/i)).toBeNull();
    expect(within(screen.getByTestId('home-projects')).getByText('Guildwise')).toBeInTheDocument();
    expect(screen.getAllByText(/Guildwise/i).length).toBeGreaterThan(1);
  });

  it('waits for the project list before choosing the empty or project layout', () => {
    state.projects = pending();
    show();
    expect(screen.queryByTestId('home-empty')).toBeNull();
    expect(screen.queryByText('Agents working')).toBeNull();
    expect(screen.getByText(/Sam/)).toBeInTheDocument();
  });

  it('day one: just started, 0/4, first card is in spec, one computer online, Starting chip', () => {
    state.summary = q(dayOne);
    show();
    const hero = screen.getByTestId('home-hero');
    expect(within(hero).getByText('just started')).toBeInTheDocument();
    expect(within(hero).getByText('0/4 CARDS DONE')).toBeInTheDocument();
    expect(screen.getByText('First card is in spec')).toBeInTheDocument();
    expect(screen.getByText('1 online')).toBeInTheDocument();
    expect(screen.getByText("Sam's PC")).toBeInTheDocument();
    expect(screen.getByText('Not used yet')).toBeInTheDocument();
    expect(within(screen.getByTestId('home-projects')).getByText('Starting')).toBeInTheDocument();
  });

  it('busy: greeting, banner with N and three chips, hero, the four labels, projects and live now in order', () => {
    state.desk = q(
      deskOf([
        item(1, 'Which payment provider should checkout use?'),
        item(2, 'Approve phase 3', 'approval'),
        item(3, 'Pick a name'),
        item(4, 'A fourth one'),
      ]),
    );
    show();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(
      /^Good (morning|afternoon|evening), Sam$/,
    );
    const banner = screen.getByTestId('home-needs-you');
    expect(within(banner).getByTestId('home-needs-you-count').textContent).toBe('4');
    expect(within(banner).getByText('things need you')).toBeInTheDocument();
    expect(within(banner).getAllByRole('listitem')).toHaveLength(3);
    expect(within(banner).getByText('Which payment provider should che…')).toBeInTheDocument();
    expect(within(banner).getByRole('link', { name: 'Open Desk' })).toHaveAttribute('href', '/desk');
    expect(screen.getByText('14/24 CARDS DONE')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open project' })).toHaveAttribute('href', '/p/GWP/board');
    const labels = ['Agents working', 'AI plan today', 'Computers', 'Cards done this week'];
    for (const l of labels) expect(screen.getByText(l)).toBeInTheDocument();
    expect(screen.getByText('5 of 9')).toBeInTheDocument();
    expect(screen.getByText('Grace, Edsger, Atlas…')).toBeInTheDocument();
    expect(screen.getByText('In use')).toBeInTheDocument();
    expect(screen.getByText('2 of 3 online')).toBeInTheDocument();
    expect(screen.getByText('Cloud VPS is offline')).toBeInTheDocument();
    expect(screen.getByText('2 more than last week')).toBeInTheDocument();
    expect(screen.getByText('Phase 3 · Checkout')).toBeInTheDocument();
    expect(within(screen.getByTestId('home-projects')).getByText('3 questions')).toBeInTheDocument();
    const live = screen.getByTestId('home-live');
    expect(within(live).getByText('5 working')).toBeInTheDocument();
    expect(within(live).getByText('Checkout page')).toBeInTheDocument();
    expect(within(live).getByText('GWP-212 · Grace builds')).toBeInTheDocument();
    // drawn order: banner, hero, stats, projects, live now
    const order = ['home-needs-you', 'home-hero', 'home-stat', 'home-projects', 'home-live'].map(
      (id) => screen.getAllByTestId(id)[0] as HTMLElement,
    );
    for (let i = 1; i < order.length; i++)
      expect(
        (order[i - 1] as HTMLElement).compareDocumentPosition(order[i] as HTMLElement) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
  });

  it('nothing waiting with a project: the Nothing needs you callout, no banner', () => {
    show();
    expect(screen.getByText('Nothing needs you.')).toBeInTheDocument();
    expect(screen.queryByTestId('home-needs-you')).toBeNull();
  });

  it('each section shows its own loading state', () => {
    state.desk = pending();
    state.summary = pending();
    show();
    expect(screen.getByRole('status', { name: 'Loading Needs you' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading Stats' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading Live now' })).toBeInTheDocument();
    expect(screen.getByTestId('home-projects')).toBeInTheDocument();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('a failed summary shows failed callouts with Try again; the banner and projects still render', () => {
    state.desk = q(deskOf([item(1, 'One question')]));
    state.summary = failed();
    show();
    expect(screen.getByText('Could not load the stats.')).toBeInTheDocument();
    expect(screen.getByText('Could not load Live now.')).toBeInTheDocument();
    expect(screen.getByTestId('home-needs-you')).toBeInTheDocument();
    expect(screen.getByTestId('home-projects')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0] as HTMLElement);
    expect(state.summary.refetch).toHaveBeenCalled();
  });

  it('a failed Desk shows its failed callout and the rest still renders', () => {
    state.desk = failed();
    show();
    expect(screen.getByText('Could not load your Desk.')).toBeInTheDocument();
    expect(screen.getByText('Agents working')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(state.desk.refetch).toHaveBeenCalled();
  });

  it('a failed project list shows its failed callout with Try again', () => {
    state.projects = failed();
    show();
    expect(screen.getByText('Could not load your projects.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(state.projects.refetch).toHaveBeenCalled();
  });

  it('phone width: one column in the drawn order', () => {
    state.mobile = true;
    show();
    expect(screen.getByTestId('home-grid').className).toContain('flex-col');
    state.mobile = false;
  });

  it('a new needs-you count renders without remounting the page', () => {
    const view = show();
    expect(screen.getByText('Nothing needs you.')).toBeInTheDocument();
    state.desk = q(deskOf([item(1, 'New decision', 'approval')]));
    view.rerender(
      <MemoryRouter>
        <Home />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('home-needs-you-count').textContent).toBe('1');
    expect(screen.getByText('thing needs you')).toBeInTheDocument();
  });
});

describe('Home live updates', () => {
  it('shift, agent, card, workstation, project, phase and org events refetch the summary; desk events the count', () => {
    for (const kind of ['shift', 'agent', 'card', 'workstation', 'project', 'phase', 'org'])
      expect(keysForEvent({ type: 'X', streamId: `${kind}-${U(1)}`, projectId: null } as any)).toContainEqual(
        ['home'],
      );
    expect(
      keysForEvent({ type: 'X', streamId: `desk-${U(1)}`, projectId: null } as any).some(
        (k) => k[0] === 'desk',
      ),
    ).toBe(true);
  });

  it('invalidates the home query on a shift event', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    invalidateForEvent(qc, { type: 'ShiftStarted', streamId: `shift-${U(1)}`, projectId: null } as any);
    expect(spy.mock.calls.some((c) => JSON.stringify(c[0]).includes('"home"'))).toBe(true);
  });
});

describe('Home words', () => {
  it('greets by the hour', () => {
    expect(greetingFor(9)).toBe('Good morning');
    expect(greetingFor(15)).toBe('Good afternoon');
    expect(greetingFor(20)).toBe('Good evening');
  });

  it('AI plan tile never shows 0% and adds the reset only when reported', () => {
    const base = { usedToday: false, share: null, provider: 'Claude', resetsAt: null };
    expect(aiPlanTile(base)).toEqual({ value: 'Not used yet', sub: 'Claude' });
    expect(aiPlanTile({ ...base, usedToday: true })).toEqual({ value: 'In use', sub: 'Claude' });
    expect(aiPlanTile({ ...base, usedToday: true, share: 0.62 }).value).toBe('62% used');
    expect(aiPlanTile({ ...base, usedToday: true, share: 0 }).value).toBe('In use');
    expect(aiPlanTile({ ...base, share: 0 }).value).not.toContain('0%');
    expect(aiPlanTile({ ...base, resetsAt: '2026-12-16T05:00:00Z' }).sub).toMatch(
      /^Claude · resets \d\d:\d\d$/,
    );
  });

  it('writes the other tiles as drawn', () => {
    expect(agentsTile({ working: 0, total: 0, workingNames: [] })).toEqual({
      value: '0',
      sub: 'Hire a team with your first project',
    });
    expect(agentsTile({ working: 2, total: 3, workingNames: ['A', 'B'] }).sub).toBe('A, B');
    expect(computersTile({ total: 0, online: 0, onlyName: null, offlineNames: [] })).toEqual({
      value: 'None yet',
      sub: 'Connect one to start',
    });
    expect(computersTile({ total: 3, online: 1, onlyName: null, offlineNames: ['a', 'b'] }).sub).toBe(
      '2 computers are offline',
    );
    expect(computersTile({ total: 2, online: 2, onlyName: null, offlineNames: [] }).sub).toBe('All online');
    // linked, never connected: being set up, not offline
    expect(
      computersTile({
        total: 1,
        online: 0,
        onlyName: 'Desk',
        offlineNames: [],
        settingUp: 1,
        settingUpNames: ['Desk'],
      }),
    ).toEqual({ value: 'Being set up', sub: 'Desk' });
    expect(
      computersTile({
        total: 2,
        online: 1,
        onlyName: null,
        offlineNames: [],
        settingUp: 1,
        settingUpNames: ['Laptop'],
      }),
    ).toEqual({ value: '1 of 2 online', sub: 'Laptop is being set up' });
    expect(
      computersTile({
        total: 3,
        online: 1,
        onlyName: null,
        offlineNames: [],
        settingUp: 2,
        settingUpNames: ['a', 'b'],
      }).sub,
    ).toBe('2 computers are being set up');
    expect(
      computersTile({
        total: 3,
        online: 1,
        onlyName: null,
        offlineNames: ['a'],
        settingUp: 1,
        settingUpNames: ['b'],
      }).sub,
    ).toBe('a is offline');
    // connected before, now offline: as before
    expect(
      computersTile({ total: 1, online: 0, onlyName: 'Desk', offlineNames: ['Desk'], settingUp: 0 }),
    ).toEqual({
      value: '0 of 1 online',
      sub: 'Desk is offline',
    });
    expect(cardsTile({ thisWeek: 2, lastWeek: 5, firstOpenStage: null }).sub).toBe('3 fewer than last week');
    expect(cardsTile({ thisWeek: 3, lastWeek: 3, firstOpenStage: null }).sub).toBe('Same as last week');
    expect(cardsTile({ thisWeek: 0, lastWeek: 0, firstOpenStage: null }).sub).toBe('No cards yet');
    expect(stageVerb('review')).toBe('reviews');
    expect(stageVerb('weird')).toBe('works on it');
    expect(chipTitle('short')).toBe('short');
  });
});
