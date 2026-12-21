import { describe, expect, it } from 'vitest';
import { collectHostedCiEvidence, type HostedApi } from '../src/ci/hosted-evidence.ts';

const SHA = 'e'.repeat(40);
const LOG = [
  '2026-12-20T10:00:00.0000000Z > @aom/server@1.0.0 test /w/apps/server',
  '2026-12-20T10:00:01.0000000Z  ✓ test/a.test.ts (3 tests) 5ms',
  '2026-12-20T10:00:01.0000000Z  ✓ test/other.test.ts (3 tests) 5ms',
  '2026-12-20T10:00:02.0000000Z  Test Files  2 passed (2)',
].join('\n');
const packages = { '@aom/server': 'apps/server' };

function api(over: {
  runs?: unknown[];
  ancestors?: Record<string, boolean>;
  logError?: boolean;
}): HostedApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async json(path) {
      calls.push(path);
      if (path.includes('/actions/runs?')) return { workflow_runs: over.runs ?? [] };
      if (path.includes('/jobs'))
        return { jobs: [{ id: 9, name: 'Server', conclusion: 'success', html_url: 'https://gh/job/9' }] };
      throw new Error(`unexpected ${path}`);
    },
    async text() {
      if (over.logError) throw new Error('410 gone');
      return LOG;
    },
    async isAncestor(base) {
      return over.ancestors?.[base] ?? false;
    },
  };
}
const run = (extra: Record<string, unknown> = {}) => ({
  id: 1,
  head_sha: SHA,
  event: 'push',
  name: 'CI',
  workflow_id: 7,
  created_at: '2026-12-20T09:00:00Z',
  html_url: 'https://gh/run/1',
  ...extra,
});
const input = (a: HostedApi) => ({
  api: a,
  fullName: 'o/r',
  commit: SHA,
  packages,
  onlyFiles: ['apps/server/test/a.test.ts'],
});

describe('collectHostedCiEvidence', () => {
  it('accepts a push run, reads the job log and keeps only the failing files', async () => {
    const r = await collectHostedCiEvidence(input(api({ runs: [run()] })));
    expect(r.state).toBe('result');
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]).toMatchObject({ status: 'passed', url: 'https://gh/job/9', filesComplete: true });
    expect(r.jobs[0]!.files.map((f) => f.path)).toEqual(['apps/server/test/a.test.ts']);
  });
  it('ignores a run for another head_sha', async () => {
    const r = await collectHostedCiEvidence(input(api({ runs: [run({ head_sha: 'f'.repeat(40) })] })));
    expect(r.state).toBe('none');
  });
  it('accepts a pull request run only when its base is an ancestor of the commit', async () => {
    const pr = run({ event: 'pull_request', pull_requests: [{ base: { sha: 'b'.repeat(40) } }] });
    expect(
      (await collectHostedCiEvidence(input(api({ runs: [pr], ancestors: { ['b'.repeat(40)]: true } }))))
        .state,
    ).toBe('result');
    const rejected = await collectHostedCiEvidence(input(api({ runs: [pr] })));
    expect(rejected.state).toBe('none');
    expect(rejected.detail).toContain('tested a merge with');
  });
  it('rejects a pull request run from a fork (no pull_requests)', async () => {
    const r = await collectHostedCiEvidence(
      input(api({ runs: [run({ event: 'pull_request', pull_requests: [] })] })),
    );
    expect(r.state).toBe('none');
  });
  it('keeps the detail within 300 characters with many rejected runs', async () => {
    const runs = Array.from({ length: 30 }, (_, n) =>
      run({ id: n + 1, workflow_id: n + 100, event: 'pull_request', pull_requests: [] }),
    );
    const r = await collectHostedCiEvidence(input(api({ runs })));
    expect(r.state).toBe('none');
    expect(r.detail!.length).toBeLessThanOrEqual(300);
  });
  it('an unreadable log gives an incomplete job, never per-file evidence', async () => {
    const r = await collectHostedCiEvidence(input(api({ runs: [run()], logError: true })));
    expect(r.jobs[0]).toMatchObject({ filesComplete: false, files: [] });
  });
  it('an API error is unavailable; a short commit is refused', async () => {
    const bad: HostedApi = {
      json: async () => {
        throw new Error('403');
      },
      text: async () => '',
      isAncestor: async () => false,
    };
    expect((await collectHostedCiEvidence(input(bad))).state).toBe('unavailable');
    expect((await collectHostedCiEvidence({ ...input(bad), commit: 'abc1234' })).state).toBe('unavailable');
  });
});
