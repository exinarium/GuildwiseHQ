import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import {
  CHECKOUTS_DIR,
  createCheckoutRoot,
  newCheckoutRootName,
  sweepCheckoutRoots,
} from '../src/review/benchmark/card-stage.ts';
import {
  holdBenchmarkLease,
  LEASE_NO_IDENTITY_MAX_MS,
  type LeaseDeps,
  type LeaseRecord,
  leasesDir,
  liveBenchmarkLeases,
  parseLease,
  sweepBenchmarkLeases,
  sweepDeadLeaseAgents,
} from '../src/review/benchmark-lease.ts';
import { sweepPrReviewAgents } from '../src/review/pr-review-commands.ts';
import { sweepReviewRuns } from '../src/review/reviewer-sandbox.ts';
import { procStartTime, procStartTimeSync } from '../src/runs/proc.ts';
import { orphanSessionPids } from '../src/shifts/orphans.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const RUN_LIVE = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const RUN_DEAD = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
const RUN_LEFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c3';
const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789d4';
const tmpName = (runId: string) => `aom-r-${createHash('sha256').update(runId).digest('hex').slice(0, 10)}`;

let savedTmpRoot: string | undefined;
let base: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  base = tmp();
  savedTmpRoot = process.env.AOM_AGENT_TMP_ROOT;
  process.env.AOM_AGENT_TMP_ROOT = join(base, 'agent-tmp');
  mkdirSync(process.env.AOM_AGENT_TMP_ROOT, { recursive: true });
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  if (savedTmpRoot === undefined) delete process.env.AOM_AGENT_TMP_ROOT;
  else process.env.AOM_AGENT_TMP_ROOT = savedTmpRoot;
});

/** A process that keeps running until the test ends: the owner of a live lease. */
async function sleeper(): Promise<number> {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
  children.push(c);
  await new Promise<void>((r) => c.once('spawn', () => r()));
  return c.pid as number;
}

/** The pid of a process that has ended. */
const deadPid = (): number => spawnSync(process.execPath, ['-e', '0']).pid as number;

function writeLease(root: string, rec: Partial<LeaseRecord> & { pid: number }, name?: string): string {
  const dir = leasesDir({ root });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name ?? `${rec.pid}-0123abcd.json`);
  const full: LeaseRecord = {
    schema: 1,
    startTime: procStartTimeSync(rec.pid),
    startedAt: new Date().toISOString(),
    target: 'pr-review',
    runIds: [],
    agentIds: [],
    checkoutRoots: [],
    ...rec,
  };
  writeFileSync(file, JSON.stringify(full));
  return file;
}

describe('procStartTimeSync', () => {
  it('reads the same start time as procStartTime; null for a pid that is not running', async () => {
    const pid = await sleeper();
    expect(procStartTimeSync(pid)).not.toBeNull();
    expect(procStartTimeSync(pid)).toBe(await procStartTime(pid));
    expect(procStartTimeSync(process.pid)).toBe(await procStartTime(process.pid));
    expect(procStartTimeSync(deadPid())).toBeNull();
    expect(procStartTimeSync(0)).toBeNull();
  });
});

describe('holdBenchmarkLease (the benchmark side)', () => {
  it('writes a 0600 lease naming this process before add returns; release removes it once', () => {
    const paths = runnerPaths(join(base, 'runner'));
    const exitHooks = process.listenerCount('exit');
    const lease = holdBenchmarkLease(paths, 'card-review');
    expect(process.listenerCount('exit')).toBe(exitHooks + 1);
    expect(statSync(lease.file).mode & 0o777).toBe(0o600);
    expect(statSync(leasesDir(paths)).mode & 0o777).toBe(0o700);
    lease.add({ runIds: [RUN_LIVE], agentIds: [AGENT], checkoutRoots: ['0123456789ab'] });
    const rec = parseLease(readFileSync(lease.file, 'utf8'));
    expect(rec).toMatchObject({
      pid: process.pid,
      startTime: procStartTimeSync(process.pid),
      target: 'card-review',
      runIds: [RUN_LIVE],
      agentIds: [AGENT],
      checkoutRoots: ['0123456789ab'],
    });
    // a second add of the same id does not repeat it; no temp file is left behind
    lease.add({ runIds: [RUN_LIVE, RUN_DEAD] });
    expect(parseLease(readFileSync(lease.file, 'utf8'))?.runIds).toEqual([RUN_LIVE, RUN_DEAD]);
    expect(readdirSync(leasesDir(paths))).toEqual([lease.file.split('/').pop()]);
    // the runner sees what it holds
    const keep = liveBenchmarkLeases(paths);
    expect([...keep.pids]).toEqual([process.pid]);
    expect(keep.runIds.has(RUN_DEAD)).toBe(true);
    expect(keep.agentIds.has(AGENT)).toBe(true);
    expect(keep.agentIds.has(`pr-review-${RUN_LIVE}`)).toBe(true);
    expect(keep.checkoutRoots.has('0123456789ab')).toBe(true);
    lease.release();
    expect(existsSync(lease.file)).toBe(false);
    expect(process.listenerCount('exit')).toBe(exitHooks);
    expect(() => lease.release()).not.toThrow();
    expect(liveBenchmarkLeases(paths).runIds.size).toBe(0);
  });

  it('refuses an id or root that is not one (nothing outside the owned names can be leased)', () => {
    const paths = runnerPaths(join(base, 'runner'));
    const lease = holdBenchmarkLease(paths, 'pr-review');
    try {
      expect(() => lease.add({ runIds: ['../worktrees'] })).toThrow(/run id/);
      expect(() => lease.add({ agentIds: ['x'] })).toThrow(/agent id/);
      expect(() => lease.add({ checkoutRoots: ['../../etc'] })).toThrow(/checkout root/);
    } finally {
      lease.release();
    }
  });
});

describe('liveBenchmarkLeases / sweepBenchmarkLeases (the runner side)', () => {
  const deps = (over: Partial<LeaseDeps> = {}): LeaseDeps => ({
    isAlive: () => true,
    startTime: () => 'T1',
    now: () => Date.parse('2026-12-23T12:00:00Z'),
    ...over,
  });

  it('a lease whose pid has ended, or whose pid now has another start time, keeps nothing and is removed', async () => {
    const root = join(base, 'runner');
    const live = await sleeper();
    const liveFile = writeLease(root, { pid: live, runIds: [RUN_LIVE] });
    const deadFile = writeLease(root, { pid: deadPid(), startTime: '1', runIds: [RUN_DEAD] });
    const reusedFile = writeLease(
      root,
      { pid: live, startTime: 'not-its-start', runIds: [RUN_LEFT] },
      `${live}-ffffffff.json`,
    );
    const keep = liveBenchmarkLeases({ root });
    expect([...keep.runIds]).toEqual([RUN_LIVE]);
    expect(sweepBenchmarkLeases({ root })).toBe(2);
    expect(existsSync(liveFile)).toBe(true);
    expect(existsSync(deadFile)).toBe(false);
    expect(existsSync(reusedFile)).toBe(false);
  });

  it('a lease without a start time keeps things for 72 hours at most', () => {
    const root = join(base, 'runner');
    const now = Date.parse('2026-12-23T12:00:00Z');
    writeLease(root, {
      pid: 4242,
      startTime: null,
      startedAt: new Date(now - 1000).toISOString(),
      runIds: [RUN_LIVE],
    });
    writeLease(
      root,
      {
        pid: 4243,
        startTime: null,
        startedAt: new Date(now - LEASE_NO_IDENTITY_MAX_MS - 1).toISOString(),
        runIds: [RUN_DEAD],
      },
      '4243-0123abcd.json',
    );
    const d = deps({ now: () => now });
    expect([...liveBenchmarkLeases({ root }, d).runIds]).toEqual([RUN_LIVE]);
    expect(sweepBenchmarkLeases({ root }, d)).toBe(1);
    expect(readdirSync(leasesDir({ root }))).toEqual(['4242-0123abcd.json']);
  });

  it('an unparsable lease, a symlinked lease and invalid entries keep nothing; old temp files go', () => {
    const root = join(base, 'runner');
    const dir = leasesDir({ root });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '4242-0123abcd.json'), '{not json');
    const target = join(base, 'elsewhere.json');
    writeFileSync(
      target,
      JSON.stringify({
        schema: 1,
        pid: 4244,
        startTime: 'T1',
        startedAt: new Date().toISOString(),
        runIds: [RUN_LEFT],
      }),
    );
    symlinkSync(target, join(dir, '4244-0123abcd.json'));
    writeLease(
      root,
      {
        pid: 4245,
        startTime: 'T1',
        runIds: ['../../worktrees', RUN_LIVE],
        checkoutRoots: ['xyz', '0123456789ab'],
      },
      '4245-0123abcd.json',
    );
    writeFileSync(join(dir, '.4245-0123abcd.json.4245.tmp'), '{}');
    utimesSync(join(dir, '.4245-0123abcd.json.4245.tmp'), new Date(0), new Date(0));
    writeFileSync(join(dir, 'notes.txt'), 'left alone');
    const d = deps({ now: () => Date.now() });
    const keep = liveBenchmarkLeases({ root }, d);
    expect([...keep.runIds]).toEqual([RUN_LIVE]);
    expect([...keep.checkoutRoots]).toEqual(['0123456789ab']);
    expect(sweepBenchmarkLeases({ root }, d)).toBe(3);
    expect(readdirSync(dir).sort()).toEqual(['4245-0123abcd.json', 'notes.txt']);
    expect(existsSync(target)).toBe(true); // the link went, never its target
  });
});

describe('sweepReviewRuns with benchmark leases', () => {
  /** A run's folders as the PR-review path makes them: reviews/<id>/checkout and the aom-r-<hash> tmp dir. */
  function runFolders(paths: ReturnType<typeof runnerPaths>, runId: string): { dir: string; tmpDir: string } {
    const dir = join(paths.reviews, runId);
    mkdirSync(join(dir, 'checkout'), { recursive: true });
    writeFileSync(join(dir, 'checkout', 'a.txt'), 'x');
    const tmpDir = join(process.env.AOM_AGENT_TMP_ROOT as string, tmpName(runId));
    mkdirSync(tmpDir);
    return { dir, tmpDir };
  }

  it('keeps a running benchmark’s run, removes a dead benchmark’s run and an unmarked leftover', async () => {
    const paths = runnerPaths(join(base, 'runner'));
    const live = runFolders(paths, RUN_LIVE);
    const dead = runFolders(paths, RUN_DEAD);
    const left = runFolders(paths, RUN_LEFT);
    writeLease(paths.root, { pid: await sleeper(), runIds: [RUN_LIVE] });
    writeLease(paths.root, { pid: deadPid(), startTime: '1', runIds: [RUN_DEAD] }, '1-0123abcd.json');
    const removed = await sweepReviewRuns(paths);
    expect(removed).toBe(4);
    expect(existsSync(join(live.dir, 'checkout', 'a.txt'))).toBe(true);
    expect(existsSync(live.tmpDir)).toBe(true);
    for (const d of [dead.dir, dead.tmpDir, left.dir, left.tmpDir]) expect(existsSync(d)).toBe(false);
  });

  it('reads the leases after listing the folders (a lease written meanwhile still keeps its run)', async () => {
    const paths = runnerPaths(join(base, 'runner'));
    const run = runFolders(paths, RUN_LIVE);
    const seen: string[] = [];
    const removed = await sweepReviewRuns(paths, [], () => {
      seen.push(...readdirSync(paths.reviews));
      return { runIds: new Set([RUN_LIVE]) };
    });
    expect(seen).toEqual([RUN_LIVE]);
    expect(removed).toBe(0);
    expect(existsSync(run.dir)).toBe(true);
  });

  it('sweepPrReviewAgents keeps the agent folder of a leased run and wipes a leftover one', async () => {
    const paths = runnerPaths(join(base, 'runner'));
    for (const id of [RUN_LIVE, RUN_LEFT])
      mkdirSync(join(paths.agentDir(`pr-review-${id}`), 'claude'), { recursive: true });
    writeLease(paths.root, { pid: await sleeper(), runIds: [RUN_LIVE] });
    expect(await sweepPrReviewAgents(paths)).toBe(1);
    expect(existsSync(paths.agentDir(`pr-review-${RUN_LIVE}`))).toBe(true);
    expect(existsSync(paths.agentDir(`pr-review-${RUN_LEFT}`))).toBe(false);
  });
});

describe('sweepCheckoutRoots (the card-review checkout roots)', () => {
  it('keeps a leased root, removes an unleased one, leaves other names and symlinks alone', () => {
    const root = join(base, 'runner');
    const keptName = newCheckoutRootName();
    const kept = createCheckoutRoot(root, keptName);
    writeFileSync(join(kept, 'f'), 'x');
    const gone = createCheckoutRoot(root);
    writeFileSync(join(gone, 'f'), 'x');
    const checkouts = join(root, CHECKOUTS_DIR);
    mkdirSync(join(checkouts, 'not-a-root'));
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'x');
    symlinkSync(outside, join(checkouts, 'abcdefabcdef'));
    expect(sweepCheckoutRoots(root, () => new Set([keptName]))).toBe(1);
    expect(existsSync(join(kept, 'f'))).toBe(true);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(join(checkouts, 'not-a-root'))).toBe(true);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    expect(existsSync(join(checkouts, 'abcdefabcdef'))).toBe(true);
  });

  it('a root of a dead benchmark is removed; no folder at all is no error', async () => {
    const root = join(base, 'runner');
    expect(sweepCheckoutRoots(root, () => new Set())).toBe(0);
    const name = newCheckoutRootName();
    createCheckoutRoot(root, name);
    writeLease(root, { pid: deadPid(), startTime: '1', checkoutRoots: [name] }, '1-0123abcd.json');
    expect(sweepCheckoutRoots(root, () => liveBenchmarkLeases({ root }).checkoutRoots)).toBe(1);
    expect(existsSync(join(root, CHECKOUTS_DIR, name))).toBe(false);
  });

  it('a root the lease names is created only by name; a bad name is refused', () => {
    expect(() => createCheckoutRoot(join(base, 'runner'), '../escape000')).toThrow(/checkout root/);
  });
});

describe('sweepDeadLeaseAgents: the agent folders of a killed card-review benchmark', () => {
  const id = (n: string) => `019e3f6a-7b1c-7a2d-8c3e-0123456789${n}`;
  const [A, B, C, D, E, P] = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map(id) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];

  it('removes only the ids a dead card-review lease names; live, persisted, pr-review and other folders stay', async () => {
    const paths = runnerPaths(join(base, 'runner'));
    for (const x of [A, B, C, D, E, P]) mkdirSync(join(paths.agentDir(x), 'home'), { recursive: true });
    // a symlink inside a removed folder pointing outside: the target stays
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'x');
    symlinkSync(outside, join(paths.agentDir(A), 'home', 'link'));
    writeLease(
      paths.root,
      { pid: deadPid(), startTime: '1', target: 'card-review', agentIds: [A, B, D] },
      '11-aaaaaaaa.json',
    );
    writeLease(
      paths.root,
      { pid: await sleeper(), target: 'card-review', agentIds: [C] },
      '12-bbbbbbbb.json',
    );
    writeLease(
      paths.root,
      { pid: deadPid(), startTime: '1', target: 'pr-review', agentIds: [P] },
      '13-cccccccc.json',
    );

    const n = await sweepDeadLeaseAgents(paths, () => new Set([D, ...liveBenchmarkLeases(paths).agentIds]));
    expect(n).toBe(2);
    expect(existsSync(paths.agentDir(A))).toBe(false);
    expect(existsSync(paths.agentDir(B))).toBe(false);
    for (const x of [C, D, E, P]) expect(existsSync(paths.agentDir(x))).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('x');
    // the lease files themselves are left to sweepBenchmarkLeases
    expect(readdirSync(leasesDir(paths)).sort()).toEqual([
      '11-aaaaaaaa.json',
      '12-bbbbbbbb.json',
      '13-cccccccc.json',
    ]);
  });

  it('no leases, or no folder at all, is no error', async () => {
    const paths = runnerPaths(join(base, 'runner2'));
    expect(await sweepDeadLeaseAgents(paths, () => new Set())).toBe(0);
    writeLease(paths.root, { pid: deadPid(), startTime: '1', target: 'card-review', agentIds: [A] });
    expect(await sweepDeadLeaseAgents(paths, () => new Set())).toBe(0);
  });
});

describe('orphanSessionPids: a running benchmark’s session is spared', () => {
  const root = '/data/runner';
  const env = (pid: number) =>
    [30, 40].includes(pid) ? [`AOM_SHIFT_ENV_FILE=/data/runner/session-env/s${pid}/env.json`] : [];

  it('skips a session under a spared pid with its tree; an orphan reparented elsewhere is still found', () => {
    const procs = [
      { pid: 25, ppid: 1 }, // the benchmark process (spared)
      { pid: 30, ppid: 25 }, // its reviewer session
      { pid: 31, ppid: 30 }, // a sandboxed command of that session
      { pid: 40, ppid: 1 }, // a session a crashed runner left (reparented to init)
      { pid: 41, ppid: 40 },
      { pid: process.pid, ppid: 1 },
    ];
    expect(orphanSessionPids(root, procs, env, new Set([25])).sort()).toEqual([40, 41]);
    // without the spare set both are orphans (today's behaviour)
    expect(orphanSessionPids(root, procs, env).sort()).toEqual([30, 31, 40, 41]);
  });
});
