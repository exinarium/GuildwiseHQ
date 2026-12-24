import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeCheckJob, MergeCheckResult } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { detachedCheckout } from '../src/delivery/checkout.ts';
import { nullLogger } from '../src/log.ts';
import { type BoxForbidden, boxPrograms } from '../src/merge-check/box.ts';
import { mergeCheckCleanupLeft, mergeCheckDropPins, realGit } from '../src/merge-check/main.ts';
import { pinRef } from '../src/merge-check/merge.ts';
import type { ApprovedProgram } from '../src/merge-check/programs.ts';
import { MergeCheckService } from '../src/merge-check/service.ts';
import { JobStore } from '../src/merge-check/store.ts';

const REMOTE = 'github.com/o/r';
const id = (n: number) => `018f0000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'mc-recover-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** A clone with one commit; returns its path and the commit. */
function clone(): { path: string; sha: string } {
  const path = join(tmp(), 'clone');
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'development');
  writeFileSync(join(path, 'a.txt'), 'a\n');
  git(path, 'add', 'a.txt');
  git(path, 'commit', '-q', '-m', 'a');
  return { path, sha: git(path, 'rev-parse', 'HEAD') };
}

const job = (n: number, sha: string): MergeCheckJob => ({
  jobId: id(n),
  purpose: 'merge',
  projectId: id(900),
  projectKey: 'GWP',
  repo: { id: id(901), name: 'r', remoteUrlNormalized: REMOTE },
  base: { branch: 'development', commit: sha },
  merges: [],
  tests: [
    {
      suite: {
        name: 'unit',
        repoId: id(901),
        cwd: '.',
        cmd: ['true'],
        kind: 'unit',
        timeoutMin: 20,
        destructive: false,
        confirmed: true,
      },
    },
  ],
  testServices: [],
});

const done = (jobId: string, attempts: number): MergeCheckResult => ({
  jobId,
  status: 'done',
  reason: null,
  reasonKind: null,
  tested: null,
  conflict: null,
  suites: [],
  attempts,
  startedAt: Date.now(),
  finishedAt: Date.now(),
  durationMs: 1,
});

const settle = async (s: MergeCheckService, jobId: string) => {
  for (let i = 0; i < 400 && s.store.view(jobId)?.state !== 'done'; i++)
    await new Promise((r) => setTimeout(r, 10));
};

describe('merge check after a crash', () => {
  it('runs the cut job again: the worktree entry the crash left in the clone is removed first', async () => {
    const c = clone();
    const findRepo = async (n: string) => (n === REMOTE ? { localPath: c.path } : undefined);
    const root = tmp();
    const dest = join(root, 'merge-check', 'jobs', id(1), 'checkout');
    // the crashed run: a registered worktree at the job path whose folder is gone
    git(c.path, 'worktree', 'add', '-q', '--detach', dest, c.sha);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(join(root, 'merge-check', 'jobs', id(1), 'box', 'tmp'), { recursive: true });
    const first = new JobStore(join(root, 'merge-check'));
    first.submit(job(1, c.sha));
    first.start(id(1));
    // without the cleanup git refuses the same path: the failure the re-run must not hit
    expect(() => git(c.path, 'worktree', 'add', '-q', '--detach', dest, c.sha)).toThrow();

    const cgroups: string[] = [];
    const seen: Array<{ ok: boolean; commit?: string }> = [];
    const s = new MergeCheckService({
      dataDir: root,
      logsDir: join(root, 'logs'),
      version: '1.0.0',
      packageDir: root,
      cleanupLeft: mergeCheckCleanupLeft({
        dataDir: root,
        findRepo,
        removeJobCgroup: (j) => void cgroups.push(j),
        log: nullLogger,
      }),
      run: async (j, o) => {
        const co = await detachedCheckout({
          findRepo,
          remoteUrlNormalized: j.repo.remoteUrlNormalized,
          branch: null,
          commit: j.base.commit,
          dest,
        });
        if ('refused' in co) seen.push({ ok: false });
        else {
          seen.push({ ok: existsSync(join(co.path, 'a.txt')), commit: co.commit });
          await co.cleanup();
        }
        return done(j.jobId, o.attempts);
      },
      unavailable: () => null,
      health: () => ({ limits: {}, capabilities: {} }),
    });
    await s.recover();
    await settle(s, id(1));
    expect(cgroups).toEqual([id(1)]);
    expect(existsSync(join(root, 'merge-check', 'jobs', id(1), 'box'))).toBe(false);
    expect(seen).toEqual([{ ok: true, commit: c.sha }]);
    expect(s.store.view(id(1))?.result).toMatchObject({ status: 'done', attempts: 2 });
    expect(git(c.path, 'worktree', 'list', '--porcelain')).not.toContain(dest);
  });

  it('removes a checkout folder the crash left in place together with its worktree entry', async () => {
    const c = clone();
    const root = tmp();
    const dest = join(root, 'merge-check', 'jobs', id(2), 'checkout');
    git(c.path, 'worktree', 'add', '-q', '--detach', dest, c.sha);
    await mergeCheckCleanupLeft({
      dataDir: root,
      findRepo: async () => ({ localPath: c.path }),
      removeJobCgroup: () => undefined,
      log: nullLogger,
    })(id(2), job(2, c.sha));
    expect(existsSync(dest)).toBe(false);
    expect(git(c.path, 'worktree', 'list', '--porcelain')).not.toContain(dest);
  });
});

describe('merge check prune', () => {
  it('drops refs/merge-check/<jobId> of a pruned job from the clone', async () => {
    const c = clone();
    const findRepo = async (n: string) => (n === REMOTE ? { localPath: c.path } : undefined);
    const root = tmp();
    git(c.path, 'update-ref', pinRef(id(3)), c.sha);
    git(c.path, 'update-ref', pinRef(id(4)), c.sha);
    let now = Date.now();
    const s = new MergeCheckService({
      dataDir: root,
      logsDir: join(root, 'logs'),
      version: '1.0.0',
      packageDir: root,
      now: () => now,
      cleanupLeft: async () => undefined,
      pruned: mergeCheckDropPins({ findRepo, git: realGit }),
      run: async (j, o) => ({ ...done(j.jobId, o.attempts), finishedAt: now }),
      unavailable: () => null,
      health: () => ({ limits: {}, capabilities: {} }),
    });
    await s.handle('POST', '/v1/jobs', job(3, c.sha));
    await settle(s, id(3));
    expect(git(c.path, 'for-each-ref', 'refs/merge-check/')).toContain(id(3));
    // fifteen days on, the next finished job prunes job 3 (beyond the keep time) and its pin
    now += 15 * 86_400_000;
    await s.handle('POST', '/v1/jobs', job(4, c.sha));
    await settle(s, id(4));
    for (let i = 0; i < 100 && git(c.path, 'for-each-ref', 'refs/merge-check/').includes(id(3)); i++)
      await new Promise((r) => setTimeout(r, 10));
    const refs = git(c.path, 'for-each-ref', '--format=%(refname)', 'refs/merge-check/');
    expect(refs).not.toContain(id(3));
    expect(refs).toContain(id(4));
    expect(s.store.view(id(3))).toBeUndefined();
  });

  it('keeps going when a pruned job has no clone', async () => {
    const calls: string[] = [];
    await mergeCheckDropPins({
      findRepo: async () => undefined,
      git: async (_c, args) => {
        calls.push(args.join(' '));
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    })([job(5, 'a'.repeat(40))]);
    expect(calls).toEqual([]);
  });
});

describe('boxPrograms', () => {
  const f: BoxForbidden = { realHome: '/home/o', dataDir: '/data', allowedInData: [], extra: [] };
  const prog = (pid: ApprovedProgram['id'], dirs: string[]): ApprovedProgram => ({
    id: pid,
    state: 'found',
    dirs,
    links: [],
  });

  it('leaves out a program installed under a credential folder and keeps the others', () => {
    const r = boxPrograms(
      [prog('claude', ['/home/o/.claude/local']), prog('codex', ['/opt/codex']), prog('nginx', [])],
      f,
    );
    expect(r.programs.map((p) => p.id)).toEqual(['codex', 'nginx']);
    expect(r.refused).toHaveLength(1);
    expect(r.refused[0]).toContain('claude');
  });
});
