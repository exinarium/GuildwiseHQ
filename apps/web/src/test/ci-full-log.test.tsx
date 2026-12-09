import type { CiJobResult, CiRepoChecksDto, CiRunDto, CiRunLogDto } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.ts';
import { CiRunResult } from '../components/delivery/CiRunResult.tsx';

const state = vi.hoisted(() => ({
  data: undefined as CiRunLogDto | undefined,
  error: null as Error | null,
  isFetching: false,
  refetch: vi.fn(),
  calls: [] as Array<{ projectId: string; runId: string; job: number; enabled: boolean }>,
}));
vi.mock('../api/queries/ci-checks.ts', () => ({
  useRunCi: () => ({ mutate: vi.fn(), isPending: false, data: undefined, error: null }),
}));
vi.mock('../api/queries/ci-log.ts', () => ({
  useCiRunLog: (projectId: string, runId: string, job: number, enabled: boolean) => {
    state.calls.push({ projectId, runId, job, enabled });
    return { data: state.data, error: state.error, isFetching: state.isFetching, refetch: state.refetch };
  },
}));

const job = (over: Partial<CiJobResult> = {}): CiJobResult => ({
  name: 'test',
  status: 'failed',
  durationMs: 4200,
  summary: 'failed',
  failingStep: null,
  steps: [],
  logTail: ['FAIL'],
  logPath: '/data/logs/ci/r1/1-test.log',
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
  jobs: [job({ name: 'deploy', status: 'skipped', logPath: null, logTail: [] }), job()],
  workstationName: 'box-1',
  requestedAt: '2026-12-05T08:00:00.000Z',
  finishedAt: '2026-12-05T08:01:00.000Z',
  durationMs: 61_000,
  ...over,
});

const repo = (r: CiRunDto): CiRepoChecksDto => ({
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
  lastRun: r,
  canRun: false,
});

const log = (over: Partial<CiRunLogDto> = {}): CiRunLogDto => ({
  runId: 'r1',
  job: 1,
  jobName: 'test',
  text: '## step 1 "Test"\nFAIL src/a.test.ts\n## exit 1\n',
  totalBytes: 44,
  shownBytes: 44,
  truncated: false,
  computer: 'box-1',
  ...over,
});

async function open(r: CiRunDto = run()) {
  render(<CiRunResult projectId="p1" repo={repo(r)} />);
  await userEvent.click(screen.getByTestId('ci-view-full-log'));
}

beforeEach(() => {
  state.data = undefined;
  state.error = null;
  state.isFetching = false;
  state.refetch.mockReset();
  state.calls = [];
});

describe('View full log', () => {
  it('shows only for a job with a log on a finished run, next to the unchanged tail and path', () => {
    const { rerender } = render(<CiRunResult projectId="p1" repo={repo(run())} />);
    expect(screen.getAllByTestId('ci-view-full-log')).toHaveLength(1);
    expect(screen.getByTestId('ci-log-tail')).toHaveTextContent('FAIL');
    expect(screen.getByText('/data/logs/ci/r1/1-test.log')).toBeInTheDocument();
    // nothing is read until it is opened
    expect(state.calls).toHaveLength(0);
    rerender(<CiRunResult projectId="p1" repo={repo(run({ status: 'running' }))} />);
    expect(screen.queryByTestId('ci-view-full-log')).toBeNull();
  });

  it('opens the log of that job, read live, with copy and download', async () => {
    state.data = log();
    await open();
    expect(state.calls.at(-1)).toEqual({ projectId: 'p1', runId: 'r1', job: 1, enabled: true });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Full log: test')).toBeInTheDocument();
    expect(within(dialog).getByTestId('ci-full-log').textContent).toBe(log().text);
    expect(within(dialog).queryByTestId('ci-full-log-truncated')).toBeNull();
    expect(within(dialog).getByTestId('ci-full-log-copy')).toBeInTheDocument();
    expect(within(dialog).getByTestId('ci-full-log-download')).toBeInTheDocument();
  });

  it('downloads the text as a file', async () => {
    state.data = log();
    const create = vi.fn(() => 'blob:x');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await open();
    await userEvent.click(screen.getByTestId('ci-full-log-download'));
    expect(create).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('blob:x');
    click.mockRestore();
  });

  it('says when the log was cut and shows both sizes', async () => {
    state.data = log({ truncated: true, totalBytes: 5 * 1024 * 1024, shownBytes: 1024 * 1024 });
    await open();
    const notice = screen.getByTestId('ci-full-log-truncated');
    expect(notice).toHaveTextContent('5.0 MB');
    expect(notice).toHaveTextContent('1.0 MB');
  });

  it('shows a loading line while the computer is asked', async () => {
    state.isFetching = true;
    await open();
    expect(screen.getByTestId('ci-full-log-loading')).toHaveTextContent('Reading the log on box-1');
  });

  it.each([
    ['workstation_offline', 'The computer is offline', true],
    ['timeout', 'No answer in time', true],
    ['ci_log_missing', 'The log is no longer on the computer', false],
    ['runner_outdated', 'The computer needs an update', false],
    ['ci_log_unreadable', 'The log could not be read', false],
  ])('error %s gives a specific message', async (code, title, retry) => {
    state.error = new ApiError(409, code, `server says ${code}`);
    await open();
    const box = screen.getByTestId('ci-full-log-error');
    expect(box).toHaveAttribute('data-code', code);
    expect(box).toHaveTextContent(title);
    expect(box).toHaveTextContent(`server says ${code}`);
    expect(screen.queryByTestId('ci-full-log')).toBeNull();
    const again = screen.queryByTestId('ci-full-log-retry');
    expect(Boolean(again)).toBe(retry);
    if (again) {
      await userEvent.click(again);
      expect(state.refetch).toHaveBeenCalled();
    }
  });
});
