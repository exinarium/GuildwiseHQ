import type { ProjectDetailResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MERGE_CHECK_OFF_NO_POST_MERGE,
  MERGE_CHECK_OFF_WARNING,
  MergeCheckSwitchPanel,
} from '../components/MergeCheckSwitchPanel.tsx';

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
type Project = ProjectDetailResponse['project'];
const project = (over: Partial<Project> = {}): Project => ({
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
  ...over,
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function renderPanel(p: Project) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MergeCheckSwitchPanel projectId={PROJECT} project={p} />
    </QueryClientProvider>,
  );
}

const putCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/merge-check'));

describe('merge check panel (project settings)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => json({}));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is on by default', () => {
    renderPanel(project());
    expect(screen.getByTestId('merge-check-state').textContent).toBe('On');
    expect(screen.getByTestId('merge-check-toggle')).toBeChecked();
    expect(screen.getByTestId('merge-check-toggle')).toBeEnabled();
    expect(screen.queryByTestId('merge-check-readonly')).toBeNull();
  });

  it('unchecking shows the warning first and changes nothing until confirmed', async () => {
    renderPanel(project({ mergeCheck: true }));
    await userEvent.click(screen.getByTestId('merge-check-toggle'));
    expect(await screen.findByTestId('merge-check-off-confirm')).toHaveTextContent(MERGE_CHECK_OFF_WARNING);
    expect(screen.getAllByText('Turn off the merge check?').length).toBeGreaterThan(0);
    expect(screen.queryByText(MERGE_CHECK_OFF_NO_POST_MERGE)).toBeNull();
    expect(putCalls(fetchMock)).toHaveLength(0);
  });

  it('"Keep it on" closes the warning and leaves it on', async () => {
    renderPanel(project({ mergeCheck: true }));
    await userEvent.click(screen.getByTestId('merge-check-toggle'));
    await userEvent.click(await screen.findByRole('button', { name: 'Keep it on' }));
    await waitFor(() => expect(screen.queryByTestId('merge-check-off-confirm')).toBeNull());
    expect(screen.getByTestId('merge-check-toggle')).toBeChecked();
    expect(putCalls(fetchMock)).toHaveLength(0);
  });

  it('"Turn off" switches it off', async () => {
    renderPanel(project({ mergeCheck: true }));
    await userEvent.click(screen.getByTestId('merge-check-toggle'));
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`/projects/${PROJECT}/merge-check`),
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: false }) }),
      ),
    );
  });

  it('switching it on asks nothing', async () => {
    renderPanel(project({ mergeCheck: false }));
    expect(screen.getByTestId('merge-check-state').textContent).toBe('Off');
    await userEvent.click(screen.getByTestId('merge-check-toggle'));
    expect(screen.queryByTestId('merge-check-off-confirm')).toBeNull();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`/projects/${PROJECT}/merge-check`),
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: true }) }),
      ),
    );
  });

  it('says more when the unit suites after each merge are off too', async () => {
    renderPanel(project({ mergeCheck: true, postMergeUnits: false }));
    await userEvent.click(screen.getByTestId('merge-check-toggle'));
    expect(await screen.findByTestId('merge-check-off-confirm')).toHaveTextContent(
      MERGE_CHECK_OFF_NO_POST_MERGE,
    );
  });

  it('a project manager (also an organization admin) cannot change it', () => {
    renderPanel(project({ myRole: 'manager' }));
    expect(screen.getByTestId('merge-check-toggle')).toBeDisabled();
    expect(screen.getByTestId('merge-check-readonly')).toHaveTextContent(
      'Only the project owner can change this setting.',
    );
  });
});
