import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentTestRunPayload,
  MergeCheckJobInput,
  MergeCheckJobView,
  MergeCheckResult,
} from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentTestRuns,
  checkTestFilesAtHead,
  type GitLike,
  parseTestFilesParams,
  testFilesRpc,
} from '../src/checks/agent-test-run.ts';
import type { MergeCheckHealth } from '../src/merge-check/service.ts';
import { redactSecrets, registerSecret, unregisterSecret } from '../src/secrets/redact.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@x',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@x',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME: tmpdir(),
};
const git: GitLike = async (cwd, args) => {
  try {
    return { exitCode: 0, stdout: execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }) };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
};
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();

function worktree() {
  const root = mkdtempSync(join(tmpdir(), 'atr-'));
  dirs.push(root);
  g(root, 'init', '-q', '-b', 'card');
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'test', 'a.test.ts'), 'x');
  writeFileSync(join(root, 'src.ts'), 'x');
  symlinkSync('a.test.ts', join(root, 'test', 'link.test.ts'));
  g(root, 'add', '.');
  g(root, 'commit', '-qm', 'c');
  writeFileSync(join(root, 'test', 'new.test.ts'), 'not committed');
  return { root, head: g(root, 'rev-parse', 'HEAD') };
}

const health = (unavailable: string | null) => async (): Promise<MergeCheckHealth> => ({
  version: '1',
  packageDir: '/x',
  unavailable,
  limits: {},
  capabilities: {},
  queue: 0,
});

describe('parseTestFilesParams', () => {
  it('takes files only: a card, a repository or a command is refused', () => {
    expect(parseTestFilesParams({ files: ['./a.test.ts', 'a.test.ts'] })).toEqual({ files: ['a.test.ts'] });
    expect(parseTestFilesParams({ files: ['a.test.ts'], card: 'GWP-1' })).toHaveProperty('error');
    expect(parseTestFilesParams({ files: ['a.test.ts'], cmd: ['sh'] })).toHaveProperty('error');
    expect(parseTestFilesParams({ files: [] })).toHaveProperty('error');
    expect(
      parseTestFilesParams({ files: Array.from({ length: 21 }, (_, i) => `t${i}.test.ts`) }),
    ).toHaveProperty('error');
  });
});

describe('checkTestFilesAtHead', () => {
  it('checks the committed tree, not the file system', async () => {
    const w = worktree();
    const problems = await checkTestFilesAtHead(git, w.root, w.head, [
      'test/a.test.ts',
      '../x.test.ts',
      '/etc/passwd',
      '-x.test.ts',
      'test/link.test.ts',
      'test/new.test.ts',
      'src.ts',
    ]);
    expect(problems).toEqual([
      '../x.test.ts: leaves the repository',
      '/etc/passwd: not relative to the repository',
      '-x.test.ts: starts with "-"',
      'test/link.test.ts: not a regular file (a symlink, a folder or a submodule)',
      'test/new.test.ts: not in the committed card branch (commit it first)',
      'src.ts: not a test file',
    ]);
  });
});

describe('testFilesRpc', () => {
  const base = (over: Partial<Parameters<typeof testFilesRpc>[0]> = {}) => {
    const sent: unknown[] = [];
    return {
      sent,
      input: {
        kind: 'card',
        isDevops: false,
        worktree: undefined as string | undefined,
        params: { files: ['test/a.test.ts'] } as Record<string, unknown>,
        git,
        health: health(null),
        forward: async (p: { files: string[]; headSha: string }) => {
          sent.push(p);
          return { ok: true, result: { runId: 'r' } };
        },
        ...over,
      },
    };
  };
  it('forwards only the files and the committed head', async () => {
    const w = worktree();
    const { input, sent } = base({ worktree: w.root });
    expect(await testFilesRpc(input)).toEqual({ ok: true, result: { runId: 'r' } });
    expect(sent).toEqual([{ files: ['test/a.test.ts'], headSha: w.head }]);
  });
  it('refuses a DevOps or a non-card shift, a refused path and an unavailable service, and sends nothing', async () => {
    const w = worktree();
    for (const over of [
      { kind: 'ba_task' },
      { isDevops: true },
      { worktree: undefined },
      { worktree: w.root, params: { files: ['src.ts'] } },
      { worktree: w.root, params: { files: ['test/a.test.ts'], repo: 'other' } },
      { worktree: w.root, health: health('no cgroup delegation') },
      {
        worktree: w.root,
        health: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
    ]) {
      const { input, sent } = base(over);
      const r = await testFilesRpc(input);
      expect(r.ok).toBe(false);
      expect(sent).toEqual([]);
    }
    const { input } = base({ worktree: w.root, health: health('no cgroup delegation') });
    expect((await testFilesRpc(input)).error).toContain(
      'the test service is not available on this workstation',
    );
  });
});

describe('AgentTestRuns', () => {
  const RUN = '018f0000-0000-7000-8000-000000000042';
  const ID = (n: number) => `018f0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const BASE = 'b'.repeat(40);
  const payload: AgentTestRunPayload = {
    runId: RUN,
    projectId: ID(1),
    projectKey: 'GWP',
    repo: { id: ID(2), name: 'r', remoteUrlNormalized: 'github.com/o/r' },
    baseBranch: 'development',
    card: { ref: 'GWP-9', branch: 'gwp-9', commit: 'c'.repeat(40) },
    tests: [
      {
        suite: {
          name: 'runner',
          repoId: ID(2),
          cwd: 'apps/runner',
          cmd: ['vitest', 'run'],
          handoffCmd: ['vitest', 'run', '{files}'],
          kind: 'unit',
          timeoutMin: 20,
          destructive: false,
          confirmed: true,
        },
        files: ['test/a.test.ts'],
      },
    ],
    testServices: [],
    jobMinutes: 20,
  };
  const result = (secret: string): MergeCheckResult => ({
    jobId: RUN,
    status: 'done',
    reason: null,
    reasonKind: null,
    tested: {
      base: BASE,
      merges: [{ ref: 'GWP-9', commit: 'c'.repeat(40) }],
      commit: 'd'.repeat(40),
      tree: 'e'.repeat(40),
    },
    conflict: null,
    suites: [
      {
        name: 'runner',
        outcome: 'failed',
        reason: null,
        passed: 1,
        failed: 1,
        skipped: 0,
        durationMs: 10,
        failing: [{ file: 'test/a.test.ts', name: 'x', message: `got ${secret}` }],
        outputTail: `tail ${secret}`,
        log: 'runner.log',
        files: ['test/a.test.ts'],
      },
    ],
    attempts: 1,
    startedAt: 0,
    finishedAt: 10,
    durationMs: 10,
  });

  const fakeGit =
    (fail = false): GitLike =>
    async (_cwd, args) => {
      if (args[0] === 'fetch')
        return fail ? { exitCode: 1, stdout: '', stderr: 'no network' } : { exitCode: 0, stdout: '' };
      return { exitCode: 0, stdout: `${BASE}\n` };
    };

  it('submits a request job with the fetched base and jobId = runId, reports progress and re-redacts the logs', async () => {
    const secret = 'sudo-pass-0912';
    registerSecret(secret);
    try {
      const submitted: MergeCheckJobInput[] = [];
      const views: MergeCheckJobView[] = [
        {
          jobId: RUN,
          state: 'running',
          position: null,
          acceptedAt: 0,
          startedAt: 1,
          attempts: 1,
          result: null,
        },
        {
          jobId: RUN,
          state: 'done',
          position: null,
          acceptedAt: 0,
          startedAt: 1,
          attempts: 1,
          result: result(secret),
        },
      ];
      const progress: unknown[] = [];
      const runs = new AgentTestRuns({
        client: () => ({
          submit: async (j) => {
            submitted.push(j);
            return {
              jobId: RUN,
              state: 'queued',
              position: 2,
              acceptedAt: 0,
              startedAt: null,
              attempts: 0,
              result: null,
            };
          },
          get: async () => views.shift() ?? null,
          cancel: async () => true,
          logs: async () => `full log ${secret}`,
        }),
        findRepo: async () => ({ localPath: '/clone' }),
        git: fakeGit(),
        redact: redactSecrets,
        send: (_t, p) => progress.push(p),
      });
      const r = await runs.run(payload);
      expect(submitted[0]).toMatchObject({
        jobId: RUN,
        purpose: 'request',
        base: { branch: 'development', commit: BASE },
        merges: [{ ref: 'GWP-9', branch: 'gwp-9', commit: 'c'.repeat(40) }],
        tests: payload.tests,
        jobMinutes: 20,
      });
      expect(progress).toEqual([
        { runId: RUN, state: 'queued', position: 2 },
        { runId: RUN, state: 'running', position: null },
      ]);
      const text = JSON.stringify(r);
      expect(text).not.toContain(secret);
      expect(r.logs).toEqual([{ suite: 'runner', text: 'full log ***' }]);
      expect(r.result.suites[0]?.outputTail).toBe('tail ***');
    } finally {
      unregisterSecret(secret);
    }
  });

  it('never tests an old base: a failed fetch is not_run / checkout and nothing is submitted', async () => {
    let submitted = 0;
    const runs = new AgentTestRuns({
      client: () => ({
        submit: async () => {
          submitted++;
          throw new Error('x');
        },
        get: async () => null,
        cancel: async () => true,
      }),
      findRepo: async () => ({ localPath: '/clone' }),
      git: fakeGit(true),
      redact: (t) => t,
    });
    const r = await runs.run(payload);
    expect(r.result).toMatchObject({ status: 'not_run', reasonKind: 'checkout' });
    expect(submitted).toBe(0);
  });

  it('answers not_run / unavailable when the service does not take the job', async () => {
    const runs = new AgentTestRuns({
      client: () => ({
        submit: async () => {
          throw new Error('ECONNREFUSED');
        },
        get: async () => null,
        cancel: async () => true,
      }),
      findRepo: async () => ({ localPath: '/clone' }),
      git: fakeGit(),
      redact: (t) => t,
    });
    expect((await runs.run(payload)).result).toMatchObject({ status: 'not_run', reasonKind: 'unavailable' });
  });
});
