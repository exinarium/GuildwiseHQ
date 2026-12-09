import type { PostMergeRepo, PostMergeRunsResponse, ProjectDetailResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostMergeUnitsPanel } from '../components/PostMergeUnitsPanel.tsx';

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

const repo = (
  name: string,
  latest: PostMergeRepo['latest'],
  current: PostMergeRepo['current'] = null,
): PostMergeRepo => ({
  repoId: `0192f3a0-0000-7000-8000-0000000000${name === 'core' ? 'b1' : name === 'cloud' ? 'b2' : 'b3'}`,
  repoName: name,
  branch: 'development',
  latest,
  current,
});
const latest = (
  verdict: 'passed' | 'failed' | 'could_not_run',
  extra: Partial<NonNullable<PostMergeRepo['latest']>> = {},
) => ({
  runId: '0192f3a0-0000-7000-8000-0000000000c1',
  status: 'done' as const,
  verdict,
  commit: 'abcdef1234',
  shortCommit: 'abcdef1',
  cardRef: 'TOY-1',
  cardRefs: ['TOY-1'],
  workstationName: 'devbox',
  finishedAt: '2026-12-09T10:00:00.000Z',
  reason: null,
  suites: [],
  ...extra,
});

const RUNS: PostMergeRunsResponse = {
  enabled: true,
  repos: [
    repo('core', latest('passed')),
    repo(
      'cloud',
      latest('failed', {
        suites: [
          {
            name: 'server',
            outcome: 'failed',
            reason: '1 test file failing',
            passed: 3,
            failed: 1,
            skipped: 0,
            durationMs: 10,
            failing: ['apps/server/test/a.test.ts > breaks'],
          },
        ],
      }),
      { status: 'running', commit: 'ffff', cardRef: 'TOY-2', startedAt: null },
    ),
    repo(
      'video',
      latest('could_not_run', {
        suites: [
          {
            name: 'unit',
            outcome: 'could_not_run',
            reason: 'the test service postgres did not accept a connection',
            passed: 0,
            failed: 0,
            skipped: 0,
            durationMs: 0,
            failing: [],
          },
        ],
      }),
    ),
    { ...repo('docs', null), repoId: '0192f3a0-0000-7000-8000-0000000000b4' },
  ],
};

function renderPanel(p: Project, canChange = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PostMergeUnitsPanel projectId={PROJECT} project={p} canChange={canChange} />
    </QueryClientProvider>,
  );
}

describe('post-merge unit suites panel (project settings)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock
      .mockReset()
      .mockImplementation(async (url: string) =>
        String(url).endsWith('/post-merge-runs') ? json(RUNS) : json({}),
      );
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is on by default and shows green, red with the failing tests, could not run and not run yet', async () => {
    renderPanel(project());
    expect(screen.getByTestId('post-merge-units-state').textContent).toBe('On');
    expect(await screen.findByTestId('post-merge-repo-core-verdict')).toHaveTextContent('Green');
    expect(screen.getByTestId('post-merge-repo-cloud-verdict')).toHaveTextContent('Red');
    expect(screen.getByTestId('post-merge-repo-cloud-failing')).toHaveTextContent(
      'apps/server/test/a.test.ts > breaks',
    );
    expect(screen.getByTestId('post-merge-repo-cloud-current')).toHaveTextContent('running now');
    expect(screen.getByTestId('post-merge-repo-video-verdict')).toHaveTextContent('Could not run');
    expect(screen.getByTestId('post-merge-repo-video')).toHaveTextContent('did not accept a connection');
    expect(screen.getByTestId('post-merge-repo-docs-verdict')).toHaveTextContent('Not run yet');
  });

  it('the owner turns it off', async () => {
    renderPanel(project({ postMergeUnits: true }));
    await userEvent.click(screen.getByTestId('post-merge-units-toggle'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`/projects/${PROJECT}/post-merge-units`),
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: false }) }),
      ),
    );
  });

  it('is read-only for somebody who is not the Owner or an Admin', () => {
    renderPanel(project({ postMergeUnits: false, myRole: 'manager' }), false);
    expect(screen.getByTestId('post-merge-units-state').textContent).toBe('Off');
    expect(screen.getByTestId('post-merge-units-toggle')).toBeDisabled();
    expect(screen.getByTestId('post-merge-units-readonly')).toBeTruthy();
  });
});
