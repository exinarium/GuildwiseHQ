import {
  type PlanDraftDto,
  planFromInspection,
  type RepoInspectionDto,
  type RepoInspectResult,
  RepoInspectResultSchema,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { NewProject } from '../pages/new-project/NewProject.tsx';
import { devopsAgents } from './devops-agent-fixture.ts';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = ID(10);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const found = (over: Partial<RepoInspectResult>) =>
  RepoInspectResultSchema.parse({ ok: true, repoName: 'shop', recognised: false, ...over });

const NEXT = found({
  repoName: 'shop-web',
  recognised: true,
  stacks: [{ id: 'node', name: 'Node.js', evidence: 'package.json', role: 'runtime' }],
  starter: { id: 'nextjs', name: 'Next.js', evidence: 'next in package.json' },
  tools: [
    { id: 'node', name: 'Node.js', stack: 'node', state: 'present' },
    { id: 'pnpm', name: 'pnpm', stack: 'node', state: 'missing' },
  ],
});
const DJANGO = found({
  repoName: 'pets',
  recognised: true,
  stacks: [{ id: 'python', name: 'Python', evidence: 'manage.py', role: 'runtime' }],
  starter: { id: 'django', name: 'Django', evidence: 'django in requirements.txt' },
  tools: [{ id: 'python', name: 'Python', stack: 'python', state: 'missing' }],
});
const UNKNOWN = found({ repoName: 'mystery' });

const readyDraft = (result: RepoInspectResult): PlanDraftDto => {
  const r = planFromInspection({ result, remote: null, workstationId: WS, takenKeys: [] });
  if (!r.ok) throw new Error(r.reason);
  return {
    id: ID(1),
    version: 1,
    state: 'ready',
    phase: null,
    source: { kind: 'repository', inspectionId: ID(2) },
    exchanges: [],
    question: null,
    plan: r.plan,
    failure: null,
    computer: { id: WS, name: 'Sam’s PC' },
    computers: [{ id: WS, name: 'Sam’s PC' }],
    repoOwner: null,
    offlineSince: null,
    projectId: null,
    updatedAt: new Date(0).toISOString(),
  };
};

const inspection = (over: Partial<RepoInspectionDto>): RepoInspectionDto => ({
  id: ID(2),
  workstationId: WS,
  workstationName: 'Sam’s PC',
  state: 'pending',
  source: 'git',
  repoName: 'shop-web',
  remoteUrl: 'github.com/sam/shop-web',
  result: null,
  failure: null,
  message: null,
  createdAt: new Date(0).toISOString(),
  ...over,
});

let current: PlanDraftDto | null = null;
let inspected: RepoInspectionDto = inspection({});
let refuseOpen = false;
/** `GET /api/agents`: none by default (the texts say "the DevOps engineer"). */
let agentsBody: unknown = { agents: [] };
const fetchMock = vi.fn();

beforeEach(() => {
  current = null;
  inspected = inspection({});
  refuseOpen = false;
  agentsBody = { agents: [] };
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string;
    const method = init?.method ?? 'GET';
    if (path === '/api/project-plan' && method === 'GET')
      return current ? json(current) : new Response(null, { status: 204 });
    if (path === '/api/project-plan' && method === 'POST') {
      if (refuseOpen)
        return json({ error: { code: 'plan_draft_exists', message: 'A plan is already open.' } }, 409);
      current = readyDraft(NEXT);
      return json(current, 201);
    }
    if (path === '/api/project-plan' && method === 'PUT' && current) {
      const body = JSON.parse(String(init?.body)) as { plan: PlanDraftDto['plan'] };
      current = { ...current, version: current.version + 1, plan: body.plan };
      return json(current);
    }
    if (path === '/api/repo-inspections' && method === 'POST') return json(inspected, 201);
    if (path.startsWith('/api/repo-inspections/')) return json(inspected);
    if (path === '/api/workstation-repos') return json([]);
    if (path === '/api/workstations')
      return json({
        workstations: [
          {
            id: WS,
            userId: ID(5),
            name: 'Sam’s PC',
            status: 'active',
            platform: null,
            hostname: null,
            runnerVersion: null,
            lastSeenAt: null,
            runtimes: [],
          },
        ],
      });
    if (path === '/api/auth/me')
      return json({
        user: { id: ID(5), email: 'a@b.test', displayName: 'A', role: 'member' },
        isAdmin: false,
        orgs: [{ id: ID(6), name: 'Acme', status: 'active', role: 'owner' }],
        activeOrg: { id: ID(6), name: 'Acme', status: 'active', role: 'owner', mode: 'dev' },
        visibleProjectIds: [],
      });
    if (path === '/api/projects') return json({ projects: [] });
    if (path === '/api/agents') return json(agentsBody);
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

describe('bring in existing code: the plan screen', () => {
  it('shows Node.js / Next.js with each tool marked installed or not', async () => {
    current = readyDraft(NEXT);
    mount();
    const view = await screen.findByTestId('plan-view');
    await userEvent.click(within(view).getByTestId('plan-toggle-built'));
    expect(within(view).getByTestId('plan-found')).toHaveTextContent('Found in your repository: Node.js');
    expect(within(view).getByTestId('plan-built-nextjs')).toBeChecked();
    await userEvent.click(within(view).getByTestId('plan-toggle-tools'));
    expect(within(view).getByTestId('plan-tool-state-node')).toHaveTextContent('Installed');
    expect(within(view).getByTestId('plan-tool-state-pnpm')).toHaveTextContent('Not installed');
  });

  it('shows Python / Django', async () => {
    current = readyDraft(DJANGO);
    mount();
    const view = await screen.findByTestId('plan-view');
    await userEvent.click(within(view).getByTestId('plan-toggle-built'));
    expect(within(view).getByTestId('plan-found')).toHaveTextContent('Python');
    expect(within(view).getByTestId('plan-built-django')).toBeChecked();
    await userEvent.click(within(view).getByTestId('plan-toggle-tools'));
    expect(within(view).getByTestId('plan-tool-state-python')).toHaveTextContent('Not installed');
  });

  it('says plainly that an unknown stack was not recognised and leaves Built with empty', async () => {
    current = readyDraft(UNKNOWN);
    mount();
    const view = await screen.findByTestId('plan-view');
    expect(within(view).getByTestId('plan-summary-built')).toHaveTextContent(
      'The DevOps engineer did not recognise what this is built with.',
    );
    await userEvent.click(within(view).getByTestId('plan-toggle-built'));
    expect(within(view).getByTestId('plan-not-recognised')).toHaveTextContent(
      'The DevOps engineer did not recognise what this is built with. Nothing is guessed: choose it yourself, or start and let the team find out.',
    );
    expect(within(view).queryByTestId('plan-found')).toBeNull();
    expect(within(view).queryAllByRole('radio', { name: /./ }).length).toBe(0);
  });

  it('lets the user choose the stack themselves on an unknown stack, and saves it', async () => {
    current = readyDraft(UNKNOWN);
    mount();
    const view = await screen.findByTestId('plan-view');
    await userEvent.click(within(view).getByTestId('plan-toggle-built'));
    await userEvent.selectOptions(within(view).getByTestId('plan-built-any'), 'django');
    await userEvent.click(within(view).getByTestId('plan-toggle-built'));
    await waitFor(() => expect(within(view).queryByTestId('plan-built-any')).toBeNull());
    const put = fetchMock.mock.calls.find(
      ([u, i]) => String(u) === '/api/project-plan' && (i as RequestInit).method === 'PUT',
    );
    expect(put).toBeDefined();
    const sent = JSON.parse(String((put?.[1] as RequestInit | undefined)?.body)) as {
      plan: PlanDraftDto['plan'];
    };
    expect(sent.plan?.builtWith.chosen).toBe('django');
    expect(within(view).getByTestId('plan-summary-built')).toHaveTextContent('Django');
  });

  it('names the found runtime in the summary when no starter matched', async () => {
    current = readyDraft(
      found({
        repoName: 'tool',
        recognised: true,
        stacks: [{ id: 'go', name: 'Go', evidence: 'go.mod', role: 'runtime' }],
        tools: [{ id: 'go', name: 'Go', stack: 'go', state: 'present' }],
      }),
    );
    mount();
    const view = await screen.findByTestId('plan-view');
    expect(within(view).getByTestId('plan-summary-built')).toHaveTextContent('Found in your repository: Go');
  });
});

describe('bring in existing code: picker, waiting and failed', () => {
  async function pick() {
    mount();
    await userEvent.click(await screen.findByTestId('plan-tile-existing-code'));
    expect(await screen.findByRole('heading', { name: 'Which repository?' })).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('bring-address'), 'https://github.com/sam/shop-web');
    await userEvent.click(screen.getByTestId('bring-read'));
  }

  it('shows the empty picker words', async () => {
    mount();
    await userEvent.click(await screen.findByTestId('plan-tile-existing-code'));
    expect(await screen.findByTestId('bring-empty')).toHaveTextContent(
      'No repositories to show yet. Paste the address of one, or connect your code first.',
    );
  });

  it('sends the address only, then waits while the computer reads it', async () => {
    await pick();
    const heading = await screen.findByRole('heading', { name: 'The DevOps engineer is reading shop-web' });
    expect(heading).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(
      ([u, i]) => String(u) === '/api/repo-inspections' && (i as RequestInit).method === 'POST',
    );
    expect(JSON.parse(String((post?.[1] as RequestInit | undefined)?.body))).toEqual({
      workstationId: WS,
      source: { kind: 'git', url: 'https://github.com/sam/shop-web' },
    });
    expect(screen.getByText('Get the code')).toBeInTheDocument();
    expect(screen.getByText('Check which tools are on Sam’s PC')).toBeInTheDocument();
  });

  it('shows the failed state with the reason, Try again and Back', async () => {
    inspected = inspection({ state: 'failed', failure: 'offline' });
    await pick();
    const failed = await screen.findByTestId('bring-failed');
    expect(failed).toHaveTextContent('The DevOps engineer could not read shop-web');
    expect(failed).toHaveTextContent(
      'Sam’s PC is offline. The DevOps engineer reads the repository there, so it has to be on.',
    );
    await userEvent.click(screen.getByTestId('bring-retry'));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([u, i]) => String(u) === '/api/repo-inspections' && (i as RequestInit).method === 'POST',
        ),
      ).toHaveLength(2),
    );
    await userEvent.click(await screen.findByTestId('bring-failed-back'));
    expect(await screen.findByRole('heading', { name: 'Which repository?' })).toBeInTheDocument();
  });

  it('opens the plan from a finished inspection', async () => {
    inspected = inspection({ state: 'done', result: NEXT });
    await pick();
    expect(await screen.findByTestId('plan-view')).toBeInTheDocument();
    const open = fetchMock.mock.calls.find(
      ([u, i]) => String(u) === '/api/project-plan' && (i as RequestInit).method === 'POST',
    );
    expect(JSON.parse(String((open?.[1] as RequestInit | undefined)?.body))).toEqual({
      source: { kind: 'repository', inspectionId: ID(2) },
      workstationId: WS,
    });
  });

  it('shows a refused open once, with Try again and Back, and does not re-send it on its own', async () => {
    inspected = inspection({ state: 'done', result: NEXT });
    refuseOpen = true;
    await pick();
    const failed = await screen.findByTestId('bring-open-failed');
    expect(failed).toHaveTextContent('A plan is already open.');
    const opens = () =>
      fetchMock.mock.calls.filter(
        ([u, i]) => String(u) === '/api/project-plan' && (i as RequestInit).method === 'POST',
      ).length;
    await new Promise((r) => setTimeout(r, 200));
    expect(opens()).toBe(1);
    refuseOpen = false;
    await userEvent.click(within(failed).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('plan-view')).toBeInTheDocument();
    expect(opens()).toBe(2);
  });

  it('goes back to the picker from a refused open', async () => {
    inspected = inspection({ state: 'done', result: NEXT });
    refuseOpen = true;
    await pick();
    await userEvent.click(await screen.findByTestId('bring-open-back'));
    expect(await screen.findByRole('heading', { name: 'Which repository?' })).toBeInTheDocument();
  });
});

describe('bring in existing code: the plan screen source and redraft', () => {
  it('says where the plan was read from and offers Edit', async () => {
    current = readyDraft(NEXT);
    mount();
    const view = await screen.findByTestId('plan-view');
    expect(within(view).getByText(/Read from shop-web/)).toBeInTheDocument();
    expect(within(view).getByTestId('plan-redraft')).toBeInTheDocument();
  });

  it('with an open draft, reading a repository redrafts it with the repository source', async () => {
    current = readyDraft(UNKNOWN);
    const base = fetchMock.getMockImplementation() as (u: string, i?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/project-plan/redraft' && init?.method === 'POST') {
        current = { ...readyDraft(NEXT), version: 2 };
        return json(current);
      }
      return base(url, init);
    });
    inspected = inspection({ state: 'done', result: NEXT });
    mount();
    await userEvent.click(await screen.findByTestId('plan-redraft'));
    await userEvent.click(await screen.findByTestId('plan-tile-existing-code'));
    await userEvent.type(await screen.findByTestId('bring-address'), 'https://github.com/sam/shop-web');
    await userEvent.click(screen.getByTestId('bring-read'));
    await waitFor(() => {
      const re = fetchMock.mock.calls.find(([u]) => String(u) === '/api/project-plan/redraft');
      expect(re).toBeDefined();
      expect(JSON.parse(String((re?.[1] as RequestInit | undefined)?.body))).toEqual({
        version: 1,
        source: { kind: 'repository', inspectionId: ID(2) },
      });
    });
    expect(await screen.findByTestId('plan-view')).toBeInTheDocument();
  });
});

describe('bring in existing code: the DevOps engineer by name', () => {
  it('says Forge, never Atlas, on the picker, while reading, when it failed and on the plan', async () => {
    agentsBody = devopsAgents(WS, 'Forge');
    inspected = inspection({ state: 'failed', failure: 'offline' });
    const { container } = mount();
    await userEvent.click(await screen.findByTestId('plan-tile-existing-code'));
    await waitFor(() => expect(screen.getByText(/^Forge reads it on Sam’s PC\./)).toBeInTheDocument());
    expect(container.textContent).not.toMatch(/\bAtlas\b/);
    await userEvent.type(screen.getByTestId('bring-address'), 'https://github.com/sam/shop-web');
    await userEvent.click(screen.getByTestId('bring-read'));
    const failed = await screen.findByTestId('bring-failed');
    expect(failed).toHaveTextContent('Forge could not read shop-web');
    expect(failed).toHaveTextContent(
      'Sam’s PC is offline. Forge reads the repository there, so it has to be on.',
    );
    expect(container.textContent).not.toMatch(/\bAtlas\b/);
  });

  it('says Forge on the plan for a stack it did not recognise', async () => {
    agentsBody = devopsAgents(WS, 'Forge');
    current = readyDraft(UNKNOWN);
    const { container } = mount();
    const view = await screen.findByTestId('plan-view');
    await waitFor(() =>
      expect(within(view).getByTestId('plan-summary-built')).toHaveTextContent(
        'Forge did not recognise what this is built with.',
      ),
    );
    expect(container.textContent).not.toMatch(/\bAtlas\b/);
  });
});
