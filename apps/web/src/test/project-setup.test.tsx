import {
  BOOTSTRAP_STEPS,
  BOOTSTRAP_WORDS,
  type BootstrapJobDto,
  type BootstrapStepDto,
  type ProjectDto,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectSetups } from '../api/queries/bootstrap.ts';
import {
  ContinueSetupOffer,
  ProjectSetupBanner,
  projectOfPath,
} from '../components/bootstrap/ProjectSetup.tsx';
import { ProjectRankList } from '../components/ProjectRankList.tsx';

const ORG = '0192f3a0-0000-7000-8000-0000000000a1';
const JOB = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
const pid = (n: number) => `0192f3a0-0000-7000-8000-00000000010${n}`;
const project = (n: number, key: string, over: Partial<ProjectDto> = {}): ProjectDto => ({
  id: pid(n),
  orgId: ORG,
  key,
  name: key === 'SALON' ? 'Coffee Corner' : `Project ${key}`,
  workflowKey: 'code',
  rank: n,
  branchPrefix: 'aom/',
  workingBranch: 'main',
  subCategories: [],
  vaultFolder: null,
  architecturalGlobs: [],
  e2eGlobs: [],
  status: 'active',
  createdAt: '2026-10-01T10:00:00.000Z',
  myRole: 'owner',
  ...over,
});
const step = (key: BootstrapStepDto['key'], over: Partial<BootstrapStepDto> = {}): BootstrapStepDto => ({
  key,
  position: BOOTSTRAP_STEPS.indexOf(key) + 1,
  state: 'waiting',
  attempt: 1,
  title: key === 'repository' ? 'Create the repository on GitHub' : `title ${key}`,
  subtitle: `sub ${key}`,
  mono: false,
  notApplicable: false,
  canRetry: false,
  canSkip: false,
  updatedAt: new Date(0).toISOString(),
  ...over,
});
const job = (
  over: Partial<BootstrapJobDto> = {},
  steps: Partial<Record<string, Partial<BootstrapStepDto>>> = {},
): BootstrapJobDto => ({
  id: JOB,
  orgId: ORG,
  projectId: pid(1),
  projectKey: 'SALON',
  projectName: 'Coffee Corner',
  state: 'running',
  startedAt: new Date(0).toISOString(),
  doneCount: 1,
  computer: 'Studio',
  steps: BOOTSTRAP_STEPS.map((k) => step(k, steps[k])),
  ...over,
});
const FAILED = job(
  { state: 'failed' },
  { project: { state: 'done' }, repository: { state: 'failed', canRetry: true } },
);
const RUNNING = job({ doneCount: 3 }, { repository: { state: 'running' } });

const json = (b: unknown) =>
  new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn();
const serve = (projects: ProjectDto[], jobs: BootstrapJobDto[]) =>
  fetchMock.mockImplementation(async (url: string) =>
    url.startsWith('/api/bootstrap-jobs')
      ? json(jobs)
      : url === '/api/projects'
        ? json({ projects })
        : json({}),
  );
const jobCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/bootstrap-jobs'));

let qc: QueryClient;
const mount = (ui: ReactNode, path = '/') =>
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** The projects list as the projects page renders it, with the setup status of each row. */
function List({ projects }: { projects: ProjectDto[] }) {
  const setupOf = useProjectSetups(projects);
  return (
    <ProjectRankList projects={projects} canRank={false} onReorder={() => undefined} setupOf={setupOf} />
  );
}

const mine = (needsYou: boolean) => project(1, 'SALON', { setup: { jobId: JOB, needsYou } });

describe('a project whose setup is not done', () => {
  it('stopped at the repository step: the card on the project pages and "Setup needs you" in the list', async () => {
    const p = mine(true);
    serve([p], [FAILED]);
    for (const path of [
      '/p/SALON/board',
      '/p/SALON',
      '/p/SALON/environments',
      `/projects/${p.id}/settings`,
    ]) {
      const { unmount } = mount(<ProjectSetupBanner projects={[p]} />, path);
      const card = await screen.findByTestId('bootstrap-progress-card');
      expect(card).toHaveTextContent('Setting up Coffee Corner');
      expect(card).toHaveTextContent(BOOTSTRAP_WORDS.homeNeedsYou('Create the repository on GitHub'));
      expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', `/new/${JOB}`);
      unmount();
    }
    mount(<List projects={[p]} />, '/projects');
    const status = await screen.findByTestId('project-setup-SALON');
    expect(status).toHaveTextContent('Setup needs you');
    expect(status).toHaveAttribute('href', `/new/${JOB}`);
  });

  it('running: the card shows the progress with Continue; the list says "Setting up" with the link', async () => {
    const p = mine(false);
    serve([p], [RUNNING]);
    mount(<ProjectSetupBanner projects={[p]} />, '/p/SALON/board');
    expect(await screen.findByTestId('bootstrap-progress-count')).toHaveTextContent('3 of 8 steps done');
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', `/new/${JOB}`);
    mount(<List projects={[p]} />, '/projects');
    await waitFor(() => expect(screen.getByTestId('project-setup-SALON')).toHaveTextContent('Setting up'));
    expect(screen.getByTestId('project-setup-SALON')).toHaveAttribute('href', `/new/${JOB}`);
  });

  it('a step waiting on the Desk makes a running job "Setup needs you"', async () => {
    const p = mine(false);
    serve([p], [job({}, { repository: { state: 'running', needsYou: { kind: 'desk', count: 1 } } })]);
    mount(<List projects={[p]} />, '/projects');
    await waitFor(() =>
      expect(screen.getByTestId('project-setup-SALON')).toHaveTextContent('Setup needs you'),
    );
  });

  it('done: no card and no status, and the projects list is read again', async () => {
    const p = mine(true);
    serve([p], []);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    mount(
      <>
        <ProjectSetupBanner projects={[p]} />
        <List projects={[p]} />
      </>,
      '/p/SALON/board',
    );
    await waitFor(() => expect(jobCalls().length).toBeGreaterThan(0));
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ['projects'] }));
    expect(screen.queryByTestId('bootstrap-progress-card')).toBeNull();
    expect(screen.queryByTestId('project-setup-SALON')).toBeNull();
  });

  it('without rights: only the words "Setting up", no button, no link, and no job request', async () => {
    const p = project(1, 'SALON', { setup: {} });
    serve([p], [FAILED]);
    const { container } = mount(
      <>
        <ProjectSetupBanner projects={[p]} />
        <List projects={[p]} />
      </>,
      '/p/SALON/board',
    );
    expect(screen.getByTestId('bootstrap-setting-up')).toHaveTextContent(/^Setting up$/);
    const status = screen.getByTestId('project-setup-SALON');
    expect(status).toHaveTextContent(/^Setting up$/);
    expect(status.tagName).toBe('SPAN');
    expect(screen.queryByRole('link', { name: 'Continue' })).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('a[href^="/new/"]')).toBeNull();
    expect(screen.queryByText(/needs you/)).toBeNull();
    expect(jobCalls()).toHaveLength(0);
  });

  it('a project without a setup job: no card, no status, no job request', async () => {
    const p = project(1, 'SALON');
    serve([p], [FAILED]);
    mount(
      <>
        <ProjectSetupBanner projects={[p]} />
        <List projects={[p]} />
        <ContinueSetupOffer name="Coffee Corner" />
      </>,
      '/p/SALON/board',
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/projects', expect.anything()));
    expect(screen.queryByTestId('bootstrap-progress-card')).toBeNull();
    expect(screen.queryByTestId('bootstrap-setting-up')).toBeNull();
    expect(screen.queryByTestId('project-setup-SALON')).toBeNull();
    expect(screen.queryByTestId('continue-setup-offer')).toBeNull();
    expect(jobCalls()).toHaveLength(0);
  });

  it('the list without a setup lookup renders exactly as before', () => {
    mount(<ProjectRankList projects={[mine(true)]} canRank={false} onReorder={() => undefined} />);
    expect(screen.queryByTestId('project-setup-SALON')).toBeNull();
  });

  it('pages that are not about the project show no card, even when the last project has a job', async () => {
    const p = mine(true);
    serve([p], [FAILED]);
    for (const path of ['/', `/new/${JOB}`, '/projects', '/desk', '/p/OTHER/board']) {
      const { unmount } = mount(<ProjectSetupBanner projects={[p]} />, path);
      expect(screen.queryByTestId('bootstrap-progress-card')).toBeNull();
      expect(screen.queryByTestId('bootstrap-setting-up')).toBeNull();
      unmount();
    }
    expect(jobCalls()).toHaveLength(0);
  });
});

describe('projectOfPath', () => {
  const list = [project(1, 'SALON'), project(2, 'BAKE')];
  it('finds the project from the URL only', () => {
    expect(projectOfPath(list, '/p/BAKE/board')?.key).toBe('BAKE');
    expect(projectOfPath(list, '/p/SALON')?.key).toBe('SALON');
    expect(projectOfPath(list, `/projects/${pid(2)}/settings`)?.key).toBe('BAKE');
    expect(projectOfPath(list, '/')).toBeNull();
    expect(projectOfPath(list, '/cards/SALON-1')).toBeNull();
  });
});

describe('Continue the setup', () => {
  it('a name that matches a project being set up offers to continue it', async () => {
    serve([mine(true), project(2, 'BAKE')], [FAILED]);
    mount(<ContinueSetupOffer name="  coffee corner " />);
    const link = await screen.findByRole('link', { name: 'Continue the setup' });
    expect(link).toHaveAttribute('href', `/new/${JOB}`);
    expect(screen.getByTestId('continue-setup-offer')).toHaveTextContent(
      'Coffee Corner is still being set up',
    );
  });

  it('another name shows nothing', async () => {
    serve([mine(true)], [FAILED]);
    mount(<ContinueSetupOffer name="Tea Room" />);
    await waitFor(() => expect(jobCalls().length).toBeGreaterThan(0));
    expect(screen.queryByTestId('continue-setup-offer')).toBeNull();
  });

  it('a person who may not continue the setup gets no offer', async () => {
    serve([project(1, 'SALON', { setup: {} })], [FAILED]);
    mount(<ContinueSetupOffer name="Coffee Corner" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/projects', expect.anything()));
    expect(screen.queryByTestId('continue-setup-offer')).toBeNull();
    expect(jobCalls()).toHaveLength(0);
  });
});
