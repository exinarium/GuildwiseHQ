import { type ProjectDetailResponse, REGRESSION_SCOPE_DEFAULT } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegressionScopePanel } from '../components/RegressionScopePanel.tsx';

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
type Project = ProjectDetailResponse['project'];
type Catalog = ProjectDetailResponse['regressionCatalogs'][number];
const project = (over: Partial<Project> = {}): Project =>
  ({
    id: PROJECT,
    orgId: '0192f3a0-0000-7000-8000-0000000000a1',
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
    regressionScope: REGRESSION_SCOPE_DEFAULT,
    ...over,
  }) as Project;
const catalog: Catalog = {
  repoId: '0192f3a0-0000-7000-8000-0000000000b1',
  repoName: 'toy-web',
  commit: 'abcdef1234567',
  listedAt: '2026-12-20T10:00:00.000Z',
  source: 'playwright',
  areas: [
    { name: 'auth', part: 'e2e', dependencies: [], tests: 3 },
    { name: 'cards', part: 'e2e', dependencies: ['auth'], tests: 5 },
    { name: 'billing', part: 'e2e', dependencies: [], tests: 2 },
    { name: 'journey', part: 'docker', dependencies: [], tests: 1 },
  ],
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function renderPanel(p: Project, catalogs: Catalog[], canChange = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RegressionScopePanel projectId={PROJECT} project={p} catalogs={catalogs} canChange={canChange} />
    </QueryClientProvider>,
  );
}

describe('what the regression runs (project settings)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(json({}));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the defaults and the areas listed from the repository', () => {
    renderPanel(project(), [catalog]);
    expect(screen.getByTestId('scope-e2e')).toBeChecked();
    expect(screen.getByTestId('scope-docker')).toBeChecked();
    expect(screen.getByTestId('scope-hosted')).not.toBeChecked();
    expect(screen.getByTestId('scope-units')).not.toBeChecked();
    expect(screen.getByTestId('scope-desktop')).not.toBeChecked();
    expect(screen.getByTestId('scope-area-cards')).toBeChecked();
    expect(screen.getByTestId('scope-listed')).toHaveTextContent('Listed from toy-web at abcdef12');
  });

  it('a project name over 120 characters is shown disabled with a warning; 120 characters works as before', () => {
    const long = 'a'.repeat(120);
    const edge = 'b'.repeat(120);
    renderPanel(project(), [
      {
        ...catalog,
        areas: [
          ...catalog.areas,
          { name: long, part: 'e2e', dependencies: [], tests: 1, nameTooLong: true },
          { name: edge, part: 'e2e', dependencies: [], tests: 1 },
          { name: 'h'.repeat(120), part: 'hosted', dependencies: [], nameTooLong: true },
        ],
      },
    ]);
    expect(screen.getByTestId(`scope-area-${long}`)).toBeDisabled();
    expect(screen.getByTestId(`scope-area-${long}`)).not.toBeChecked();
    expect(screen.getByTestId(`scope-too-long-${long}`)).toHaveTextContent(
      'Not run: the Playwright project name is over 120 characters: shorten it to run it',
    );
    expect(screen.getByTestId(`scope-area-${edge}`)).toBeEnabled();
    expect(screen.getByTestId(`scope-area-${edge}`)).toBeChecked();
    expect(screen.queryByTestId(`scope-too-long-${edge}`)).toBeNull();
    expect(screen.getByTestId('scope-area-cards')).toBeEnabled();
    expect(screen.getByTestId('scope-part-hosted')).toHaveTextContent('name over 120 characters: not run');
  });

  it('says so when no areas are listed yet', () => {
    renderPanel(project(), []);
    expect(screen.getByTestId('scope-listed')).toHaveTextContent('appears after the first full-suite run');
  });

  it('unticking an area and saving sends it in e2eAreasOff', async () => {
    renderPanel(project(), [catalog]);
    await userEvent.click(screen.getByTestId('scope-area-billing'));
    await userEvent.click(screen.getByTestId('scope-save'));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/regression-scope'));
      expect(call).toBeTruthy();
      expect(JSON.parse(call?.[1].body)).toEqual({
        scope: { ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['billing'] },
      });
    });
  });

  it('shows that an off area a selected area needs runs anyway as setup', async () => {
    renderPanel(project(), [catalog]);
    await userEvent.click(screen.getByTestId('scope-area-auth'));
    expect(screen.getByTestId('scope-setup-auth')).toHaveTextContent('runs anyway as setup for: cards');
  });

  it('is read-only for someone who may not change it', () => {
    renderPanel(project(), [catalog], false);
    expect(screen.getByTestId('scope-readonly')).toBeInTheDocument();
    expect(screen.getByTestId('scope-units')).toBeDisabled();
    expect(screen.getByTestId('scope-save')).toBeDisabled();
  });

  it('after a save shows the scope the server stored and clears the unsaved state', async () => {
    const stored = { ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['auth', 'billing'] };
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith('/regression-scope')
        ? json({ project: project({ regressionScope: stored }), regressionCatalogs: [catalog] })
        : json({}),
    );
    renderPanel(project(), [catalog]);
    await userEvent.click(screen.getByTestId('scope-area-billing'));
    await userEvent.click(screen.getByTestId('scope-area-auth'));
    expect(screen.getByTestId('scope-save')).toBeEnabled();
    await userEvent.click(screen.getByTestId('scope-save'));
    await waitFor(() => expect(screen.getByTestId('scope-save')).toBeDisabled());
    expect(screen.getByTestId('scope-area-auth')).not.toBeChecked();
    expect(screen.getByTestId('scope-area-billing')).not.toBeChecked();
    expect(screen.getByTestId('scope-area-cards')).toBeChecked();
  });

  it('after a failed save keeps the edits and shows the error', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith('/regression-scope')
        ? new Response(
            JSON.stringify({ error: { code: 'unknown_area', message: 'unknown area "billing"' } }),
            {
              status: 422,
              headers: { 'content-type': 'application/json' },
            },
          )
        : json({}),
    );
    renderPanel(project(), [catalog]);
    await userEvent.click(screen.getByTestId('scope-area-billing'));
    await userEvent.click(screen.getByTestId('scope-save'));
    await screen.findByText(/unknown area/);
    expect(screen.getByTestId('scope-area-billing')).not.toBeChecked();
    expect(screen.getByTestId('scope-save')).toBeEnabled();
  });
});
