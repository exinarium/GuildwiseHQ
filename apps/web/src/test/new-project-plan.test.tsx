import { completePlan, type PlanDraftDto, type ProjectPlan, STARTERS, type StarterId } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useSearchParams } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { checkPlan } from '../pages/new-project/check.ts';
import { NewProject } from '../pages/new-project/NewProject.tsx';
import { fakeAiCapacity } from './ai-capacity-fake.ts';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = ID(10);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function bookingPlan(): ProjectPlan {
  const r = completePlan(
    {
      kind: 'plan',
      name: 'Pawsome Booking',
      key: 'PAW',
      builtWith: {
        pick: { id: 'nextjs', reason: 'Bookings need pages, sign-in, payments and a database.' },
        alternatives: [
          { id: 'astro', reason: 'Best when the site is mostly pages.' },
          { id: 'django', reason: 'A good fit if you know Python.' },
        ],
      },
      repository: 'new',
      crew: { preset: 'product', reason: 'A site with accounts and payments.' },
      firstCards: [
        { title: 'Book a slot: service, groomer, time', description: '' },
        { title: 'Deposit at booking', description: '' },
      ],
    },
    { workstationId: WS, computerName: 'Sam’s PC', repoOwner: 'sam-okafor', takenKeys: [], seats: null },
  );
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

const draft = (over: Partial<PlanDraftDto> = {}): PlanDraftDto => ({
  id: ID(1),
  version: 3,
  state: 'ready',
  phase: null,
  source: {
    kind: 'sentence',
    text: 'A booking site for my dog-grooming salon, with text reminders and a deposit at booking.',
  },
  exchanges: [],
  question: null,
  plan: bookingPlan(),
  failure: null,
  computer: { id: WS, name: 'Sam’s PC' },
  computers: [{ id: WS, name: 'Sam’s PC' }],
  repoOwner: 'sam-okafor',
  offlineSince: null,
  projectId: null,
  updatedAt: new Date(0).toISOString(),
  ...over,
});

let current: PlanDraftDto | null = null;
let projects: { key: string }[] = [];
let capacity: 'default' | 'never' | 'fail' | 'unknown' | { seats: number; label: string } = 'default';
let putResponse: ((body: { version: number; plan: ProjectPlan }) => Response) | null = null;
let role: 'owner' | 'admin' | 'member' = 'owner';
const meOf = (r: string) => ({
  user: { id: 'u1', email: 'a@b.test', displayName: 'A', role: 'member' },
  isAdmin: false,
  orgs: [{ id: 'o1', name: 'Acme', status: 'active', role: r }],
  activeOrg: { id: 'o1', name: 'Acme', status: 'active', role: r, mode: 'dev' },
  visibleProjectIds: [],
});
const fetchMock = vi.fn();
const calls = (method: string, part: string) =>
  fetchMock.mock.calls.filter(
    ([u, i]) => ((i as RequestInit)?.method ?? 'GET') === method && String(u).split('?')[0] === part,
  );
const bodyOf = (method: string, part: string) =>
  JSON.parse(String((calls(method, part).at(-1)?.[1] as RequestInit | undefined)?.body ?? '{}'));

beforeEach(() => {
  current = null;
  projects = [];
  putResponse = null;
  capacity = 'default';
  role = 'owner';
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === '/api/auth/me') return json(meOf(role));
    if (path === '/api/project-plan' && method === 'GET')
      return current ? json(current) : new Response(null, { status: 204 });
    if (path === '/api/project-plan' && method === 'POST') {
      current = draft({ state: 'drafting', plan: null, source: body.source, phase: 'sent' });
      return json(current, 201);
    }
    if (path === '/api/project-plan' && method === 'PUT') {
      if (putResponse) return putResponse(body);
      current = draft({ ...current, version: (current?.version ?? 0) + 1, plan: body.plan });
      return json(current);
    }
    if (path === '/api/project-plan/answer' || path === '/api/project-plan/retry') {
      current = draft({ state: 'drafting', plan: null, phase: 'sent' });
      return json(current);
    }
    if (path === '/api/projects') return json({ projects });
    if (path === '/api/workstations') return json({ workstations: [] });
    if (path === '/api/ai-capacity') {
      if (capacity === 'never') return new Promise<Response>(() => {});
      if (capacity === 'fail') return json({ error: { code: 'internal', message: 'boom' } }, 500);
      if (capacity === 'unknown') return json({ org: { state: 'unknown' }, accounts: [] });
      if (typeof capacity === 'object') return json({ org: { state: 'known', ...capacity }, accounts: [] });
      return json(fakeAiCapacity([]));
    }
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/new']}>
          <NewProject />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('new project: who may start one, and the old form', () => {
  it('a Member who types /new is told it is for Owners and Admins: no sentence box, no draft asked for', async () => {
    role = 'member';
    mount();
    const denied = await screen.findByTestId('new-project-denied');
    expect(denied).toHaveTextContent('Starting a project is for Owners and Admins');
    expect(denied).toHaveTextContent('Ask an Owner or Admin of the organization to start one.');
    expect(screen.queryByTestId('plan-sentence')).toBeNull();
    expect(screen.queryByTestId('plan-fill-form')).toBeNull();
    expect(calls('GET', '/api/project-plan')).toHaveLength(0);
  });

  it('an Admin gets the page', async () => {
    role = 'admin';
    mount();
    expect(await screen.findByTestId('plan-sentence')).toBeInTheDocument();
    expect(screen.queryByTestId('new-project-denied')).toBeNull();
  });

  it('"Fill in the form yourself" is one plain link to the old form, with and without a draft', async () => {
    mount();
    await screen.findByTestId('plan-describe');
    const link = screen.getByRole('link', { name: 'Fill in the form yourself' });
    expect(link).toHaveAttribute('href', '/projects?new=1');
    expect(link).toHaveAttribute('data-testid', 'plan-fill-form');
    expect(screen.getAllByText('Fill in the form yourself')).toHaveLength(1);
    cleanup();
    current = draft();
    mount();
    await screen.findByTestId('plan-view');
    expect(screen.getByTestId('plan-fill-form')).toHaveAttribute('href', '/projects?new=1');
  });

  it('the link opens the New project form route', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/new']}>
            <Routes>
              <Route path="/new" element={<NewProject />} />
              <Route path="/projects" element={<OldForm />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByTestId('plan-fill-form'));
    expect(await screen.findByTestId('old-form')).toHaveTextContent('new=1');
  });
});

function OldForm() {
  const [params] = useSearchParams();
  return <p data-testid="old-form">new={params.get('new')}</p>;
}

describe('new project: empty (np-01)', () => {
  it('asks what to build with the drawn words and sends the sentence', async () => {
    mount();
    expect(await screen.findByRole('heading', { name: 'What do you want to build?' })).toBeInTheDocument();
    expect(screen.getByText(/One sentence is enough\. Ada, your chief of staff/)).toBeInTheDocument();
    const tiles = screen.getByTestId('plan-tiles');
    for (const t of [
      'A website',
      'An online shop',
      'A phone app',
      'Research, no code',
      'Office work, no code',
    ])
      expect(within(tiles).getByText(t)).toBeInTheDocument();
    expect(screen.getByText('Or start from')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('plan-sentence'), 'A booking site for my salon');
    await userEvent.click(screen.getByRole('button', { name: 'Draft the plan' }));
    await waitFor(() => expect(calls('POST', '/api/project-plan')).toHaveLength(1));
    expect(bodyOf('POST', '/api/project-plan')).toEqual({
      source: { kind: 'sentence', text: 'A booking site for my salon' },
    });
    expect(await screen.findByText('Ada is drafting the plan')).toBeInTheDocument();
  });

  it('starts from a picked starting point', async () => {
    mount();
    await userEvent.click(await screen.findByTestId('plan-tile-phone_app'));
    await waitFor(() =>
      expect(bodyOf('POST', '/api/project-plan')).toEqual({
        source: { kind: 'starting_point', point: 'phone_app' },
      }),
    );
  });
});

describe('new project: waiting, question and failed', () => {
  it('shows the waiting steps following real events', async () => {
    current = draft({ state: 'drafting', plan: null, phase: 'received' });
    mount();
    const view = await screen.findByTestId('plan-waiting');
    const steps = within(view).getAllByRole('listitem');
    expect(steps.map((s) => s.dataset.state)).toEqual(['done', 'done', 'running']);
    expect(view).toHaveTextContent('Checking what Sam’s PC can run');
  });

  it('shows the step for the computer as running until the computer has the request', async () => {
    current = draft({ state: 'drafting', plan: null, phase: 'sent' });
    mount();
    const steps = within(await screen.findByTestId('plan-waiting')).getAllByRole('listitem');
    expect(steps.map((s) => s.dataset.state)).toEqual(['done', 'running', 'todo']);
  });

  it('shows Ada’s "I need to know" question and sends the answer', async () => {
    current = draft({
      state: 'question',
      plan: null,
      question: 'I need to know who will use it and what they should be able to do.',
    });
    mount();
    expect(await screen.findByTestId('plan-question-text')).toHaveTextContent(/^I need to know/);
    await userEvent.type(screen.getByTestId('plan-answer'), 'Dog owners booking a grooming slot');
    await userEvent.click(screen.getByTestId('plan-answer-send'));
    await waitFor(() =>
      expect(bodyOf('POST', '/api/project-plan/answer')).toEqual({
        version: 3,
        answer: 'Dog owners booking a grooming slot',
      }),
    );
  });

  it('shows the offline failure with Try again', async () => {
    current = draft({ state: 'failed', plan: null, failure: 'offline' });
    mount();
    const view = await screen.findByTestId('plan-failed');
    expect(view).toHaveTextContent('Ada could not reach Sam’s PC.');
    expect(view).toHaveTextContent('Your sentence is saved.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls('POST', '/api/project-plan/retry')).toHaveLength(1));
  });

  it('shows an invalid result as a failure and no plan', async () => {
    current = draft({ state: 'failed', plan: null, failure: 'bad_output' });
    mount();
    const view = await screen.findByTestId('plan-failed');
    expect(view).toHaveTextContent('Ada could not draft the plan.');
    expect(view).toHaveTextContent('Her answer was not a complete plan, so nothing is shown.');
    expect(screen.queryByTestId('plan-view')).toBeNull();
  });
});

describe('new project: the plan (np-02 to np-05)', () => {
  it('shows six sections with their summaries', async () => {
    current = draft();
    mount();
    expect(await screen.findByText('Here is the plan for Pawsome Booking')).toBeInTheDocument();
    for (const id of ['built', 'code', 'team', 'tools', 'runs', 'cards'])
      expect(screen.getByTestId(`plan-section-${id}`)).toBeInTheDocument();
    expect(screen.getByTestId('plan-summary-code')).toHaveTextContent(
      'New private repository, sam-okafor/pawsome-booking',
    );
    expect(screen.getByTestId('plan-summary-runs')).toHaveTextContent(
      'A test copy on Sam’s PC now. A live site when you are ready.',
    );
    // the proposal for the code workflow with two first cards: 7 roles, two builders
    expect(screen.getByTestId('plan-summary-team')).toHaveTextContent('8 people and');
    expect(screen.getByText('Tools to install on Sam’s PC')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start the project' })).toBeInTheDocument();
    expect(screen.getByText('About 3 minutes. You can keep using this computer.')).toBeInTheDocument();
  });

  it('opens each section to edit, one at a time', async () => {
    current = draft();
    mount();
    await screen.findByTestId('plan-view');
    for (const id of ['built', 'code', 'team', 'tools', 'runs', 'cards']) {
      await userEvent.click(screen.getByTestId(`plan-toggle-${id}`));
      expect(screen.getByTestId(`plan-toggle-${id}`)).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getAllByRole('button', { expanded: true })).toHaveLength(1);
    }
    expect(calls('PUT', '/api/project-plan')).toHaveLength(0);
  });

  it('saves a changed name on Close and shows it', async () => {
    current = draft();
    mount();
    await userEvent.click(await screen.findByTestId('plan-toggle-code'));
    const name = screen.getByTestId('plan-name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Happy Paws');
    expect(screen.getByTestId('plan-key')).toHaveValue('HAPPYPAWS');
    await userEvent.click(screen.getByTestId('plan-toggle-code'));
    await waitFor(() => expect(calls('PUT', '/api/project-plan')).toHaveLength(1));
    const sent = bodyOf('PUT', '/api/project-plan');
    expect(sent.version).toBe(3);
    expect(sent.plan.name).toBe('Happy Paws');
    expect(sent.plan.repository).toMatchObject({ kind: 'new', name: 'happy-paws' });
    expect(await screen.findByText('Here is the plan for Happy Paws')).toBeInTheDocument();
    expect(screen.getByTestId('plan-toggle-code')).toHaveAttribute('aria-expanded', 'false');
  });

  it('changes the stack and the tools follow it', async () => {
    current = draft();
    mount();
    await userEvent.click(await screen.findByTestId('plan-toggle-built'));
    expect(screen.getByText('Ada’s pick')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('plan-built-django'));
    await userEvent.click(screen.getByTestId('plan-toggle-built'));
    await waitFor(() => expect(calls('PUT', '/api/project-plan')).toHaveLength(1));
    const sent = bodyOf('PUT', '/api/project-plan');
    expect(sent.plan.builtWith.chosen).toBe('django');
    expect(sent.plan.tools.length).toBeGreaterThan(0);
  });

  it('edits the first cards', async () => {
    current = draft();
    mount();
    await userEvent.click(await screen.findByTestId('plan-toggle-cards'));
    await userEvent.click(screen.getByTestId('plan-card-remove-1'));
    const title = screen.getByTestId('plan-card-title-0');
    await userEvent.clear(title);
    await userEvent.type(title, 'Book a grooming slot');
    await userEvent.click(screen.getByTestId('plan-toggle-cards'));
    await waitFor(() => expect(calls('PUT', '/api/project-plan')).toHaveLength(1));
    expect(bodyOf('PUT', '/api/project-plan').plan.firstCards).toEqual([
      { title: 'Book a grooming slot', description: '' },
    ]);
  });

  it('refuses an empty name with the field message and keeps the section open', async () => {
    current = draft();
    mount();
    await userEvent.click(await screen.findByTestId('plan-toggle-code'));
    await userEvent.clear(screen.getByTestId('plan-name'));
    await userEvent.click(screen.getByTestId('plan-toggle-code'));
    expect(await screen.findByText('Name is required')).toBeInTheDocument();
    expect(screen.getByTestId('plan-toggle-code')).toHaveAttribute('aria-expanded', 'true');
    expect(calls('PUT', '/api/project-plan')).toHaveLength(0);
  });

  it('refuses a malformed key', async () => {
    current = draft();
    mount();
    await userEvent.click(await screen.findByTestId('plan-toggle-code'));
    const key = screen.getByTestId('plan-key');
    await userEvent.clear(key);
    await userEvent.type(key, '1X');
    await userEvent.click(screen.getByTestId('plan-toggle-code'));
    expect(
      await screen.findByText('Key is 2-10 characters: A-Z and 0-9, starting with a letter'),
    ).toBeInTheDocument();
    expect(calls('PUT', '/api/project-plan')).toHaveLength(0);
  });

  it('refuses a key another project already uses', async () => {
    current = draft();
    projects = [{ key: 'SHOP' }];
    mount();
    await screen.findByTestId('plan-view');
    await waitFor(() => expect(calls('GET', '/api/projects')).toHaveLength(1));
    await userEvent.click(screen.getByTestId('plan-toggle-code'));
    const key = screen.getByTestId('plan-key');
    await userEvent.clear(key);
    await userEvent.type(key, 'SHOP');
    await userEvent.click(screen.getByTestId('plan-toggle-code'));
    expect(await screen.findByText('This key is already used by another project.')).toBeInTheDocument();
    expect(calls('PUT', '/api/project-plan')).toHaveLength(0);
  });

  it('shows the server’s key-taken refusal on the Key field', async () => {
    current = draft();
    putResponse = () =>
      json({ error: { code: 'project_key_taken', message: 'project key already exists' } }, 409);
    mount();
    await userEvent.click(await screen.findByTestId('plan-toggle-code'));
    const key = screen.getByTestId('plan-key');
    await userEvent.clear(key);
    await userEvent.type(key, 'PAWS');
    await userEvent.click(screen.getByTestId('plan-toggle-code'));
    expect(await screen.findByText('This key is already used by another project.')).toBeInTheDocument();
    expect(screen.getByTestId('plan-toggle-code')).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('new project: Start the project', () => {
  function mountWithBoard() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/new']}>
            <Routes>
              <Route path="/new" element={<NewProject />} />
              <Route path="/new/:jobId" element={<p data-testid="board">setting up</p>} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  /** The first Start answers when released; any later one is refused as the server does. */
  function holdStart() {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let n = 0;
    const base = fetchMock.getMockImplementation() as (u: string, i?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.split('?')[0] !== '/api/project-plan/start') return base(url, init);
      n += 1;
      if (n > 1) return json({ error: { code: 'conflict', message: 'draft already started' } }, 409);
      await gate;
      current = null;
      return json({ projectId: ID(99), jobId: ID(98) }, 201);
    });
    return () => release();
  }

  it('sends one request on a double click and opens the setup page of the new job', async () => {
    current = draft();
    const release = holdStart();
    mountWithBoard();
    const button = await screen.findByTestId('plan-start');
    // Both clicks land before React re-renders the button as disabled.
    fireEvent.click(button);
    fireEvent.click(button);
    release();
    expect(await screen.findByTestId('board')).toBeInTheDocument();
    expect(calls('POST', '/api/project-plan/start')).toHaveLength(1);
    expect(bodyOf('POST', '/api/project-plan/start')).toEqual({ version: 3 });
  });

  it('shows a refused start and lets the user try again', async () => {
    current = draft();
    let n = 0;
    const base = fetchMock.getMockImplementation() as (u: string, i?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.split('?')[0] !== '/api/project-plan/start') return base(url, init);
      n += 1;
      if (n === 1) return json({ error: { code: 'internal', message: 'boom' } }, 500);
      current = null;
      return json({ projectId: ID(99), jobId: ID(98) }, 201);
    });
    mountWithBoard();
    await userEvent.click(await screen.findByTestId('plan-start'));
    await waitFor(() => expect(calls('POST', '/api/project-plan/start')).toHaveLength(1));
    expect(screen.queryByTestId('board')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('plan-start')).toBeEnabled());
    await userEvent.click(screen.getByTestId('plan-start'));
    expect(await screen.findByTestId('board')).toBeInTheDocument();
    expect(calls('POST', '/api/project-plan/start')).toHaveLength(2);
  });
});

describe('new project: seat warning on the plan screen', () => {
  const withCrew = (preset: 'full' | 'product' | 'solo') => {
    const p = bookingPlan();
    // a plan from before the counts: the preset is the template for the counts per role
    current = draft({ plan: { ...p, crew: { preset, reason: p.crew.reason } } });
  };
  const planStillUsable = () => {
    expect(screen.getByTestId('plan-view')).toBeInTheDocument();
    expect(screen.getByTestId('plan-start')).toBeEnabled();
  };

  it('says the team takes turns when it is bigger than the plan runs at once', async () => {
    capacity = { seats: 3, label: 'Claude' };
    withCrew('full');
    mount();
    expect(await screen.findByTestId('plan-crew-capacity')).toHaveTextContent(
      '3 people can work at the same time on Sam’s PC and your AI plan.',
    );
    expect(screen.getByTestId('plan-crew-turns')).toHaveTextContent(
      'Your team has 7 people, so they take turns. It is slower, not more expensive.',
    );
    planStillUsable();
  });

  it('counts the computer shift limit when it is lower than the seats', async () => {
    capacity = { seats: 9, label: 'Claude' };
    withCrew('solo');
    current = {
      ...(current as PlanDraftDto),
      computer: { id: WS, name: 'Sam’s PC', maxShifts: 2 },
      computers: [{ id: WS, name: 'Sam’s PC', maxShifts: 2 }],
    };
    mount();
    expect(await screen.findByTestId('plan-crew-capacity')).toHaveTextContent(
      '2 people can work at the same time on Sam’s PC and your AI plan.',
    );
    expect(screen.getByTestId('plan-crew-turns')).toHaveTextContent('Your team has 3 people');
  });

  it('shows no take-turns line for a team within the seats', async () => {
    capacity = { seats: 3, label: 'Claude' };
    withCrew('solo');
    mount();
    expect(await screen.findByTestId('plan-crew-capacity')).toHaveTextContent(
      '3 people can work at the same time',
    );
    expect(screen.queryByTestId('plan-crew-turns')).toBeNull();
  });

  it('shows no warning for a crew equal to the seats', async () => {
    capacity = { seats: 3, label: 'Claude' };
    withCrew('product');
    mount();
    expect(await screen.findByTestId('ai-plan-known')).toBeInTheDocument();
    expect(screen.queryByText(/This crew wants/)).toBeNull();
  });

  it('shows the waiting state while the capacity loads', async () => {
    capacity = 'never';
    withCrew('full');
    mount();
    await screen.findByTestId('plan-view');
    expect(screen.getByTestId('ai-plan-card')).toHaveAttribute('data-state', 'waiting');
    expect(screen.queryByText(/This crew wants/)).toBeNull();
    planStillUsable();
  });

  it.each(['fail', 'unknown'] as const)('shows the unknown state when the capacity is %s', async (mode) => {
    capacity = mode;
    withCrew('full');
    mount();
    await waitFor(() => expect(screen.getByTestId('ai-plan-card')).toHaveAttribute('data-state', 'unknown'));
    expect(screen.getByTestId('ai-plan-unknown')).toBeInTheDocument();
    expect(screen.queryByText(/This crew wants/)).toBeNull();
    planStillUsable();
  });

  it('shows the no-plan row when the organisation has no AI plan', async () => {
    withCrew('full');
    mount();
    expect(await screen.findByTestId('ai-plan-none')).toBeInTheDocument();
    expect(screen.queryByText(/This crew wants/)).toBeNull();
    planStillUsable();
  });

  it('shows and hides the take-turns line as a role count changes, without saving', async () => {
    capacity = { seats: 3, label: 'Claude' };
    withCrew('solo');
    mount();
    await screen.findByTestId('plan-crew-capacity');
    await userEvent.click(screen.getByTestId('plan-toggle-team'));
    expect(screen.getByTestId('plan-role-count-builder')).toHaveTextContent('1');
    await userEvent.click(screen.getByTestId('plan-role-more-builder'));
    expect(screen.getByTestId('plan-role-count-builder')).toHaveTextContent('2');
    expect(await screen.findByTestId('plan-crew-turns')).toHaveTextContent('Your team has 4 people');
    await userEvent.click(screen.getByTestId('plan-role-less-builder'));
    await waitFor(() => expect(screen.queryByTestId('plan-crew-turns')).toBeNull());
    expect(calls('PUT', '/api/project-plan')).toHaveLength(0);
  });

  it('lists each role with its count and reason, and warns below the minimum', async () => {
    capacity = { seats: 9, label: 'Claude' };
    withCrew('solo');
    mount();
    await screen.findByTestId('plan-view');
    await userEvent.click(screen.getByTestId('plan-toggle-team'));
    expect(screen.getByTestId('plan-crew-roles')).toBeInTheDocument();
    expect(screen.getByTestId('plan-role-reviewer')).toHaveTextContent(
      'Reviews each change after the pre-review',
    );
    // the Solo template has no tester or pre-reviewer: fewer than the code workflow needs
    expect(screen.getByTestId('plan-crew-below-min')).toHaveTextContent('Fewer than this workflow needs');
    await userEvent.click(screen.getByTestId('plan-crew-docs'));
    expect(screen.getByTestId('plan-role-writer')).toHaveTextContent('Writes the docs');
  });
});

describe('checkPlan', () => {
  it('passes a whole plan and names the field of a bad one', () => {
    const p = bookingPlan();
    expect(checkPlan(p, [])).toBeNull();
    expect(checkPlan({ ...p, name: ' ' }, [])).toEqual({ name: 'Name is required' });
    expect(checkPlan({ ...p, key: 'paw' }, [])?.key).toBe(
      'Key is 2-10 characters: A-Z and 0-9, starting with a letter',
    );
    expect(checkPlan(p, ['paw'])?.key).toBe('This key is already used by another project.');
    expect(checkPlan({ ...p, firstCards: [] }, [])?.firstCards).toBeDefined();
  });
});

describe('new project: start from a catalogue stack', () => {
  const starterDraft = (id: StarterId = 'nextjs', over: Partial<PlanDraftDto> = {}) =>
    draft({ ...over, source: { kind: 'starter', starterId: id } });
  /** A ready draft comes back at once, as the server builds a starter plan without Ada. */
  const readyOnStart = () => {
    const base = fetchMock.getMockImplementation() as (u: string, i?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0] as string;
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (path === '/api/project-plan' && method === 'POST') {
        current = starterDraft(body.source.starterId);
        return json(current, 201);
      }
      if (path === '/api/project-plan/redraft') {
        current = starterDraft(body.source.starterId, { version: (current?.version ?? 0) + 1 });
        return json(current);
      }
      return base(url, init);
    });
  };

  it('offers the stack button outside the nine tiles and lists every catalogue starter by name', async () => {
    mount();
    const tiles = await screen.findByTestId('plan-tiles');
    expect(within(tiles).getAllByRole('button')).toHaveLength(9);
    const pick = screen.getByTestId('plan-pick-stack');
    expect(tiles.contains(pick)).toBe(false);
    await userEvent.click(pick);
    const list = await screen.findByTestId('plan-starter-pick');
    for (const s of STARTERS) expect(within(list).getByText(s.name)).toBeInTheDocument();
  });

  it('sends the starter as the source and opens the same plan screen', async () => {
    readyOnStart();
    mount();
    await userEvent.click(await screen.findByTestId('plan-pick-stack'));
    await userEvent.click(await screen.findByTestId('plan-starter-nextjs'));
    await waitFor(() =>
      expect(bodyOf('POST', '/api/project-plan')).toEqual({
        source: { kind: 'starter', starterId: 'nextjs' },
      }),
    );
    expect(await screen.findByTestId('plan-view')).toBeInTheDocument();
    expect(screen.getByText(/Started from Next\.js/)).toBeInTheDocument();
  });

  it('goes back to the describe screen', async () => {
    mount();
    await userEvent.click(await screen.findByTestId('plan-pick-stack'));
    await userEvent.click(await screen.findByTestId('plan-starter-back'));
    expect(await screen.findByTestId('plan-describe')).toBeInTheDocument();
  });

  it('shows the refusal of the server', async () => {
    const base = fetchMock.getMockImplementation() as (u: string, i?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.split('?')[0] === '/api/project-plan' && init?.method === 'POST'
        ? json(
            {
              error: {
                code: 'validation_error',
                message: 'That starting point is not in the stack catalogue.',
              },
            },
            400,
          )
        : base(url, init),
    );
    mount();
    await userEvent.click(await screen.findByTestId('plan-pick-stack'));
    await userEvent.click(await screen.findByTestId('plan-starter-astro'));
    expect(await screen.findByText(/not in the stack catalogue/)).toBeInTheDocument();
    expect(screen.queryByTestId('plan-view')).toBeNull();
  });

  it('Edit on a starter plan redrafts with a starter and keeps the starter source', async () => {
    readyOnStart();
    current = starterDraft();
    mount();
    await userEvent.click(await screen.findByTestId('plan-redraft'));
    await userEvent.click(await screen.findByTestId('plan-pick-stack'));
    await userEvent.click(await screen.findByTestId('plan-starter-django'));
    await waitFor(() =>
      expect(bodyOf('POST', '/api/project-plan/redraft')).toEqual({
        version: 3,
        source: { kind: 'starter', starterId: 'django' },
      }),
    );
    expect(await screen.findByTestId('plan-view')).toBeInTheDocument();
  });

  it('shows the same Edit line on a repository plan', async () => {
    current = draft({ source: { kind: 'repository', inspectionId: ID(5) } });
    mount();
    expect(await screen.findByTestId('plan-redraft')).toBeInTheDocument();
  });
});

describe('new project: the texts that name the CEO use its configured name', () => {
  beforeEach(() => {
    const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.split('?')[0] === '/api/auth/me') {
        const me = meOf('owner');
        return json({ ...me, activeOrg: { ...me.activeOrg, ceoName: 'Morgana' } });
      }
      return base(url, init);
    });
  });

  it('the lead line of the sentence box', async () => {
    mount();
    const view = await screen.findByTestId('plan-describe');
    await waitFor(() => expect(view).toHaveTextContent('Morgana, your chief of staff, drafts the plan'));
    expect(view.textContent).not.toMatch(/\bAda\b/);
  });

  it('the waiting heading', async () => {
    current = draft({ state: 'drafting', plan: null, phase: 'received' });
    mount();
    expect(await screen.findByRole('heading', { name: 'Morgana is drafting the plan' })).toBeInTheDocument();
  });

  it('the pick of the stack', async () => {
    current = draft();
    mount();
    await userEvent.click(await screen.findByTestId('plan-toggle-built'));
    expect(await screen.findByText('Morgana’s pick')).toBeInTheDocument();
    expect(screen.queryByText('Ada’s pick')).toBeNull();
  });
});
