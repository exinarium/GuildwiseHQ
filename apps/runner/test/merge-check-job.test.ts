import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeCheckJob } from '@aom/shared';
import { mergeCheckVerdict } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { assertBoxSafe, BOX_BIN, type BoxSpec, boxArgs, prepareBoxDir } from '../src/merge-check/box.ts';
import { runJob, testArgv } from '../src/merge-check/job.ts';
import { type GitRun, mergeOnto } from '../src/merge-check/merge.ts';

const id = (n: number) => `018f0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'mc-job-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
  }).trim();
const git: GitRun = async (cwd, args) => {
  try {
    return {
      exitCode: 0,
      stdout: execFileSync('git', args, {
        cwd,
        env: gitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      stderr: '',
    };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
};

/** A clone with main and two card branches; c3 conflicts with c1 on a.txt. */
function repo() {
  const root = tmp();
  const clone = join(root, 'clone');
  mkdirSync(clone);
  g(clone, 'init', '-q', '-b', 'main');
  writeFileSync(join(clone, 'a.txt'), 'a\n');
  g(clone, 'add', '.');
  g(clone, 'commit', '-qm', 'base');
  const base = g(clone, 'rev-parse', 'HEAD');
  const branch = (name: string, file: string, text: string) => {
    g(clone, 'checkout', '-q', '-b', name, base);
    writeFileSync(join(clone, file), text);
    g(clone, 'add', '.');
    g(clone, 'commit', '-qm', name);
    const sha = g(clone, 'rev-parse', 'HEAD');
    g(clone, 'checkout', '-q', 'main');
    return sha;
  };
  const c1 = branch('c1', 'a.txt', 'one\n');
  const c2 = branch('c2', 'b.txt', 'two\n');
  const c3 = branch('c3', 'a.txt', 'three\n');
  return { root, clone, base, c1, c2, c3 };
}

const worktree = (clone: string, dest: string, commit: string) => {
  g(clone, 'worktree', 'add', '-q', '--detach', dest, commit);
  return dest;
};

describe('mergeOnto', () => {
  it('merges the card branches in order and gives the commit and tree', async () => {
    const r = repo();
    const co = worktree(r.clone, join(r.root, 'co'), r.base);
    const m = await mergeOnto({
      checkout: co,
      clonePath: r.clone,
      git,
      merges: [
        { ref: 'GWP-1', branch: 'c1', commit: r.c1 },
        { ref: 'GWP-2', branch: 'c2', commit: r.c2 },
      ],
    });
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    expect(m.merges.map((x) => x.ref)).toEqual(['GWP-1', 'GWP-2']);
    expect(m.tree).toBe(g(co, 'rev-parse', 'HEAD^{tree}'));
    expect(readFileSync(join(co, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(co, 'b.txt'), 'utf8')).toBe('two\n');
    expect(g(co, 'log', '-1', '--format=%s')).toBe('merge-check GWP-2');
  });

  it('answers a conflict with the card ref and the files, and aborts the merge', async () => {
    const r = repo();
    const co = worktree(r.clone, join(r.root, 'co'), r.base);
    const m = await mergeOnto({
      checkout: co,
      clonePath: r.clone,
      git,
      merges: [
        { ref: 'GWP-1', branch: 'c1', commit: r.c1 },
        { ref: 'GWP-3', branch: 'c3', commit: r.c3 },
      ],
    });
    expect(m).toEqual({ ok: false, conflict: { ref: 'GWP-3', files: ['a.txt'] } });
    expect(g(co, 'status', '--porcelain')).toBe('');
  });
});

describe('testArgv', () => {
  const suite = {
    name: 'u',
    repoId: id(1),
    cwd: '.',
    cmd: ['vitest', 'run'],
    kind: 'unit' as const,
    timeoutMin: 20,
    destructive: false,
    confirmed: true,
  };
  it('runs the whole suite without files and the handoff command with them', () => {
    expect(testArgv({ suite })).toEqual({ argv: ['vitest', 'run'] });
    expect(
      testArgv({ suite: { ...suite, handoffCmd: ['vitest', 'run', '{files}'] }, files: ['a.test.ts'] }),
    ).toEqual({
      argv: ['vitest', 'run', 'a.test.ts'],
    });
  });
  it('never runs the whole suite in place of named files', () => {
    expect(testArgv({ suite, files: ['a.test.ts'] })).toEqual({
      problem: 'this suite has no command to run single files',
    });
    expect(
      'problem' in testArgv({ suite: { ...suite, handoffCmd: ['v', '{files}'] }, files: ['../x.ts'] }),
    ).toBe(true);
  });
});

describe('runJob', () => {
  const sh = (script: string) => ['/bin/sh', '-c', script];
  const mkJob = (
    r: ReturnType<typeof repo>,
    cmd: string[],
    merges: MergeCheckJob['merges'],
  ): MergeCheckJob => ({
    jobId: id(7),
    purpose: 'merge',
    projectId: id(1),
    projectKey: 'GWP',
    repo: { id: id(2), name: 'r', remoteUrlNormalized: 'local/r' },
    base: { branch: 'main', commit: r.base },
    merges,
    tests: [
      {
        suite: {
          name: 'unit',
          repoId: id(2),
          cwd: '.',
          cmd,
          kind: 'unit',
          timeoutMin: 1,
          destructive: false,
          confirmed: true,
        },
      },
    ],
    testServices: [],
  });
  const deps = (r: ReturnType<typeof repo>, over: Record<string, unknown> = {}) => {
    const cg = { killed: 0, removed: 0 };
    const jobDir = join(r.root, 'jobs', id(7));
    mkdirSync(join(jobDir, 'box'), { recursive: true });
    return {
      cg,
      jobDir,
      d: {
        jobDir,
        logDir: join(r.root, 'logs'),
        findRepo: async () => ({ localPath: r.clone }),
        checkout: async (o: { dest: string; commit: string | null }) => {
          worktree(r.clone, o.dest, o.commit as string);
          return {
            path: o.dest,
            commit: o.commit as string,
            cleanup: async () => {
              rmSync(o.dest, { recursive: true, force: true });
              g(r.clone, 'worktree', 'prune');
            },
          };
        },
        git,
        cgroup: () => ({
          kill: () => void cg.killed++,
          remove: () => void cg.removed++,
          oomKilled: () => false,
          wrap: (a: readonly string[]) => [...a],
        }),
        jobMinutes: 60,
        launch: async (o: { argv: string[] }) => ({
          cmd: o.argv[0] as string,
          args: o.argv.slice(1),
          env: { PATH: '/usr/bin:/bin' },
        }),
        prepare: async () => ({ ok: true }),
        services: () => [],
        attempts: 1,
        spawnImpl: spawn,
        ...over,
      },
    };
  };

  it('reports a failing vitest suite with its failing test names, a redacted log and the tested commit', async () => {
    const r = repo();
    const out = [
      ' FAIL  src/a.test.ts > adds',
      'AssertionError: token ghp_0123456789abcdefghijABCDEFGHIJ012345 leaked',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed | 2 passed (3)',
    ].join('\n');
    const { d, cg, jobDir } = deps(r);
    const res = await runJob(
      mkJob(r, sh(`printf '%s\\n' "${out.replace(/"/g, '\\"')}"; exit 1`), [
        { ref: 'GWP-1', branch: 'c1', commit: r.c1 },
      ]),
      d as never,
    );
    expect(res.status).toBe('done');
    expect(res.tested?.base).toBe(r.base);
    expect(res.tested?.merges).toEqual([{ ref: 'GWP-1', commit: r.c1 }]);
    expect(g(r.clone, 'rev-parse', `refs/merge-check/${id(7)}`)).toBe(res.tested?.commit);
    const s = res.suites[0];
    expect(s?.outcome).toBe('failed');
    expect(s?.failing[0]?.file).toBe('src/a.test.ts');
    const log = readFileSync(join(r.root, 'logs', s?.log as string), 'utf8');
    expect(log).not.toContain('ghp_0123456789abcdefghijABCDEFGHIJ012345');
    expect(mergeCheckVerdict(res)).toBe('failed');
    // the checkout and the box folder are gone, the cgroup removed
    expect(existsSync(join(jobDir, 'checkout'))).toBe(false);
    expect(existsSync(join(jobDir, 'box'))).toBe(false);
    expect(cg.removed).toBe(1);
  });

  it('answers a conflict as its own status and runs no suite', async () => {
    const r = repo();
    let launched = false;
    const { d } = deps(r, {
      launch: async () => {
        launched = true;
        throw new Error('no');
      },
    });
    const res = await runJob(
      mkJob(
        r,
        ['true'],
        [
          { ref: 'GWP-1', branch: 'c1', commit: r.c1 },
          { ref: 'GWP-3', branch: 'c3', commit: r.c3 },
        ],
      ),
      d as never,
    );
    expect(res).toMatchObject({
      status: 'conflict',
      conflict: { ref: 'GWP-3', files: ['a.txt'] },
      suites: [],
    });
    expect(launched).toBe(false);
    expect(mergeCheckVerdict(res)).toBe('conflict');
  });

  it('kills a hanging suite at the job time limit and answers timed_out / limit, never green', async () => {
    const r = repo();
    const { d, cg } = deps(r, { jobMinutes: 1 / 20 }); // 3 s: room for the checkout and merge on a busy machine
    const res = await runJob(mkJob(r, ['sleep', '600'], []), d as never);
    expect(res.status).toBe('timed_out');
    expect(res.reasonKind).toBe('limit');
    expect(res.reason).toContain('limit is too small');
    expect(res.suites[0]?.outcome).toBe('timed_out');
    expect(cg.killed).toBeGreaterThan(0);
    expect(mergeCheckVerdict(res)).toBe('no_verdict');
  }, 30_000);

  it('answers not_run / unavailable when the job cgroup cannot be made', async () => {
    const r = repo();
    const { d } = deps(r, {
      cgroup: () => {
        throw new Error('not delegated');
      },
    });
    const res = await runJob(mkJob(r, ['true'], []), d as never);
    expect(res).toMatchObject({ status: 'not_run', reasonKind: 'unavailable' });
  });

  it('answers could_not_run for a named file missing after the merge and runs the present one', async () => {
    const r = repo();
    const launched: string[][] = [];
    const { d } = deps(r, {
      launch: async (o: { argv: string[] }) => {
        launched.push(o.argv);
        return { cmd: 'true', args: [], env: { PATH: '/usr/bin:/bin' } };
      },
    });
    const job = mkJob(r, ['true'], [{ ref: 'GWP-2', branch: 'c2', commit: r.c2 }]);
    const suite = {
      ...(job.tests[0]?.suite as MergeCheckJob['tests'][0]['suite']),
      handoffCmd: ['t', '{files}'],
    };
    const res = await runJob(
      {
        ...job,
        tests: [
          { suite, files: ['b.txt', 'gone.test.ts'] },
          { suite: { ...suite, name: 'other' }, files: ['b.txt'] },
        ],
      },
      d as never,
    );
    expect(res.suites[0]).toMatchObject({
      outcome: 'could_not_run',
      reason: 'named test file not in the merged checkout: gone.test.ts',
      files: ['b.txt', 'gone.test.ts'],
    });
    expect(res.suites[1]?.outcome).toBe('passed');
    expect(launched).toEqual([['t', 'b.txt']]);
    expect(mergeCheckVerdict(res)).toBe('no_verdict');
  });
});

describe('the box', () => {
  const spec = (root: string, over: Partial<BoxSpec> = {}): BoxSpec => ({
    boxDir: join(root, 'data/merge-check/jobs/j/box'),
    checkout: join(root, 'data/merge-check/jobs/j/checkout'),
    gitEntries: [join(root, 'data/repos/r/.git/objects')],
    toolchainDirs: ['/opt/node/bin'],
    cacheRoot: join(root, 'data/cache'),
    mode: 'suite',
    programs: [],
    tmpfsMb: 1024,
    cwd: '.',
    ...over,
  });
  const forbidden = (root: string) => ({
    realHome: join(root, 'home'),
    dataDir: join(root, 'data'),
    allowedInData: [
      join(root, 'data/merge-check/jobs/j'),
      join(root, 'data/repos/r/.git'),
      join(root, 'data/cache'),
    ],
    extra: [join(root, 'data/merge-check/sock')],
  });

  it('binds only the allow-list: no / bind, no home, all namespaces new, the cache read-only for tests', () => {
    const a = boxArgs(spec('/r'), (() => ({ isSymbolicLink: () => true })) as never);
    const binds = a.flatMap((x, i) => (x === '--bind' || x === '--ro-bind' ? [a[i + 1]] : []));
    expect(binds).not.toContain('/');
    expect(binds.some((b) => b?.startsWith('/home'))).toBe(false);
    expect(a).toContain('--unshare-all');
    expect(a).not.toContain('--share-net');
    expect(a).not.toContain('--disable-userns');
    expect(a).not.toContain('--seccomp');
    expect(a.join(' ')).toContain('--ro-bind /r/data/cache /r/data/cache');
    expect(a.join(' ')).toContain(`/r/data/merge-check/jobs/j/box/bin ${BOX_BIN}`);
    expect(a.join(' ')).toContain('--symlink usr/bin /bin');
    expect(
      boxArgs(spec('/r', { mode: 'prepare' }), (() => ({ isSymbolicLink: () => true })) as never).join(' '),
    ).toContain('--bind /r/data/cache /r/data/cache');
  });

  it('accepts the planned binds', () => {
    expect(() => assertBoxSafe(spec('/r'), forbidden('/r'))).not.toThrow();
  });

  it('refuses a bound credential folder, the home, the data dir, the socket folder and a secret file', () => {
    const f = forbidden('/r');
    expect(() => assertBoxSafe(spec('/r', { toolchainDirs: ['/r/home/.ssh'] }), f)).toThrow(/credential/);
    expect(() => assertBoxSafe(spec('/r', { toolchainDirs: ['/r/home/.config/gh/x'] }), f)).toThrow(
      /credential/,
    );
    expect(() => assertBoxSafe(spec('/r', { toolchainDirs: ['/r/home'] }), f)).toThrow(/home|credential/);
    expect(() => assertBoxSafe(spec('/r', { toolchainDirs: ['/r'] }), f)).toThrow();
    expect(() => assertBoxSafe(spec('/r', { toolchainDirs: ['/r/data/secrets'] }), f)).toThrow(/data folder/);
    expect(() => assertBoxSafe(spec('/r', { toolchainDirs: ['/r/data/merge-check/sock'] }), f)).toThrow();
    expect(() => assertBoxSafe(spec('/r', { toolchainDirs: ['/'] }), f)).toThrow();
    const prog = { id: 'claude' as const, state: 'found' as const, dirs: ['/opt/claude'], links: [] };
    expect(() => assertBoxSafe(spec('/r', { programs: [prog] }), f, () => ['claude', '.env'])).toThrow(
      /secret/,
    );
  });

  it('lays out a fresh box folder with home, test root and the program links', () => {
    const root = tmp();
    const box = join(root, 'box');
    prepareBoxDir(box, [
      { id: 'nginx', state: 'found', dirs: [], links: [{ name: 'nginx', target: '/usr/sbin/nginx' }] },
    ]);
    expect(existsSync(join(box, 'tmp/home'))).toBe(true);
    expect(existsSync(join(box, 'tmp/test-root'))).toBe(true);
    expect(readlinkSync(join(box, 'bin', 'nginx'))).toBe('/usr/sbin/nginx');
  });
});
