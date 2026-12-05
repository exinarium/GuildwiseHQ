import type { CiJobResult, CiRepoChecksDto, CiRunDto } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CiRunResult, duration } from '../components/delivery/CiRunResult.tsx';

const state = vi.hoisted(() => ({
  mutate: vi.fn(),
  data: undefined as unknown,
  error: null as Error | null,
}));
vi.mock('../api/queries/ci-checks.ts', () => ({
  useRunCi: () => ({ mutate: state.mutate, isPending: false, data: state.data, error: state.error }),
}));

const job = (over: Partial<CiJobResult> = {}): CiJobResult => ({
  name: 'test',
  status: 'passed',
  durationMs: 4200,
  summary: 'passed',
  failingStep: null,
  steps: [],
  logTail: ['all good'],
  logPath: '/data/logs/ci/r1/0-test.log',
  services: [],
  secrets: [],
  ...over,
});

const run = (over: Partial<CiRunDto> = {}): CiRunDto => ({
  id: 'r1',
  repoId: 'repo-1',
  repoName: 'acme/web',
  path: 'ci/acme__web.yml',
  commit: 'a'.repeat(40),
  shortCommit: 'aaaaaaa',
  definitionSha256: 'b'.repeat(64),
  current: true,
  trigger: 'manual',
  status: 'failed',
  error: null,
  jobs: [
    job({ name: 'lint' }),
    job({
      name: 'test',
      status: 'failed',
      summary: 'step 2 "Test" failed (exit 1)',
      failingStep: { index: 1, name: 'Test', command: 'pnpm test' },
      logTail: ['FAIL src/a.test.ts', 'expected 1 to be 2'],
      secrets: [{ name: 'NPM_TOKEN', supplied: false, reason: 'not granted' }],
    }),
  ],
  workstationName: 'box-1',
  requestedAt: '2026-12-05T08:00:00.000Z',
  finishedAt: '2026-12-05T08:01:00.000Z',
  durationMs: 61_000,
  ...over,
});

const repo = (over: Partial<CiRepoChecksDto> = {}): CiRepoChecksDto => ({
  repoId: 'repo-1',
  repoName: 'acme/web',
  path: 'ci/acme__web.yml',
  status: 'approved',
  covered: true,
  observedSha256: 'b'.repeat(64),
  approvedSha256: 'b'.repeat(64),
  approvedAt: null,
  approvedBy: null,
  definition: null,
  approvedDefinition: null,
  parseError: null,
  lint: [],
  changes: [],
  secrets: [],
  pendingWrite: null,
  lastWriteError: null,
  lastRun: run(),
  canRun: true,
  ...over,
});

beforeEach(() => {
  state.mutate.mockReset();
  state.data = undefined;
  state.error = null;
});

describe('CiRunResult', () => {
  it('shows Run CI now only for an approved repository the user may run', async () => {
    const { rerender } = render(<CiRunResult projectId="p" repo={repo()} />);
    await userEvent.click(screen.getByTestId('ci-run-now'));
    expect(state.mutate).toHaveBeenCalledWith({ repoId: 'repo-1' });
    rerender(<CiRunResult projectId="p" repo={repo({ canRun: false })} />);
    expect(screen.queryByTestId('ci-run-now')).toBeNull();
    rerender(<CiRunResult projectId="p" repo={repo({ status: 'changed' })} />);
    expect(screen.queryByTestId('ci-run-now')).toBeNull();
    expect(screen.getByTestId('ci-not-approved').textContent).toContain('Not approved');
  });

  it('shows per-job status, the failing step and the log tail', () => {
    render(<CiRunResult projectId="p" repo={repo()} />);
    expect(screen.getByTestId('ci-run-status').textContent).toBe('Failed');
    const jobs = screen.getAllByTestId('ci-run-job');
    expect(jobs).toHaveLength(2);
    expect(within(jobs[0] as HTMLElement).getByText('Passed')).toBeTruthy();
    const failing = within(jobs[1] as HTMLElement);
    expect(failing.getByTestId('ci-failing-step').textContent).toBe('Failed at step 2 "Test": pnpm test');
    expect(failing.getByTestId('ci-log-tail').textContent).toContain('expected 1 to be 2');
    expect(failing.getByText(/Full log on box-1/)).toBeTruthy();
    expect(failing.getByText('NPM_TOKEN was not given to this job: not granted')).toBeTruthy();
    expect(screen.queryByTestId('ci-run-old-version')).toBeNull();
  });

  it('says when a result is for an earlier version of the CI checks', () => {
    render(<CiRunResult projectId="p" repo={repo({ lastRun: run({ current: false }) })} />);
    expect(screen.getByTestId('ci-run-old-version')).toBeTruthy();
  });

  it('a reused answer offers Run again, which forces a new run', async () => {
    state.data = { kind: 'reused', run: run() };
    render(<CiRunResult projectId="p" repo={repo()} />);
    expect(screen.getByTestId('ci-run-reused').textContent).toContain('already has a result');
    await userEvent.click(screen.getByTestId('ci-run-again'));
    expect(state.mutate).toHaveBeenCalledWith({ repoId: 'repo-1', force: true });
  });

  it('disables Run CI now while a run is running, and shows a refusal message', () => {
    state.error = new Error('box-1 is offline');
    render(<CiRunResult projectId="p" repo={repo({ lastRun: run({ status: 'running', jobs: [] }) })} />);
    expect((screen.getByTestId('ci-run-now') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('ci-run-status').textContent).toBe('Running…');
    expect(screen.getByTestId('ci-run-error').textContent).toBe('box-1 is offline');
  });

  it('a repository without CI checks and no run shows nothing', () => {
    const { container } = render(
      <CiRunResult projectId="p" repo={repo({ status: 'none', lastRun: null })} />,
    );
    expect(container.textContent).toBe('');
  });

  it('formats durations', () => {
    expect(duration(400)).toBe('400 ms');
    expect(duration(4200)).toBe('4 s');
    expect(duration(61_000)).toBe('1 min 1 s');
  });
});
