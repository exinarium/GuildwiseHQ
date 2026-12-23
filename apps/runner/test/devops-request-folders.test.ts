import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLONE_REMOVING_PREFIX,
  DEVOPS_CLONE_MAX_AGE_MS,
  DEVOPS_REQUEST_MAX_AGE_MS,
  DEVOPS_SWEEP_INTERVAL_MS,
  describeRemovals,
  detachScratchClone,
  removeEntry,
  sweepDevopsFolders,
} from '../src/devops/request-folders.ts';
import { estimateScratchCloneBytes } from '../src/git/scratch-clone.ts';
import { scratchCloneSpaceProblem } from '../src/health/disk.ts';
import { runnerPaths } from '../src/paths.ts';
import { Runner } from '../src/runner.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, tmp, waitUntil } from './helpers.ts';

cleanupTmp();

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-08T12:00:00Z');
const REQ = '0190a000-0000-7000-8000-0000000000a1';
const REQ2 = '0190a000-0000-7000-8000-0000000000a2';

/** Sets the mtime of a path and everything under it (links as links) to `ms`. */
function age(path: string, ms: number): void {
  const st = lstatSync(path);
  if (st.isDirectory() && !st.isSymbolicLink()) for (const n of readdirSync(path)) age(join(path, n), ms);
  const t = new Date(ms);
  lutimesSync(path, t, t);
}

function home() {
  const root = tmp('aom-devops-home-');
  return { root, paths: runnerPaths(root) };
}

/** devops/<req>/ with a note and a clone/ of 1 MB in agent `id`. */
function request(paths: ReturnType<typeof runnerPaths>, id: string, req: string, clone = true): string {
  const dir = join(paths.agentDir(id), 'devops', req);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'note.txt'), 'n');
  if (clone) {
    mkdirSync(join(dir, 'clone', '.git'), { recursive: true });
    writeFileSync(join(dir, 'clone', '.git', 'pack'), Buffer.alloc(1024 * 1024));
  }
  return dir;
}

const noneInUse = () => false;

describe('GWP-158: the devops/ sweep', () => {
  it('defaults: clone 24 h, request folder 72 h, every hour', () => {
    expect(DEVOPS_CLONE_MAX_AGE_MS).toBe(24 * HOUR);
    expect(DEVOPS_REQUEST_MAX_AGE_MS).toBe(72 * HOUR);
    expect(DEVOPS_SWEEP_INTERVAL_MS).toBe(HOUR);
  });

  it('a clone older than 24 h goes, a younger one stays; the request folder stays', async () => {
    const { paths } = home();
    const old = request(paths, 'a1', REQ);
    const young = request(paths, 'a1', REQ2);
    age(old, NOW - 30 * HOUR);
    age(young, NOW - 10 * HOUR);
    const r = await sweepDevopsFolders(paths, { inUse: noneInUse, now: NOW });
    expect(existsSync(join(old, 'clone'))).toBe(false);
    expect(existsSync(join(old, 'note.txt'))).toBe(true);
    expect(existsSync(join(young, 'clone', '.git', 'pack'))).toBe(true);
    expect(r.removed).toEqual([
      expect.objectContaining({ agentId: 'a1', requestId: REQ, what: 'clone', path: join(old, 'clone') }),
    ]);
    expect(r.bytes).toBeGreaterThanOrEqual(1024 * 1024);
    expect(r.warnings).toEqual([]);
  });

  it('a request folder untouched for 72 h goes; one touched since (anything inside) stays', async () => {
    const { paths } = home();
    const old = request(paths, 'a1', REQ, false);
    const touched = request(paths, 'a1', REQ2, false);
    age(old, NOW - 80 * HOUR);
    age(touched, NOW - 80 * HOUR);
    const t = new Date(NOW - 2 * HOUR);
    lutimesSync(join(touched, 'note.txt'), t, t);
    const r = await sweepDevopsFolders(paths, { inUse: noneInUse, now: NOW });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(touched)).toBe(true);
    expect(r.removed.map((x) => [x.requestId, x.what])).toEqual([[REQ, 'request']]);
  });

  it('a leftover of an interrupted shift-end removal goes at any age', async () => {
    const { paths } = home();
    const dir = request(paths, 'a1', REQ, false);
    mkdirSync(join(dir, `${CLONE_REMOVING_PREFIX}abcd1234`, '.git'), { recursive: true });
    const r = await sweepDevopsFolders(paths, { inUse: noneInUse, now: Date.now() });
    expect(readdirSync(dir)).toEqual(['note.txt']);
    expect(r.removed.map((x) => x.what)).toEqual(['leftover']);
  });

  it('skips an agent in use, even with old folders, and checks again before each removal', async () => {
    const { paths } = home();
    const busy = request(paths, 'busy', REQ);
    const free = request(paths, 'free', REQ);
    age(busy, NOW - 100 * HOUR);
    age(free, NOW - 100 * HOUR);
    const r = await sweepDevopsFolders(paths, { inUse: (id) => id === 'busy', now: NOW });
    expect(existsSync(join(busy, 'clone'))).toBe(true);
    expect(existsSync(free)).toBe(false);
    expect(r.removed.map((x) => x.agentId)).toEqual(['free']);
    // in use from the moment after the listing: nothing goes
    const late = request(paths, 'late', REQ);
    age(late, NOW - 100 * HOUR);
    let calls = 0;
    await sweepDevopsFolders(paths, { inUse: (id) => id === 'late' && ++calls > 1, now: NOW });
    expect(existsSync(join(late, 'clone'))).toBe(true);
  });

  it('never follows a link out of devops/: the targets are untouched, the links are unlinked', async () => {
    const { paths } = home();
    const outside = tmp('aom-outside-');
    mkdirSync(join(outside, 'precious'), { recursive: true });
    writeFileSync(join(outside, 'precious', 'data'), 'keep me');
    const dir = request(paths, 'a1', REQ, false);
    // clone/ is a link to an outside folder, and devops/ holds a link of its own
    symlinkSync(join(outside, 'precious'), join(dir, 'clone'));
    symlinkSync(outside, join(paths.agentDir('a1'), 'devops', 'escape'));
    writeFileSync(join(dir, 'fresh'), '');
    age(join(paths.agentDir('a1'), 'devops'), NOW - 100 * HOUR);
    const t = new Date(NOW);
    lutimesSync(join(dir, 'fresh'), t, t);
    const r = await sweepDevopsFolders(paths, { inUse: noneInUse, now: NOW });
    expect(existsSync(join(outside, 'precious', 'data'))).toBe(true);
    expect(existsSync(join(dir, 'clone'))).toBe(false);
    expect(() => lstatSync(join(paths.agentDir('a1'), 'devops', 'escape'))).toThrow();
    expect(r.removed.map((x) => x.what).sort()).toEqual(['link', 'link']);
    // an old request folder holding a link: the folder goes, the link's target stays
    const dir2 = request(paths, 'a1', REQ2, false);
    symlinkSync(join(outside, 'precious'), join(dir2, 'inside'));
    age(dir2, NOW - 100 * HOUR);
    await sweepDevopsFolders(paths, { inUse: noneInUse, now: NOW });
    expect(existsSync(dir2)).toBe(false);
    expect(existsSync(join(outside, 'precious', 'data'))).toBe(true);
  });

  it('a devops/ folder that is itself a link is left alone', async () => {
    const { paths } = home();
    const outside = tmp('aom-outside-');
    mkdirSync(join(outside, REQ, 'clone'), { recursive: true });
    age(outside, NOW - 100 * HOUR);
    mkdirSync(paths.agentDir('a1'), { recursive: true });
    symlinkSync(outside, join(paths.agentDir('a1'), 'devops'));
    const r = await sweepDevopsFolders(paths, { inUse: noneInUse, now: NOW });
    expect(existsSync(join(outside, REQ, 'clone'))).toBe(true);
    expect(r.removed).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('a removal that fails is a warning and the sweep goes on', async () => {
    const { paths } = home();
    const stuck = request(paths, 'a1', REQ);
    const other = request(paths, 'a2', REQ2);
    age(stuck, NOW - 30 * HOUR);
    age(other, NOW - 30 * HOUR);
    chmodSync(join(stuck, 'clone', '.git'), 0o500);
    try {
      const r = await sweepDevopsFolders(paths, { inUse: noneInUse, now: NOW });
      expect(r.warnings.length).toBe(1);
      expect(r.warnings[0]).toContain(join(stuck, 'clone'));
      expect(existsSync(join(other, 'clone'))).toBe(false);
      expect(r.removed.map((x) => x.agentId)).toEqual(['a2']);
    } finally {
      chmodSync(join(stuck, 'clone', '.git'), 0o700);
    }
  });

  it('tolerates a missing agents folder', async () => {
    const { paths } = home();
    expect(await sweepDevopsFolders(paths, { inUse: noneInUse })).toEqual({
      removed: [],
      bytes: 0,
      warnings: [],
    });
  });

  it('describeRemovals names each removal and the total', () => {
    const line = describeRemovals(
      'devops sweep',
      [
        { agentId: 'a1', requestId: REQ, what: 'clone', path: '/x', bytes: 2 * 1024 ** 3 },
        { agentId: 'a2', requestId: REQ2, what: 'request', path: '/y', bytes: 4 * 1024 * 1024 },
      ],
      2 * 1024 ** 3 + 4 * 1024 * 1024,
    );
    expect(line).toBe(
      `devops sweep: removed 2 (agent a1 request ${REQ} clone 2.0 GB; agent a2 request ${REQ2} request folder 4 MB), freed 2.0 GB in total`,
    );
  });
});

describe('GWP-158: shift-end helpers', () => {
  it('detachScratchClone: nothing to do without a clone; a folder or a link is renamed aside, never followed', async () => {
    const { paths } = home();
    const dir = request(paths, 'a1', REQ, false);
    expect(detachScratchClone(dir, 'abcd1234')).toBeNull();
    mkdirSync(join(dir, 'clone'));
    const moved = detachScratchClone(dir, 'abcd1234');
    expect(moved).toBe(join(dir, `${CLONE_REMOVING_PREFIX}abcd1234`));
    expect(existsSync(join(dir, 'clone'))).toBe(false);
    expect((await removeEntry(moved!)).error).toBeUndefined();
    const outside = tmp('aom-outside-');
    writeFileSync(join(outside, 'data'), 'keep');
    symlinkSync(outside, join(dir, 'clone'));
    const link = detachScratchClone(dir, 'efgh5678')!;
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    await removeEntry(link);
    expect(existsSync(join(outside, 'data'))).toBe(true);
    expect(readdirSync(dir)).toEqual(['note.txt']);
  });

  it('removeEntry measures what it removed; a missing path is no error', async () => {
    const { paths } = home();
    const dir = request(paths, 'a1', REQ);
    const r = await removeEntry(join(dir, 'clone'));
    expect(r.bytes).toBeGreaterThanOrEqual(1024 * 1024);
    expect(existsSync(join(dir, 'clone'))).toBe(false);
    expect(await removeEntry(join(dir, 'clone'))).toEqual({ bytes: 0 });
  });
});

describe('GWP-158: the disk check for a scratch clone', () => {
  const GB = 1024 ** 3;
  it('refuses with free and needed space and the way out; passes with room or when it cannot measure', () => {
    const msg = scratchCloneSpaceProblem('/data/devops/r', 2 * GB, { free: () => 1.5 * GB });
    expect(msg).toBe(
      'disk_full: a scratch clone for this conflict needs about 3.0 GB in /data/devops/r (the repository, about 2.0 GB, plus a 1.0 GB margin), but only 1.5 GB is free. Free disk space on this workstation, then try the request again. DevOps requests that do not resolve a conflict still run.',
    );
    expect(scratchCloneSpaceProblem('/d', 2 * GB, { free: () => 3 * GB })).toBeNull();
    expect(scratchCloneSpaceProblem('/d', null, { free: () => 0.5 * GB })).toMatch(/size unknown/);
    expect(scratchCloneSpaceProblem('/d', null, { free: () => 0.5 * GB, margin: 100 })).toBeNull();
    expect(
      scratchCloneSpaceProblem('/d', 2 * GB, {
        free: () => {
          throw new Error('statfs');
        },
      }),
    ).toBeNull();
  });

  it('estimateScratchCloneBytes: the objects plus the checkout; null for a bad or unknown branch', async () => {
    const repo = makeRepo();
    const n = await estimateScratchCloneBytes(repo.clone, 'main');
    expect(n).toBeGreaterThan(0);
    expect(await estimateScratchCloneBytes(repo.clone, 'no-such-branch')).toBeNull();
    expect(await estimateScratchCloneBytes(repo.clone, '../evil')).toBeNull();
    expect(await estimateScratchCloneBytes(tmp('not-a-repo-'), 'main')).toBeNull();
  });
});

describe('GWP-158: the runner sweeps devops/ at start and every hour', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
  });

  it('start-up removes the old folders and keeps the young; the periodic sweep applies the same rules', async () => {
    const dataDir = tmp('aom-data-');
    const paths = runnerPaths(dataDir);
    const old = request(paths, 'a1', REQ);
    const young = request(paths, 'a1', REQ2);
    age(old, Date.now() - 80 * HOUR);
    age(young, Date.now() - 1 * HOUR);
    const lines: string[] = [];
    h = await startHarness({}, { dataDir, devopsSweepMs: 100 });
    const log = (h.runner as unknown as { log: { info: (...a: unknown[]) => void } }).log;
    const info = log.info.bind(log);
    log.info = (...a: unknown[]) => {
      lines.push(a.map(String).join(' '));
      info(...a);
    };
    await waitUntil(() => !existsSync(old), 10_000, 'start-up sweep');
    // the old folder is gone while that sweep may still be walking on to the young one: let it end (an idle runner
    // starts a fresh sweep that finds nothing) before the young clone ages, so no sweep counts both
    await h.runner.sweepDevops();
    expect(existsSync(join(young, 'clone', '.git', 'pack'))).toBe(true);
    // a clone that gets old while the runner runs goes on a later sweep, the folder stays
    age(young, Date.now() - 30 * HOUR);
    await waitUntil(() => !existsSync(join(young, 'clone')), 10_000, 'periodic sweep');
    // the clone is gone on disk before that sweep has returned and logged: let it end before reading the log
    await h.runner.sweepDevops();
    expect(existsSync(join(young, 'note.txt'))).toBe(true);
    expect(lines.join('\n')).toMatch(
      new RegExp(`devops sweep: removed 1 \\(agent a1 request ${REQ2} clone 1 MB\\), freed 1 MB in total`),
    );
  }, 60_000);

  it('in use: a shift in progress, a held or handed-over DevOps request, or a shift about to resume', () => {
    const fake = {
      paths: runnerPaths(tmp('aom-data-')),
      supervisor: { activeAgentIds: () => new Set(['running']) },
      approvals: {
        list: () => [
          { kind: 'devops.task', replay: { type: 'shift.start', body: { agent: { agentId: 'held' } } } },
          { kind: 'other', replay: { type: 'shift.start', body: { agent: { agentId: 'other' } } } },
        ],
      },
    };
    const inUse = (
      Runner.prototype as unknown as {
        devopsAgentInUse: (this: unknown, id: string, persisted: Set<string>) => boolean;
      }
    ).devopsAgentInUse;
    const persisted = new Set(['resuming']);
    expect(inUse.call(fake, 'running', persisted)).toBe(true);
    expect(inUse.call(fake, 'held', persisted)).toBe(true);
    expect(inUse.call(fake, 'resuming', persisted)).toBe(true);
    expect(inUse.call(fake, 'other', persisted)).toBe(false);
    expect(inUse.call(fake, 'idle', persisted)).toBe(false);
  });
});
