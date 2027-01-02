import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CACHE_REMOVING_PREFIX,
  describeCacheRemovals,
  detachRequestCaches,
  JOB_CACHE_DIRS,
  newSkips,
  removeDetached,
  sweepJobCaches,
} from '../src/devops/job-home-caches.ts';
import { runnerPaths } from '../src/paths.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, tmp, waitUntil } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * GWP-542: the package-manager caches in a DevOps job dir (`agents/<id>/config/<level>/<requestId>`) go at the end of
 * every DevOps shift and, for leftovers, in the DevOps sweep (start-up and hourly). Only the named caches go; a job in
 * use is never touched; a link is never followed.
 */

cleanupTmp();

const REQ = '0190a000-0000-7000-8000-0000000000b1';
const REQ2 = '0190a000-0000-7000-8000-0000000000b2';
const isRoot = process.getuid?.() === 0;

/** Files a resumed job needs (relative to the job dir) and their content: they must survive every clean-up. */
const KEEP: Record<string, string> = {
  'projects/k/0190a000-0000-7000-8000-0000000000c1.jsonl': '{"transcript":1}\n',
  'settings.json': '{}\n',
  'mcp.json': '{}\n',
  'home/.gitconfig': '[user]\n',
  'home/work.txt': 'work in progress\n',
  'home/.local/share/pnpm/bin-x': 'a pnpm global bin\n',
  'home/.cache/other/keep.txt': 'another cache, not listed\n',
  'opencode/data/opencode.db': 'opencode session data\n',
  'opencode/data/storage/session.json': '{}\n',
  'opencode/cache/models.json': '{}\n',
};

function write(path: string, body: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

const jobDirOf = (paths: ReturnType<typeof runnerPaths>, agentId: string, req: string, level = 'inner') =>
  join(paths.agentDir(agentId), 'config', level, req);

/** A job dir with every listed cache (64 KB each) and the files to keep. */
function populate(jobDir: string): void {
  for (const rel of JOB_CACHE_DIRS) write(join(jobDir, rel, 'files', 'blob'), Buffer.alloc(64 * 1024));
  for (const [rel, body] of Object.entries(KEEP)) write(join(jobDir, rel), body);
}

function expectCachesGone(jobDir: string): void {
  for (const rel of JOB_CACHE_DIRS) expect(existsSync(join(jobDir, rel)), rel).toBe(false);
  expect(readdirSync(jobDir).filter((n) => n.startsWith(CACHE_REMOVING_PREFIX))).toEqual([]);
}

function expectCachesThere(jobDir: string): void {
  for (const rel of JOB_CACHE_DIRS) expect(existsSync(join(jobDir, rel, 'files', 'blob')), rel).toBe(true);
}

function expectKept(jobDir: string): void {
  for (const [rel, body] of Object.entries(KEEP))
    expect(readFileSync(join(jobDir, rel), 'utf8'), rel).toBe(body);
  expect(existsSync(join(jobDir, 'home'))).toBe(true);
  expect(existsSync(join(jobDir, 'opencode', 'cache'))).toBe(true);
}

function home() {
  const root = tmp('aom-job-caches-');
  return { root, paths: runnerPaths(root) };
}

const noneInUse = () => false;

describe('the cache list', () => {
  it('names the pnpm store and cache, npm and yarn caches for both runtimes, and never a whole home or XDG dir', () => {
    for (const rel of [
      'home/.local/share/pnpm/store',
      'home/.pnpm-store',
      'home/.cache/pnpm',
      'home/.npm/_cacache',
      'home/.cache/yarn',
      'home/.yarn/berry/cache',
      'opencode/data/pnpm/store',
      'opencode/cache/pnpm',
    ])
      expect(JOB_CACHE_DIRS).toContain(rel);
    for (const rel of JOB_CACHE_DIRS) {
      expect(['home', 'opencode', 'opencode/data', 'opencode/cache', 'projects']).not.toContain(rel);
      expect(
        rel.startsWith('home/') || rel.startsWith('opencode/data/') || rel.startsWith('opencode/cache/'),
      ).toBe(true);
    }
  });
});

describe('end-of-job clean-up (detach, then remove)', () => {
  it('removes every listed cache at both levels and keeps everything else unchanged', async () => {
    const { paths } = home();
    const inner = jobDirOf(paths, 'a1', REQ, 'inner');
    const outer = jobDirOf(paths, 'a1', REQ, 'outer');
    populate(inner);
    populate(outer);
    const d = detachRequestCaches(paths.agentDir('a1'), 'a1', REQ, 'shift123');
    expect(d.warnings).toEqual([]);
    expect(d.skipped).toEqual([]);
    expect(d.detached).toHaveLength(JOB_CACHE_DIRS.length * 2);
    // moved aside at once: the cache paths are free before the slow removal
    for (const rel of JOB_CACHE_DIRS) expect(existsSync(join(inner, rel))).toBe(false);
    const r = await removeDetached(d.detached);
    expect(r.warnings).toEqual([]);
    expect(r.bytes).toBeGreaterThanOrEqual(JOB_CACHE_DIRS.length * 2 * 64 * 1024);
    expectCachesGone(inner);
    expectCachesGone(outer);
    expectKept(inner);
    expectKept(outer);
  });

  it('a missing job dir, a job dir with no caches or a bad request id is nothing to do', async () => {
    const { paths } = home();
    expect(detachRequestCaches(paths.agentDir('a1'), 'a1', REQ, 't')).toEqual({
      detached: [],
      skipped: [],
      warnings: [],
    });
    const job = jobDirOf(paths, 'a1', REQ);
    for (const [rel, body] of Object.entries(KEEP)) write(join(job, rel), body);
    expect(detachRequestCaches(paths.agentDir('a1'), 'a1', REQ, 't').detached).toEqual([]);
    expect(detachRequestCaches(paths.agentDir('a1'), 'a1', '../x', 't').detached).toEqual([]);
    expectKept(job);
  });

  it('describes each job with what was removed and the bytes freed; a skip is logged once', () => {
    const lines = describeCacheRemovals('job-home caches', [
      {
        agentId: 'a1',
        requestId: REQ,
        level: 'inner',
        rel: 'home/.local/share/pnpm/store',
        path: '/x',
        bytes: 3 * 1024 ** 3,
      },
      {
        agentId: 'a1',
        requestId: REQ,
        level: 'inner',
        rel: 'home/.npm/_cacache',
        path: '/y',
        bytes: 10 * 1024 ** 2,
      },
      {
        agentId: 'a1',
        requestId: REQ,
        level: 'outer',
        rel: 'home/.cache/pnpm',
        path: '/z',
        bytes: 2 * 1024 ** 2,
      },
    ]);
    expect(lines).toEqual([
      `job-home caches: agent a1 request ${REQ} (inner): removed home/.local/share/pnpm/store 3.0 GB, home/.npm/_cacache 10 MB; freed 3.0 GB`,
      `job-home caches: agent a1 request ${REQ} (outer): removed home/.cache/pnpm 2 MB; freed 2 MB`,
    ]);
    const skip = `/tmp/x-${REQ2}: a link, not followed`;
    expect(newSkips([skip])).toEqual([skip]);
    expect(newSkips([skip])).toEqual([]);
  });
});

describe('sweep', () => {
  it('removes the caches of a job left from a runner that was down; a second sweep finds nothing', async () => {
    const { paths } = home();
    const job = jobDirOf(paths, 'a1', REQ);
    populate(job);
    // the box's guard and launch siblings are not job dirs
    write(join(`${job}.guard`, 'home', '.cache', 'pnpm', 'x'), 'g');
    const r = await sweepJobCaches(paths, { inUse: noneInUse });
    expect(r.warnings).toEqual([]);
    expect(r.removed.map((x) => x.rel).sort()).toEqual([...JOB_CACHE_DIRS].sort());
    expect(r.bytes).toBeGreaterThanOrEqual(JOB_CACHE_DIRS.length * 64 * 1024);
    expectCachesGone(job);
    expectKept(job);
    expect(existsSync(join(`${job}.guard`, 'home', '.cache', 'pnpm', 'x'))).toBe(true);
    const again = await sweepJobCaches(paths, { inUse: noneInUse });
    expect(again).toEqual({ removed: [], bytes: 0, skipped: [], warnings: [] });
    expectKept(job);
  });

  it('keeps the caches of a job in use, and of a job whose state cannot be told (inUse throws)', async () => {
    const { paths } = home();
    const running = jobDirOf(paths, 'a1', REQ);
    const unknown = jobDirOf(paths, 'a2', REQ2);
    populate(running);
    populate(unknown);
    const r = await sweepJobCaches(paths, {
      inUse: (agentId, requestId) => {
        if (agentId === 'a2') throw new Error('cannot read');
        return requestId === REQ;
      },
    });
    expect(r.removed).toEqual([]);
    expectCachesThere(running);
    expectCachesThere(unknown);
  });

  it('asks again right before it moves the caches: a job that started meanwhile is kept', async () => {
    const { paths } = home();
    const job = jobDirOf(paths, 'a1', REQ);
    populate(job);
    let calls = 0;
    const r = await sweepJobCaches(paths, { inUse: () => ++calls > 1 });
    expect(calls).toBeGreaterThan(1);
    expect(r.removed).toEqual([]);
    expectCachesThere(job);
  });

  it('removes a leftover of an interrupted removal; a leftover link is unlinked, its target untouched', async () => {
    const { root, paths } = home();
    const job = jobDirOf(paths, 'a1', REQ);
    populate(job);
    write(join(job, `${CACHE_REMOVING_PREFIX}old-0`, 'blob'), Buffer.alloc(1024));
    const outside = join(root, 'outside');
    write(join(outside, 'sentinel'), 's');
    symlinkSync(outside, join(job, `${CACHE_REMOVING_PREFIX}old-1`));
    const r = await sweepJobCaches(paths, { inUse: noneInUse });
    expect(r.removed.filter((x) => x.rel === 'leftover')).toHaveLength(2);
    expectCachesGone(job);
    expect(readFileSync(join(outside, 'sentinel'), 'utf8')).toBe('s');
  });
});

describe('links are never followed', () => {
  /** An outside folder holding a sentinel (and, optionally, cache-like folders under it). */
  function outsideDir(root: string, name: string, sub: string[] = []): string {
    const dir = join(root, name);
    write(join(dir, 'sentinel'), name);
    for (const s of sub) write(join(dir, s, 'sentinel'), name);
    return dir;
  }

  async function cleanAndSweep(paths: ReturnType<typeof runnerPaths>, agentId: string) {
    const d = detachRequestCaches(paths.agentDir(agentId), agentId, REQ, 'end');
    await removeDetached(d.detached);
    const s = await sweepJobCaches(paths, { inUse: noneInUse });
    return { skipped: [...d.skipped, ...s.skipped], warnings: [...d.warnings, ...s.warnings] };
  }

  it('(a) a cache that is a link, (b) a parent that is a link, (c) a link inside a cache: every outside target stays', async () => {
    const { root, paths } = home();
    const job = jobDirOf(paths, 'a1', REQ);
    populate(job);
    // shared caches of the runner itself (GWP-228) are outside agents/: never reached
    write(join(root, 'cache', 'pnpm', 'store', 'sentinel'), 'shared');
    // (a) home/.local/share/pnpm/store -> outside
    const a = outsideDir(root, 'a');
    const store = join(job, 'home/.local/share/pnpm/store');
    rmSync(store, { recursive: true });
    symlinkSync(a, store);
    // (b) home/.cache -> outside, with pnpm/ and yarn/ under it
    const b = outsideDir(root, 'b', ['pnpm', 'yarn']);
    rmSync(join(job, 'home/.cache'), { recursive: true });
    symlinkSync(b, join(job, 'home/.cache'));
    // (c) a link inside the npm cache pointing outside
    const c = outsideDir(root, 'c');
    symlinkSync(c, join(job, 'home/.npm/_cacache/escape'));
    const r = await cleanAndSweep(paths, 'a1');
    expect(r.warnings).toEqual([]);
    expect(r.skipped.some((s) => s.startsWith(`${store}: a link`))).toBe(true);
    expect(r.skipped.some((s) => s.startsWith(`${join(job, 'home/.cache')}: a link`))).toBe(true);
    for (const [dir, name] of [
      [a, 'a'],
      [b, 'b'],
      [join(b, 'pnpm'), 'b'],
      [join(b, 'yarn'), 'b'],
      [c, 'c'],
    ] as const)
      expect(readFileSync(join(dir, 'sentinel'), 'utf8')).toBe(name);
    expect(readFileSync(join(root, 'cache', 'pnpm', 'store', 'sentinel'), 'utf8')).toBe('shared');
    // the links themselves are left as they are; (c)'s cache went (its link unlinked, not followed)
    expect(existsSync(store)).toBe(true);
    expect(existsSync(join(job, 'home/.npm/_cacache'))).toBe(false);
    expect(existsSync(join(job, 'home/.pnpm-store'))).toBe(false);
  });

  it('(d) a home that is a link and (e) a config level that is a link are never entered', async () => {
    const { root, paths } = home();
    // (d) home -> outside folder that looks like a home with caches
    const d = join(root, 'd');
    for (const rel of JOB_CACHE_DIRS.filter((x) => x.startsWith('home/')))
      write(join(d, rel.slice('home/'.length), 'sentinel'), 'd');
    const job = jobDirOf(paths, 'a1', REQ);
    write(join(job, 'settings.json'), '{}');
    symlinkSync(d, join(job, 'home'));
    // (e) agents/a2/config/inner -> outside folder holding a job dir with caches
    const e = join(root, 'e');
    populate(join(e, REQ));
    mkdirSync(join(paths.agentDir('a2'), 'config'), { recursive: true });
    symlinkSync(e, join(paths.agentDir('a2'), 'config', 'inner'));
    await cleanAndSweep(paths, 'a1');
    await cleanAndSweep(paths, 'a2');
    for (const rel of JOB_CACHE_DIRS.filter((x) => x.startsWith('home/')))
      expect(readFileSync(join(d, rel.slice('home/'.length), 'sentinel'), 'utf8')).toBe('d');
    expectCachesThere(join(e, REQ));
  });
});

describe.skipIf(isRoot)('a removal that fails', () => {
  it('is a warning naming the path, the cache stays, and the next sweep removes it', async () => {
    const { paths } = home();
    const job = jobDirOf(paths, 'a1', REQ);
    populate(job);
    const parent = join(job, 'home/.cache');
    chmodSync(parent, 0o500);
    try {
      const d = detachRequestCaches(paths.agentDir('a1'), 'a1', REQ, 'end');
      expect(d.warnings.some((w) => w.startsWith(`${join(parent, 'pnpm')}:`))).toBe(true);
      await removeDetached(d.detached);
      expect(existsSync(join(parent, 'pnpm', 'files', 'blob'))).toBe(true);
      expect(existsSync(join(job, 'home/.local/share/pnpm/store'))).toBe(false);
    } finally {
      chmodSync(parent, 0o700);
    }
    const r = await sweepJobCaches(paths, { inUse: noneInUse });
    expect(r.removed.map((x) => x.rel).sort()).toEqual(['home/.cache/pnpm', 'home/.cache/yarn']);
    expectCachesGone(job);
    expectKept(job);
  });
});

describe('in the runner', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
  });

  type Script = (input: unknown, ctl: Ctl) => Promise<unknown>;
  const report = (ctl: Ctl, summary: string) =>
    ctl.post('/v1/report', {
      report: { kind: 'outcome', outcomeId: 'devops_done', note: summary, data: { summary, commands: [] } },
    });
  const logged = (harness: Harness): string[] => {
    const out: string[] = [];
    const log = (harness.runner as unknown as { log: Record<string, (...a: unknown[]) => void> }).log;
    for (const level of ['info', 'warn'] as const) {
      const orig = log[level]?.bind(log) as (...a: unknown[]) => void;
      log[level] = (...a: unknown[]) => {
        out.push(a.map(String).join(' '));
        orig(...a);
      };
    }
    return out;
  };

  /** A runner whose runtime runs the scripts in turn (the last one again for any later shift). */
  async function setup(scripts: Script[], dataDir?: string) {
    let n = 0;
    const adapter = new ScriptedAdapter(async (input, ctl) =>
      (scripts[Math.min(n++, scripts.length - 1)] as Script)(input, ctl),
    );
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]), ...(dataDir ? { dataDir } : {}) });
    return h;
  }

  function devopsMsg(requestId?: string) {
    const m = makeDevopsStart({ summary: 'install the packages' }) as Record<string, any>;
    if (requestId) m.devops = { ...m.devops, requestId, threadId: requestId };
    return m;
  }

  async function run(harness: Harness, msg: Record<string, any>) {
    harness.server.send('shift.start', msg);
    const ended = await harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    await harness.runner.supervisor.whenSettled(msg.shiftId);
    await harness.runner.supervisor.cacheCleanupsIdle();
    return ended;
  }

  const jobOf = (harness: Harness, msg: Record<string, any>, level = 'inner') =>
    jobDirOf(runnerPaths(harness.dataDir), msg.agent.agentId, msg.devops.requestId, level);

  it('a finished job: its caches are gone, the rest stays, the bytes freed are logged; a resumed job works', async () => {
    let seenOnResume: string[] = [];
    let job = '';
    const harness = await setup([
      async (_i, ctl) => {
        populate(job);
        populate(job.replace('/inner/', '/outer/'));
        await report(ctl, 'installed');
      },
      async (_i, ctl) => {
        seenOnResume = Object.keys(KEEP).filter((rel) => existsSync(join(job, rel)));
        await report(ctl, 'resumed and done');
      },
    ]);
    const lines = logged(harness);
    const msg = devopsMsg();
    job = jobOf(harness, msg);
    const ended = await run(harness, msg);
    expect(ended.outcome).toBe('reported');
    expectCachesGone(job);
    expectKept(job);
    expectCachesGone(jobOf(harness, msg, 'outer'));
    expect(lines.join('\n')).toMatch(
      new RegExp(
        `job-home caches: agent ${msg.agent.agentId} request ${msg.devops.requestId} \\(inner\\): removed home/\\.local/share/pnpm/store \\d+ MB.*; freed \\d+ MB`,
      ),
    );
    // the same request again (a resume): it starts, finds its files and ends normally
    const again = { ...devopsMsg(msg.devops.requestId), agent: msg.agent };
    const ended2 = await run(harness, again);
    expect(ended2.outcome).toBe('reported');
    expect(seenOnResume.sort()).toEqual(Object.keys(KEEP).sort());
  }, 120_000);

  it('another shift of the same request waits to resume: its caches stay at this shift end', async () => {
    let job = '';
    let dataDir = '';
    const msg = devopsMsg();
    const harness = await setup([
      async (_i, ctl) => {
        populate(job);
        write(
          join(dataDir, 'active-shifts', '0190a000-0000-7000-8000-0000000000d1.json'),
          JSON.stringify({
            msg: { agent: { agentId: 'other' }, devops: { requestId: msg.devops.requestId } },
          }),
        );
        await report(ctl, 'installed');
      },
    ]);
    dataDir = harness.dataDir;
    job = jobOf(harness, msg);
    await run(harness, msg);
    expectCachesThere(job);
  }, 120_000);

  it('the start-up sweep cleans a job left from a runner that was down; a later sweep changes nothing', async () => {
    const dataDir = tmp('aom-data-');
    const paths = runnerPaths(dataDir);
    const job = jobDirOf(paths, 'a1', REQ);
    populate(job);
    const harness = await setup([async () => {}], dataDir);
    await waitUntil(() => !existsSync(join(job, 'home/.local/share/pnpm/store')), 10_000, 'start-up sweep');
    await harness.runner.sweepDevops();
    expectCachesGone(job);
    expectKept(job);
    const r = await harness.runner.sweepDevops();
    expect(r.caches).toEqual({ removed: [], bytes: 0, skipped: [], warnings: [] });
    expectKept(job);
  }, 60_000);

  it('the sweep keeps the caches of a running job, and every job while a persisted shift cannot be read', async () => {
    let job = '';
    let release: () => void = () => {};
    const running = new Promise<void>((r) => {
      release = r;
    });
    let started = false;
    const harness = await setup([
      async (_i, ctl) => {
        populate(job);
        started = true;
        await Promise.race([
          running,
          new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r(), { once: true })),
        ]);
        await report(ctl, 'done');
      },
    ]);
    const msg = devopsMsg();
    job = jobOf(harness, msg);
    // an idle agent's leftover job, swept once nothing is unreadable
    const idle = jobDirOf(runnerPaths(harness.dataDir), 'idle-agent', REQ2);
    populate(idle);
    harness.server.send('shift.start', msg);
    await waitUntil(() => started, 30_000, 'shift running');
    const bad = join(harness.dataDir, 'active-shifts', 'broken.json');
    write(bad, '{not json');
    const kept = await harness.runner.sweepDevops();
    expect(kept.caches).toBeUndefined();
    expectCachesThere(job);
    expectCachesThere(idle);
    rmSync(bad);
    const r = await harness.runner.sweepDevops();
    expect(r.caches?.removed.every((x) => x.agentId === 'idle-agent')).toBe(true);
    expectCachesThere(job);
    expectCachesGone(idle);
    release();
    await harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    await harness.runner.supervisor.whenSettled(msg.shiftId);
    await harness.runner.supervisor.cacheCleanupsIdle();
    expectCachesGone(job);
  }, 120_000);

  it.skipIf(isRoot)(
    'a failed removal: the job outcome is unchanged, a warning names the job and path, the next sweep retries',
    async () => {
      let job = '';
      const harness = await setup([
        async (_i, ctl) => {
          populate(job);
          chmodSync(join(job, 'home/.cache'), 0o500);
          await report(ctl, 'installed');
        },
      ]);
      const lines = logged(harness);
      const msg = devopsMsg();
      job = jobOf(harness, msg);
      try {
        const ended = await run(harness, msg);
        expect(ended.outcome).toBe('reported');
        expect(existsSync(join(job, 'home/.cache/pnpm/files/blob'))).toBe(true);
        expect(existsSync(join(job, 'home/.local/share/pnpm/store'))).toBe(false);
        expect(lines.join('\n')).toContain(
          `job-home caches: agent ${msg.agent.agentId} request ${msg.devops.requestId}: could not remove ${join(job, 'home/.cache/pnpm')}:`,
        );
      } finally {
        chmodSync(join(job, 'home/.cache'), 0o700);
      }
      const r = await harness.runner.sweepDevops();
      expect(r.caches?.removed.map((x) => x.rel).sort()).toEqual(['home/.cache/pnpm', 'home/.cache/yarn']);
      expectCachesGone(job);
      expectKept(job);
    },
    120_000,
  );
});
