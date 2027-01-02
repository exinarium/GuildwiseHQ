import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { RuntimeSession, ShiftStartInput } from '../src/adapters/types.ts';
import {
  type CardWorktreeSnapshot,
  enforceCardFence,
  listCardWorktrees,
  snapshotCardWorktrees,
} from '../src/devops/card-fence.ts';
import { type RunnerPaths, runnerPaths } from '../src/paths.ts';
import {
  CHECKOUTS_DIR,
  createCheckoutRoot,
  removeCheckoutRoot,
  sweepCheckoutRoots,
} from '../src/review/benchmark/card-stage.ts';
import { BenchmarkInterrupted, type RunDeps, reviewBenchmarkRun } from '../src/review/benchmark/cli.ts';
import { cardReviewFingerprint } from '../src/review/benchmark/fingerprint.ts';
import { type BenchSet, loadSet } from '../src/review/benchmark/manifest.ts';
import type { BenchmarkResult } from '../src/review/benchmark/report.ts';
import { type BenchmarkOptions, RunInterrupted, runBenchmark } from '../src/review/benchmark/run.ts';
import { stageRoot } from '../src/review/benchmark/stage.ts';
import { type BenchmarkKeep, leasesDir, liveBenchmarkLeases } from '../src/review/benchmark-lease.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

cleanupTmp();

// TCP only: the scripted reviewer posts over HTTP like `aom` does, and some command sandboxes refuse Unix sockets
vi.mock('../src/review/benchmark/card-run.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/review/benchmark/card-run.ts')>();
  const { IpcServer } = await import('../src/ipc/server.ts');
  return {
    ...real,
    startCardIpc: async () => {
      const ipc = new IpcServer();
      await ipc.start();
      return ipc;
    },
  };
});

const SET_ROOT = join(import.meta.dirname, '../../../benchmarks/review-defects');

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  });

/**
 * Every path under `dir` with a hash of its content (sorted): equal lists mean nothing was added, removed or changed.
 * A worktree's `.git/index` is git's own stat cache, rewritten by any `git status` (the fence runs one), so only its
 * presence counts.
 */
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(dir, p);
      const st = statSync(p);
      if (st.isDirectory()) {
        out.push(`${rel}/`);
        walk(p);
      } else if (rel.endsWith('/.git/index')) out.push(rel);
      else out.push(`${rel} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(dir);
  return out.sort();
}

/** A data dir with one real-looking card worktree in the live worktrees folder, so the fence has something to watch. */
function dataDir(): { paths: RunnerPaths; seeded: string } {
  const paths = runnerPaths(tmp('aom-bench-iso-data-'));
  const seeded = paths.worktreePath('GWP', 'GWP-1', randomUUID());
  mkdirSync(seeded, { recursive: true });
  git(seeded, ['init', '-q', '-b', 'main']);
  writeFileSync(join(seeded, 'a.txt'), 'a\n');
  git(seeded, ['add', '.']);
  git(seeded, ['commit', '-q', '-m', 'one']);
  return { paths, seeded };
}

const checkoutsOf = (paths: RunnerPaths) => join(paths.root, CHECKOUTS_DIR);

const changesOn = (ctl: Ctl) =>
  ctl.post('/v1/report', {
    report: {
      kind: 'outcome',
      outcomeId: 'changes',
      note: 'src/money/money.ts:31 rounds every share down, so the shares do not add up to the total when it does not divide evenly.',
      data: { risk: 'medium', riskAnalysis: 'Bills are short by the remainder.' },
    },
  });

describe('card-review benchmark: a checkout root of its own', () => {
  let set: BenchSet;
  beforeAll(() => {
    set = loadSet(SET_ROOT, { caseIds: ['edge-01'] });
  });

  const opts = (
    paths: RunnerPaths,
    adapter: ScriptedAdapter,
    extra: Partial<BenchmarkOptions> = {},
  ): BenchmarkOptions => ({
    set,
    models: [{ runtime: adapter.id, model: 'opus' }],
    samples: 1,
    out: tmp('aom-bench-iso-out-'),
    paths,
    adapters: new Map([[adapter.id, adapter]]),
    sandboxState: () => ({ state: 'enforced', reason: 'test' }),
    timeoutMs: 60_000,
    target: 'card-review',
    ...extra,
  });

  it('creates nothing in the live worktrees folder, so the DevOps card fence finds nothing (during and after)', async () => {
    const { paths, seeded } = dataDir();
    const before: CardWorktreeSnapshot = await snapshotCardWorktrees(paths.worktrees);
    const treeBefore = tree(paths.worktrees);
    const worktreesBefore = git(seeded, ['worktree', 'list', '--porcelain']);
    const fence = (root: string, snap: CardWorktreeSnapshot) =>
      enforceCardFence({ root, before: snap, shiftId: randomUUID(), usedByOthers: () => false });
    const seen: {
      cwd?: string;
      listed?: string[];
      during?: unknown[];
      control?: unknown[];
    } = {};
    const adapter = new ScriptedAdapter(async (input, ctl) => {
      seen.cwd = input.cwd;
      seen.listed = listCardWorktrees(paths.worktrees);
      seen.during = await fence(paths.worktrees, before);
      // positive control: the same fence over the run's own root would flag the checkout
      seen.control = await fence(join(input.cwd, '..', '..'), new Map());
      expect((await changesOn(ctl)).json.accepted).toBe(true);
      return { finalText: 'done' };
    });
    const o = opts(paths, adapter);
    const result = (await runBenchmark(o)) as BenchmarkResult;

    // during the run: the checkout sat under the run's own root, never in the watched folder
    expect(seen.cwd?.startsWith(`${checkoutsOf(paths)}/`)).toBe(true);
    expect(relative(checkoutsOf(paths), seen.cwd as string).split('/')[0]).toMatch(/^[0-9a-f]{12}$/);
    expect(seen.cwd?.startsWith(paths.worktrees)).toBe(false);
    expect(seen.listed).toEqual([seeded]);
    expect(seen.during).toEqual([]);
    expect(seen.control).toHaveLength(1);

    // after the run: the fence still finds nothing, and the watched folder is exactly as it was
    expect(await fence(paths.worktrees, before)).toEqual([]);
    expect(tree(paths.worktrees)).toEqual(treeBefore);
    expect(git(seeded, ['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);

    // no git worktree registrations in the staged repositories (the checkouts are clones)
    const stageDir = stageRoot(paths.root, set.checksum);
    const staged = JSON.parse(readFileSync(join(stageDir, 'card-staged.json'), 'utf8')) as Record<
      string,
      { host: string }
    >;
    const host = staged['edge-01']?.host as string;
    for (const repo of [host, join(host, '..', 'seed')]) {
      const list = git(repo, ['worktree', 'list', '--porcelain']);
      expect(list.match(/^worktree /gm)).toHaveLength(1);
    }

    // the root is gone, the results are written and scored as before
    expect(existsSync(join(seen.cwd as string, '..', '..'))).toBe(false);
    expect(existsSync(checkoutsOf(paths))).toBe(false);
    expect(existsSync(join(o.out, 'report.md'))).toBe(true);
    expect(existsSync(join(o.out, 'result.json'))).toBe(true);
    expect(result.meta.target).toBe('card-review');
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0]?.caseId).toBe('edge-01');
    expect(result.samples[0]?.decision).toBe('changes');
    expect(result.samples[0]?.verdict).toBe('caught');
  }, 120_000);

  it('removes the root when a case errors, and still writes the report', async () => {
    const { paths } = dataDir();
    class Failing extends ScriptedAdapter {
      override async start(_input: ShiftStartInput): Promise<RuntimeSession> {
        throw new Error('the runtime would not start');
      }
    }
    const adapter = new Failing(async () => ({}));
    const o = opts(paths, adapter);
    const treeBefore = tree(paths.worktrees);
    const result = await runBenchmark(o);
    expect(result.samples[0]?.verdict).toBe('errored');
    expect(existsSync(join(o.out, 'report.md'))).toBe(true);
    expect(existsSync(join(o.out, 'result.json'))).toBe(true);
    expect(existsSync(checkoutsOf(paths))).toBe(false);
    expect(tree(paths.worktrees)).toEqual(treeBefore);
  }, 120_000);

  it('removes the root when the run itself throws', async () => {
    const { paths } = dataDir();
    const exitListeners = process.listenerCount('exit');
    let rootDuring: string[] = [];
    const adapter = new ScriptedAdapter(async () => ({}));
    const o = opts(paths, adapter, {
      log: (line) => {
        if (line.includes('reviewing')) {
          rootDuring = readdirSync(checkoutsOf(paths));
          throw new Error('log failed');
        }
      },
    });
    await expect(runBenchmark(o)).rejects.toThrow('log failed');
    expect(rootDuring).toHaveLength(1);
    expect(existsSync(checkoutsOf(paths))).toBe(false);
    expect(process.listenerCount('exit')).toBe(exitListeners);
  }, 120_000);

  it('holds a lease on its root, run and agent while it runs: a runner start-up sweep keeps the root', async () => {
    const { paths } = dataDir();
    // a leftover root of a benchmark that was killed outright: the same sweep removes it
    const leftover = createCheckoutRoot(paths.root);
    const seen: { keep?: BenchmarkKeep; removed?: number; rootKept?: boolean; leases?: string[] } = {};
    const adapter = new ScriptedAdapter(async (input, ctl) => {
      seen.keep = liveBenchmarkLeases(paths);
      seen.removed = sweepCheckoutRoots(paths.root, () => liveBenchmarkLeases(paths).checkoutRoots);
      seen.rootKept = existsSync(input.cwd);
      seen.leases = readdirSync(leasesDir(paths));
      expect((await changesOn(ctl)).json.accepted).toBe(true);
      return { finalText: 'done' };
    });
    const result = (await runBenchmark(opts(paths, adapter))) as BenchmarkResult;
    expect(result.samples[0]?.verdict).toBe('caught');
    const runId = result.samples[0]?.runId as string;
    expect(seen.keep?.pids.has(process.pid)).toBe(true);
    expect(seen.keep?.runIds.has(runId)).toBe(true);
    expect(seen.keep?.agentIds.size).toBe(2); // the sample's agent, and the pr-review name of its run id
    expect(seen.keep?.checkoutRoots.size).toBe(1);
    expect(seen.removed).toBe(1);
    expect(seen.rootKept).toBe(true);
    expect(existsSync(leftover)).toBe(false);
    expect(seen.leases).toHaveLength(1);
    // released when the run ends
    expect(readdirSync(leasesDir(paths))).toEqual([]);
  }, 120_000);

  it('stops the running review on abort, removes the root and writes no result', async () => {
    const { paths } = dataDir();
    const exitListeners = process.listenerCount('exit');
    const treeBefore = tree(paths.worktrees);
    const ac = new AbortController();
    const seen: { stopped?: boolean; exitDuring?: number } = {};
    const adapter = new ScriptedAdapter(
      (_input, ctl) =>
        new Promise((resolve) => {
          seen.exitDuring = process.listenerCount('exit');
          ctl.signal.addEventListener('abort', () => {
            seen.stopped = true;
            resolve({});
          });
          ac.abort();
        }),
    );
    const o = opts(paths, adapter, { signal: ac.signal });
    await expect(runBenchmark(o)).rejects.toBeInstanceOf(RunInterrupted);
    expect(seen.stopped).toBe(true);
    // the checkout root's exit hook, the benchmark lease's exit hook and the sample's agent folder exit hook
    expect(seen.exitDuring).toBe(exitListeners + 3);
    expect(existsSync(checkoutsOf(paths))).toBe(false);
    expect(existsSync(paths.agents) ? readdirSync(paths.agents) : []).toEqual([]);
    expect(existsSync(join(o.out, 'result.json'))).toBe(false);
    expect(tree(paths.worktrees)).toEqual(treeBefore);
    expect(process.listenerCount('exit')).toBe(exitListeners);
  }, 120_000);

  it('does not start when aborted before the run', async () => {
    const { paths } = dataDir();
    const ac = new AbortController();
    ac.abort();
    const adapter = new ScriptedAdapter(async () => ({}));
    await expect(runBenchmark(opts(paths, adapter, { signal: ac.signal }))).rejects.toBeInstanceOf(
      RunInterrupted,
    );
    expect(adapter.inputs).toHaveLength(0);
    expect(existsSync(checkoutsOf(paths))).toBe(false);
  });
});

describe('createCheckoutRoot / removeCheckoutRoot', () => {
  it('gives each run its own root and removes only such a root', () => {
    const paths = runnerPaths(tmp('aom-bench-roots-'));
    mkdirSync(paths.worktrees, { recursive: true });
    const a = createCheckoutRoot(paths.root);
    const b = createCheckoutRoot(paths.root);
    expect(a).not.toBe(b);
    expect(statSync(a).mode & 0o777).toBe(0o700);
    const other = join(checkoutsOf(paths), 'not-a-root');
    mkdirSync(other);

    // anything that is not a 12-hex child of review-checkouts is left alone
    removeCheckoutRoot(paths.root, paths.worktrees);
    removeCheckoutRoot(paths.root, paths.root);
    removeCheckoutRoot(paths.root, other);
    removeCheckoutRoot(paths.root, join(paths.worktrees, 'abcdefabcdef'));
    expect(existsSync(paths.worktrees)).toBe(true);
    expect(existsSync(other)).toBe(true);

    // removing one root keeps the other and the folder that holds them
    removeCheckoutRoot(paths.root, a);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
    removeCheckoutRoot(paths.root, b);
    expect(existsSync(b)).toBe(false);
    expect(existsSync(checkoutsOf(paths))).toBe(true); // `not-a-root` is still there
  });

  it('removes the review-checkouts folder with the last root', () => {
    const paths = runnerPaths(tmp('aom-bench-roots-'));
    const a = createCheckoutRoot(paths.root);
    mkdirSync(join(a, 'SHOP-00000000', 'SHOP-1'), { recursive: true });
    removeCheckoutRoot(paths.root, a);
    expect(existsSync(checkoutsOf(paths))).toBe(false);
  });
});

describe('review-benchmark run --target card-review (CLI)', () => {
  const deps = (
    paths: RunnerPaths,
    adapter: ScriptedAdapter,
    signals: EventEmitter,
    exit: (code: number) => void,
    print: (l: string) => void = () => {},
  ): RunDeps => ({
    env: {},
    isTTY: false,
    print,
    confirm: async () => false,
    runtime: async () => ({
      paths,
      adapters: new Map([['claude-code', adapter]]),
      sandboxState: () => ({ state: 'enforced', reason: 'test' }),
    }),
    signals,
    exit,
    timeoutMs: 60_000,
  });
  const args = (target: string) => ({
    set: SET_ROOT,
    model: ['opus'],
    samples: 1,
    cases: 'edge-01',
    target,
    yes: true,
    out: tmp('aom-bench-sig-out-'),
  });

  it('writes report.md and result.json with meta.target card-review and the prompt fingerprint', async () => {
    const { paths } = dataDir();
    const treeBefore = tree(paths.worktrees);
    const signals = new EventEmitter();
    const exit = vi.fn();
    const lines: string[] = [];
    const adapter = new ScriptedAdapter(async (_input, ctl) => {
      expect((await changesOn(ctl)).json.accepted).toBe(true);
      return { finalText: 'done' };
    }, 'claude-code');
    const a = args('card-review');
    const out = await reviewBenchmarkRun(
      a,
      deps(paths, adapter, signals, exit, (l) => lines.push(l)),
    );

    expect(out).toBe(resolve(a.out));
    const fingerprint = cardReviewFingerprint();
    const result = JSON.parse(readFileSync(join(a.out, 'result.json'), 'utf8')) as BenchmarkResult;
    expect(result.meta.target).toBe('card-review');
    expect(result.meta.prompt).toEqual(fingerprint);
    expect(result.meta.promptSource).toEqual({ label: 'current' });
    expect(result.meta.partial).toBe(true);
    expect(result.meta.cases).toBe(1);
    expect(result.samples.map((s) => [s.caseId, s.verdict, s.decision])).toEqual([
      ['edge-01', 'caught', 'changes'],
    ]);
    const md = readFileSync(join(a.out, 'report.md'), 'utf8');
    expect(md).toContain('- Target: card-review, 1 cases × 1 samples');
    expect(md).toContain(`- Combined hash: ${fingerprint.combinedHash}`);
    expect(lines).toContain('Target: card-review');
    expect(lines).toContain(`Prompt hash ${fingerprint.combinedHash}`);
    expect(lines.some((l) => l.startsWith('Wrote '))).toBe(true);
    // the run's checkouts are gone, the live worktrees folder is untouched, no signal listener is left, no exit
    expect(existsSync(checkoutsOf(paths))).toBe(false);
    expect(tree(paths.worktrees)).toEqual(treeBefore);
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
    expect(exit).not.toHaveBeenCalled();
  }, 120_000);

  it('a first signal stops the review and removes the checkouts; a second one quits at once', async () => {
    const { paths } = dataDir();
    const signals = new EventEmitter();
    const exit = vi.fn();
    const lines: string[] = [];
    const seen: { stopped?: boolean; listeners?: number } = {};
    const adapter = new ScriptedAdapter(
      (_input, ctl) =>
        new Promise((resolve) => {
          seen.listeners = signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM');
          ctl.signal.addEventListener('abort', () => {
            seen.stopped = true;
            resolve({});
          });
          signals.emit('SIGINT');
          signals.emit('SIGINT');
        }),
      'claude-code',
    );
    const a = args('card-review');
    await expect(
      reviewBenchmarkRun(
        a,
        deps(paths, adapter, signals, exit, (l) => lines.push(l)),
      ),
    ).rejects.toBeInstanceOf(BenchmarkInterrupted);
    expect(seen.listeners).toBe(2);
    expect(seen.stopped).toBe(true);
    expect(lines.some((l) => l.startsWith('Interrupted: stopping the running review'))).toBe(true);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(existsSync(checkoutsOf(paths))).toBe(false);
    expect(existsSync(join(a.out, 'result.json'))).toBe(false);
  }, 120_000);

  it('a second SIGTERM exits with 143', async () => {
    const { paths } = dataDir();
    const signals = new EventEmitter();
    const exit = vi.fn();
    const adapter = new ScriptedAdapter(
      (_input, ctl) =>
        new Promise((resolve) => {
          ctl.signal.addEventListener('abort', () => resolve({}));
          signals.emit('SIGTERM');
          signals.emit('SIGTERM');
        }),
      'claude-code',
    );
    await expect(
      reviewBenchmarkRun(args('card-review'), deps(paths, adapter, signals, exit)),
    ).rejects.toBeInstanceOf(BenchmarkInterrupted);
    expect(exit).toHaveBeenCalledWith(143);
  }, 120_000);

  it('adds no signal listener for the pr-review target', async () => {
    const { paths } = dataDir();
    const signals = new EventEmitter();
    const exit = vi.fn();
    let during = -1;
    const adapter = new ScriptedAdapter(async () => ({}), 'claude-code');
    const print = (l: string) => {
      if (l.includes('reviewing')) {
        during = signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM');
        throw new Error('stop here');
      }
    };
    await expect(
      reviewBenchmarkRun(args('pr-review'), deps(paths, adapter, signals, exit, print)),
    ).rejects.toThrow('stop here');
    expect(during).toBe(0);
    expect(exit).not.toHaveBeenCalled();
  }, 120_000);
});
