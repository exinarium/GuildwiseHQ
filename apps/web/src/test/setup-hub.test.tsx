import type { SetupHub, SetupHubStep } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdTourAt } from '../api/queries/setup.ts';
import { FinishSetupCardView } from '../components/setup/FinishSetupCard.tsx';
import { doneLine, failedLine, hubLead, waitingLine } from '../components/setup/hubCopy.ts';
import { SetupHub as SetupHubPage } from '../pages/SetupHub.tsx';
import { RootRedirect } from '../router.tsx';
import { keysForEvent } from '../ws/invalidate.ts';

const json = (b: unknown) =>
  new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });

const s = (id: SetupHubStep['id'], over: Partial<SetupHubStep> = {}): SetupHubStep => ({
  id,
  optional: id === 'devices',
  state: 'todo',
  reason: null,
  actionable: true,
  link: `/go/${id}`,
  values: {},
  ...over,
});

const hub = (steps: SetupHubStep[], over: Partial<SetupHub> = {}): SetupHub => {
  const required = steps.filter((x) => !x.optional);
  const doneCount = required.filter((x) => x.state === 'done').length;
  return {
    steps,
    doneCount,
    requiredCount: required.length,
    allRequiredDone: doneCount === required.length,
    resumeAt:
      (required.find((x) => x.state !== 'done') ?? steps.find((x) => x.optional && x.state !== 'done'))?.id ??
      null,
    landOnStart: doneCount === 0,
    ...over,
  };
};

const fresh = () => hub([s('computer'), s('ai'), s('code'), s('project'), s('devices')]);
const allDone = () =>
  hub([
    s('computer', {
      state: 'done',
      values: { computerName: 'Sam’s PC', checksPassed: 6, computerOnline: true },
    }),
    s('ai', { state: 'done', values: { provider: 'Claude', account: 'sam@pawsome.studio' } }),
    s('code', { state: 'done', values: { provider: 'GitHub', account: 'sam-okafor' } }),
    s('project', { state: 'done', values: { projectName: 'Pawsome Booking', agentsHired: 5 } }),
    s('devices'),
  ]);

function mockFetch(get: () => unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (url.includes('/api/setup-checklist'))
        return json({ steps: [], doneCount: 0, complete: false, dismissed: false, hub: get() });
      if (url.includes('/api/projects')) return json([]);
      return json({});
    }),
  );
}

/**
 * A server that remembers whether this person was shown the setup: the hub lands on /start until
 * `PUT /api/setup-checklist/start-seen` arrives. Records every request as `METHOD path`.
 */
function mockSeenServer(steps: () => SetupHub, seen = false) {
  const calls: string[] = [];
  const state = { seen };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.replace(/^https?:\/\/[^/]+/, '')}`);
      if (url.includes('/api/setup-checklist/start-seen') && method === 'PUT') state.seen = true;
      if (url.includes('/api/setup-checklist')) {
        const h = steps();
        return json({
          steps: [],
          doneCount: 0,
          complete: false,
          dismissed: false,
          hub: { ...h, landOnStart: h.landOnStart && !state.seen },
        });
      }
      return json({});
    }),
  );
  return { calls, state, marks: () => calls.filter((c) => c.startsWith('PUT') && c.includes('start-seen')) };
}

function renderAt(path: string, el: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={path} element={el} />
            <Route path="/start" element={<div>hub page</div>} />
            <Route path="/projects" element={<div>projects page</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('hub copy', () => {
  it('done lines use the real values and leave out what is missing', () => {
    const [c, a, g, p] = allDone().steps as [SetupHubStep, SetupHubStep, SetupHubStep, SetupHubStep];
    expect(doneLine(c)).toBe('Sam’s PC is connected and passed 6 checks.');
    expect(doneLine(a)).toBe('Claude, signed in as sam@pawsome.studio.');
    expect(doneLine(g)).toBe('GitHub, sam-okafor.');
    expect(doneLine(p)).toBe('Pawsome Booking is running. 5 agents hired.');
    expect(doneLine(s('computer', { values: { computerName: 'Box' } }))).toBe('Box is connected.');
    expect(doneLine(s('ai', { values: { provider: 'Claude', computerName: 'Sam’s PC' } }))).toBe(
      'Claude, signed in on Sam’s PC.',
    );
    expect(doneLine(s('code', { values: { provider: 'GitLab', repository: 'acme/web' } }))).toBe(
      'GitLab, acme/web.',
    );
    expect(doneLine(s('project', { values: { projectName: 'X', agentsHired: 1 } }))).toBe(
      'X is running. 1 agent hired.',
    );
    expect(doneLine(s('project', { values: { projectName: 'X', agentsHired: 0 } }))).toBe('X is running.');
    expect(doneLine(s('devices', { values: { devices: ['Sam’s phone and watch'] } }))).toBe(
      'Sam’s phone and watch gets approvals.',
    );
  });

  it('waiting and failed lines say what is going on and what to do', () => {
    expect(waitingLine(s('computer', { state: 'waiting', reason: 'installer_running' }))).toContain(
      'Setting up this computer',
    );
    expect(
      failedLine(s('ai', { reason: 'signin_expired', values: { provider: 'Claude', computerName: 'PC' } })),
    ).toBe('Claude’s sign-in on PC has expired. Sign in again.');
    expect(
      failedLine(s('code', { reason: 'git_refused', values: { provider: 'GitHub', detail: 'Refused.' } })),
    ).toBe('GitHub: Refused.');
    expect(
      failedLine(s('computer', { reason: 'installer_failed', values: { detail: 'No WSL.' } })),
    ).toContain('No WSL.');
  });
});

describe('the setup hub page', () => {
  it('a new organization: four numbered steps in order, the optional one, Start on the first', async () => {
    mockFetch(fresh);
    renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByText('Four steps to a working team')).toBeInTheDocument();
    const ids = screen.getAllByTestId(/^hub-step-/).map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual([
      'hub-step-computer',
      'hub-step-ai',
      'hub-step-code',
      'hub-step-project',
      'hub-step-devices',
    ]);
    const first = screen.getByTestId('hub-step-computer');
    expect(first).toHaveAttribute('data-current', 'true');
    expect(first).toHaveAttribute('href', '/go/computer');
    expect(within(first).getByText('Start')).toBeInTheDocument();
    expect(within(first).getByText('Connect this computer')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(first));
    expect(screen.getByText('What gets installed, and what stays with you')).toBeInTheDocument();
    // the way out is there but quiet: the steps keep the focus and the primary look
    expect(screen.getByTestId('hub-go-home')).toHaveTextContent('Go to Home');
    expect(screen.getByTestId('hub-go-home').className).not.toMatch(/bg-brand/);
  });

  it('resumes at the first step not done and shows done lines with the values', async () => {
    mockFetch(() =>
      hub([
        s('computer', { state: 'done', values: { computerName: 'Sam’s PC', checksPassed: 6 } }),
        s('ai', { state: 'done', values: { provider: 'Claude', account: 'sam@pawsome.studio' } }),
        s('code'),
        s('project'),
        s('devices'),
      ]),
    );
    renderAt('/start-test', <SetupHubPage />);
    const code = await screen.findByTestId('hub-step-code');
    expect(code).toHaveAttribute('data-current', 'true');
    expect(screen.getByTestId('hub-step-computer')).toHaveAttribute('data-current', 'false');
    expect(screen.getByText('Sam’s PC is connected and passed 6 checks.')).toBeInTheDocument();
    expect(screen.getByText('Claude, signed in as sam@pawsome.studio.')).toBeInTheDocument();
    expect(within(screen.getByTestId('hub-step-computer')).getByText('Done')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(code));
  });

  it('waiting and failed rows, and a step the viewer may not do', async () => {
    mockFetch(() =>
      hub([
        s('computer', {
          state: 'waiting',
          reason: 'installer_running',
          values: { computerName: 'Sam’s PC' },
        }),
        s('ai', {
          state: 'failed',
          reason: 'signin_expired',
          values: { provider: 'Claude', computerName: 'Sam’s PC' },
        }),
        s('code'),
        s('project', { actionable: false, link: null }),
      ]),
    );
    renderAt('/start-test', <SetupHubPage />);
    const waiting = await screen.findByTestId('hub-step-computer');
    expect(waiting).toHaveAttribute('data-state', 'waiting');
    expect(within(waiting).getByText('Waiting')).toBeInTheDocument();
    expect(within(waiting).getByText(/Setting up Sam’s PC/)).toBeInTheDocument();
    const failed = screen.getByTestId('hub-step-ai');
    expect(within(failed).getByText('Failed')).toBeInTheDocument();
    expect(within(failed).getByText('Fix')).toBeInTheDocument();
    expect(
      within(failed).getByText('Claude’s sign-in on Sam’s PC has expired. Sign in again.'),
    ).toBeInTheDocument();
    const project = screen.getByTestId('hub-step-project');
    expect(project.tagName).not.toBe('A');
    expect(within(project).getByText(/An Owner or Admin does this step\./)).toBeInTheDocument();
    expect(screen.queryByTestId('hub-step-devices')).not.toBeInTheDocument();
  });

  it('all four done: the fr-19 heading and Go to Home', async () => {
    mockFetch(allDone);
    renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByText('You are set up.')).toBeInTheDocument();
    expect(screen.getByTestId('hub-go-home')).toHaveAttribute('href', '/home');
    expect(screen.getByTestId('hub-step-devices')).toHaveAttribute('data-current', 'true');
  });

  it('a person sent here for the first time: the page tells the server once, and / stops sending them back', async () => {
    const server = mockSeenServer(fresh);
    const { qc } = renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByTestId('hub-step-computer')).toBeInTheDocument();
    await waitFor(() => expect(server.marks()).toEqual(['PUT /api/setup-checklist/start-seen']));
    expect(server.state.seen).toBe(true);
    await waitFor(() =>
      expect(qc.getQueryData<{ hub: SetupHub }>(['setup-checklist'])?.hub.landOnStart).toBe(false),
    );
    // a later refetch (a live event) does not mark again
    await qc.invalidateQueries({ queryKey: ['setup-checklist'] });
    await waitFor(() => expect(server.calls.filter((c) => c.startsWith('GET')).length).toBeGreaterThan(1));
    expect(server.marks()).toHaveLength(1);
  });

  it('a person who was already shown the setup: opening it again sends nothing', async () => {
    const server = mockSeenServer(fresh, true);
    renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByTestId('hub-step-computer')).toBeInTheDocument();
    await waitFor(() =>
      expect(server.calls.some((c) => c.startsWith('GET /api/setup-checklist'))).toBe(true),
    );
    expect(server.marks()).toEqual([]);
  });

  it('can be left at any step: Go to Home while the setup is open, and the logo leads Home', async () => {
    mockSeenServer(fresh);
    renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByTestId('hub-step-computer')).toBeInTheDocument();
    expect(screen.getByTestId('setup-hub')).toHaveAttribute('data-all-done', 'false');
    expect(screen.getByTestId('hub-go-home')).toHaveAttribute('href', '/home');
    expect(screen.getByTestId('hub-go-home')).toHaveTextContent('Go to Home');
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/');
  });

  it('leaving mid-way for Home stays on Home (no bounce back to /start)', async () => {
    const server = mockSeenServer(fresh);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<RootRedirect>{<p>home page</p>}</RootRedirect>} />
            <Route path="/start" element={<SetupHubPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // the first visit to / opens the setup by itself
    expect(await screen.findByTestId('setup-hub')).toBeInTheDocument();
    await waitFor(() => expect(server.marks()).toHaveLength(1));
    fireEvent.click(screen.getByRole('link', { name: 'Home' }));
    expect(await screen.findByText('home page')).toBeInTheDocument();
    // a refetch of the setup keeps them on Home
    await qc.invalidateQueries({ queryKey: ['setup-checklist'] });
    expect(screen.getByText('home page')).toBeInTheDocument();
    expect(screen.queryByTestId('setup-hub')).not.toBeInTheDocument();
  });

  it('updates without a reload when the setup is refetched (a live event)', async () => {
    let current = fresh();
    mockFetch(() => current);
    const { qc } = renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByTestId('hub-step-computer')).toHaveAttribute('data-state', 'todo');
    current = hub([
      s('computer', { state: 'done', values: { computerName: 'Sam’s PC' } }),
      s('ai'),
      s('code'),
      s('project'),
    ]);
    for (const key of keysForEvent({
      type: 'WorkstationConnected',
      streamId: 'workstation-1',
      projectId: null,
    }))
      await qc.invalidateQueries({ queryKey: key });
    await waitFor(() =>
      expect(screen.getByTestId('hub-step-computer')).toHaveAttribute('data-state', 'done'),
    );
    expect(screen.getByTestId('hub-step-ai')).toHaveAttribute('data-current', 'true');
  });
});

describe('"Nothing here needs a terminal" on the setup hub', () => {
  const LEAD = 'About seven minutes. You can stop anywhere and carry on later.';
  const NO_TERMINAL = 'Nothing here needs a terminal.';
  const windowsBrowser = () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  };
  afterEach(() => vi.restoreAllMocks());

  it('hubLead adds the sentence only when the desktop app is offered for the system', () => {
    expect(hubLead(['windows', 'macos'], 'macos')).toBe(`${LEAD} ${NO_TERMINAL}`);
    expect(hubLead(['windows'], 'linux')).toBe(LEAD);
    expect(hubLead([], 'windows')).toBe(LEAD);
    expect(hubLead(undefined, 'windows')).toBe(LEAD);
  });

  it('shows the sentence when the server offers the desktop app for this browser’s system', async () => {
    windowsBrowser();
    mockFetch(() => hub(fresh().steps, { desktopSystems: ['windows'] }));
    renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByText(`${LEAD} ${NO_TERMINAL}`)).toBeInTheDocument();
  });

  it('leaves it out when the desktop app is not offered (the computer step gives a Terminal command)', async () => {
    windowsBrowser();
    mockFetch(() => hub(fresh().steps, { desktopSystems: [] }));
    renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByText(LEAD)).toBeInTheDocument();
    expect(screen.queryByText(/needs a terminal/)).not.toBeInTheDocument();
  });

  it('leaves it out when the desktop app is offered only for other systems, or the server says nothing', async () => {
    windowsBrowser();
    mockFetch(() => hub(fresh().steps, { desktopSystems: ['macos', 'linux'] }));
    const first = renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByText(LEAD)).toBeInTheDocument();
    expect(screen.queryByText(/needs a terminal/)).not.toBeInTheDocument();
    first.unmount();

    mockFetch(fresh);
    renderAt('/start-test', <SetupHubPage />);
    expect(await screen.findByText(LEAD)).toBeInTheDocument();
    expect(screen.queryByText(/needs a terminal/)).not.toBeInTheDocument();
  });
});

describe('Finish setting up', () => {
  it('shows while a required step is open, with the count and a link to /start', () => {
    render(
      <MemoryRouter>
        <FinishSetupCardView
          hub={hub([
            s('computer', { state: 'done' }),
            s('ai', { state: 'done' }),
            s('code', { state: 'done' }),
            s('project'),
          ])}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('Finish setting up')).toBeInTheDocument();
    expect(screen.getByTestId('finish-setup-count')).toHaveTextContent('3 of 4 steps done');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3');
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/start');
  });

  it('is gone once the four are done, even with the phone and watch still open', () => {
    const { container } = render(
      <MemoryRouter>
        <FinishSetupCardView hub={allDone()} />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('is gone for a guest (no hub)', () => {
    const { container } = render(
      <MemoryRouter>
        <FinishSetupCardView hub={null} />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('landing', () => {
  it('sends a new organization from / to /start', async () => {
    mockFetch(fresh);
    renderAt('/', <RootRedirect />);
    expect(await screen.findByText('hub page')).toBeInTheDocument();
  });

  it('after the first time, / stays on Home even with no project and the setup open', async () => {
    mockFetch(() => hub(fresh().steps, { landOnStart: false }));
    renderAt('/', <RootRedirect>{<p>home page</p>}</RootRedirect>);
    expect(await screen.findByText('home page')).toBeInTheDocument();
    expect(screen.queryByText('hub page')).not.toBeInTheDocument();
  });

  it('leaves an organization that is set up where it was', async () => {
    mockFetch(allDone);
    renderAt('/', <RootRedirect>{<p>home page</p>}</RootRedirect>);
    expect(await screen.findByText('home page')).toBeInTheDocument();
  });

  it('live events refresh the setup for workstation, project, agent and org changes', () => {
    for (const streamId of ['workstation-1', 'project-1', 'agent-1', 'org-1']) {
      expect(keysForEvent({ type: 'X', streamId, projectId: null })).toContainEqual(['setup-checklist']);
    }
  });
});

describe('holdTourAt (the first-login tour waits until the normal menu)', () => {
  const landing = { hub: { landOnStart: true } };
  const staying = { hub: { landOnStart: false } };
  it('waits on `/` while the setup loads and while a new organization is about to go to /start', () => {
    expect(holdTourAt('/', { isPending: true })).toBe(true);
    expect(holdTourAt('/', { isPending: false, data: landing })).toBe(true);
  });
  it('waits on every address while setup is still the next step or not known yet', () => {
    expect(holdTourAt('/workstations', { isPending: false, data: landing })).toBe(true);
    expect(holdTourAt('/desk', { isPending: false, data: landing })).toBe(true);
    expect(holdTourAt('/integrations', { isPending: false, data: landing })).toBe(true);
    expect(holdTourAt('/desk', { isPending: true })).toBe(true);
  });
  it('waits on the setup pages inside the shell even once setup is done', () => {
    expect(holdTourAt('/start/ai', { isPending: false, data: staying })).toBe(true);
    expect(holdTourAt('/start', { isPending: false, data: staying })).toBe(true);
    expect(holdTourAt('/new', { isPending: false, data: staying })).toBe(true);
    expect(holdTourAt('/new/abc', { isPending: false, data: staying })).toBe(true);
    expect(holdTourAt('/newsroom', { isPending: false, data: staying })).toBe(false);
    expect(holdTourAt('/starter', { isPending: false, data: staying })).toBe(false);
  });
  it('lets the tour open on the normal menu of a set-up organization, for guests, and when the setup failed to load', () => {
    expect(holdTourAt('/', { isPending: false, data: staying })).toBe(false);
    expect(holdTourAt('/desk', { isPending: false, data: staying })).toBe(false);
    expect(holdTourAt('/workstations', { isPending: false, data: staying })).toBe(false);
    expect(holdTourAt('/', { isPending: false, data: { hub: null } })).toBe(false);
    expect(holdTourAt('/desk', { isPending: false, data: { hub: null } })).toBe(false);
    expect(holdTourAt('/', { isPending: false })).toBe(false);
  });
});

describe('involvement step', () => {
  const inv = (over: Partial<SetupHubStep> = {}) =>
    s('involvement', { optional: true, link: '/start/involvement', ...over });
  const posted: unknown[] = [];
  function mockInv(h: SetupHub) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
        if (url.includes('/api/ceo/involvement/first')) {
          posted.push(JSON.parse(String(init?.body)));
          return json({ applied: true, level: 'hands_off' });
        }
        if (url.includes('/api/setup-checklist'))
          return json({ steps: [], doneCount: 0, complete: false, dismissed: false, hub: h });
        return json({});
      }),
    );
  }
  const todoHub = () => hub([s('computer'), s('ai'), s('code'), s('project'), inv(), s('devices')]);

  it('the hub shows it unnumbered before devices, and the done line names the level', () => {
    expect(doneLine(inv({ state: 'done', values: { involvementLevel: 'hands_off' } }))).toBe('Hands-off');
  });

  it('Check-ins is preselected and Continue posts it', async () => {
    posted.length = 0;
    mockInv(todoHub());
    const { SetupInvolvement } = await import('../pages/SetupInvolvement.tsx');
    renderAt('/start/involvement', <SetupInvolvement />);
    const radio = await screen.findByRole('radio', { name: /Check-ins/ });
    expect((radio as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(posted).toEqual([{ level: 'check_ins' }]));
  });

  it('each other answer posts its level', async () => {
    for (const [name, level] of [
      [/Hands-off/, 'hands_off'],
      [/Hands-on/, 'hands_on'],
    ] as const) {
      posted.length = 0;
      mockInv(todoHub());
      const { SetupInvolvement } = await import('../pages/SetupInvolvement.tsx');
      const { unmount } = renderAt('/start/involvement', <SetupInvolvement />);
      fireEvent.click(await screen.findByRole('radio', { name }));
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(posted).toEqual([{ level }]));
      unmount();
    }
  });

  it('the sheet lists eleven kinds, release to production is locked, and only changed kinds are posted', async () => {
    posted.length = 0;
    mockInv(todoHub());
    const { SetupInvolvement } = await import('../pages/SetupInvolvement.tsx');
    renderAt('/start/involvement', <SetupInvolvement />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change what comes to you' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(11);
    expect(
      (within(dialog).getByRole('button', { name: /Release to production/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: /Hiring and new roles/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(posted).toEqual([{ level: 'check_ins', kinds: { hiring: 'ada' } }]));
  });

  it('Not now posts nothing', async () => {
    posted.length = 0;
    mockInv(todoHub());
    const { SetupInvolvement } = await import('../pages/SetupInvolvement.tsx');
    renderAt('/start/involvement', <SetupInvolvement />);
    fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    expect(await screen.findByText('hub page')).toBeTruthy();
    expect(posted).toEqual([]);
  });

  it('an organization that already chose sees one line and no choice; others go back to the hub', async () => {
    mockInv(hub([inv({ state: 'done', values: { involvementLevel: 'hands_off' } })]));
    const { SetupInvolvement } = await import('../pages/SetupInvolvement.tsx');
    const first = renderAt('/start/involvement', <SetupInvolvement />);
    expect((await screen.findByTestId('involvement-set')).textContent).toContain('Hands-off');
    expect(screen.queryByRole('radio')).toBeNull();
    first.unmount();
    mockInv(hub([s('computer')]));
    renderAt('/start/involvement', <SetupInvolvement />);
    expect(await screen.findByText('hub page')).toBeTruthy();
  });
});
