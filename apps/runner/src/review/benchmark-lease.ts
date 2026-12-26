import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { RunnerPaths } from '../paths.ts';
import { pidAlive, procStartTimeSync } from '../runs/proc.ts';
import { wipeAgent } from '../sandbox/sandbox.ts';

/**
 * A review benchmark runs as its own process for hours against the runner's data dir. The runner's start-up sweeps
 * remove review folders no live run of the runner holds; after a restart the runner remembers nothing, so they would
 * remove the folders of a benchmark that is still running. The benchmark therefore holds a lease on disk: one file per
 * benchmark process in `<root>/review-leases/`, naming its pid, the kernel start time of that pid and every run id,
 * agent id and checkout root it uses. A sweep keeps what a live lease names. A lease makes nothing be deleted, with one
 * exception: the random agent ids a DEAD card-review lease names (its benchmark was killed, e.g. with SIGKILL, before it
 * could remove them) are removed at the runner's next start (`sweepDeadLeaseAgents`), as their only creator is gone.
 *
 * Ordering (race-free): the benchmark adds an id or root to its lease BEFORE it creates anything for it, and a sweep
 * lists its folder FIRST and reads the leases AFTER, so every folder a listing saw is already named in the lease read.
 */

/** <root>/review-leases: one file per running review benchmark process. Only the runner sweeps read it. */
export const LEASES_DIR = 'review-leases';
export const leasesDir = (paths: Pick<RunnerPaths, 'root'>): string => join(paths.root, LEASES_DIR);

/** A lease whose owner's start time could not be read keeps things at most this long. */
export const LEASE_NO_IDENTITY_MAX_MS = 72 * 60 * 60 * 1000;
/** A temp file older than this is a write that never finished. */
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

export type LeaseTarget = 'pr-review' | 'card-review';

export interface LeaseRecord {
  schema: 1;
  /** The benchmark process. */
  pid: number;
  /** procStartTimeSync(pid) when the lease was made; null where it cannot be read. */
  startTime: string | null;
  /** ISO time the lease was made (the log, and the limit of a lease without a start time). */
  startedAt: string;
  target: LeaseTarget;
  /** PR runs: reviews/<id>, aom-r-<hash>, agents/pr-review-<id>; card runs: session-env/<id>.<hex>. */
  runIds: string[];
  /** Card runs: agents/<id>. */
  agentIds: string[];
  /** Card runs: 12-hex names under review-checkouts/. */
  checkoutRoots: string[];
}

export interface LeaseItems {
  runIds?: string[];
  agentIds?: string[];
  checkoutRoots?: string[];
}

export interface BenchmarkLease {
  /** The lease file. */
  file: string;
  /** Adds ids/roots and rewrites the file atomically; call it BEFORE creating anything for them. */
  add(items: LeaseItems): void;
  /** Removes the file (idempotent, never throws). Also runs on process 'exit'. */
  release(): void;
}

export interface BenchmarkKeep {
  pids: ReadonlySet<number>;
  runIds: ReadonlySet<string>;
  /** The leased agent ids, and `pr-review-<runId>` for every leased run id. */
  agentIds: ReadonlySet<string>;
  checkoutRoots: ReadonlySet<string>;
}

export interface LeaseDeps {
  isAlive(pid: number): boolean;
  startTime(pid: number): string | null;
  now(): number;
}

const realDeps: LeaseDeps = { isAlive: pidAlive, startTime: procStartTimeSync, now: () => Date.now() };

const ID = /^[0-9a-f-]{36}$/;
const ROOT = /^[0-9a-f]{12}$/;
const LEASE_FILE = /^\d+-[0-9a-f]{8}\.json$/;
const TMP_FILE = /^\..+\.tmp$/;

const validIds = (v: unknown, re: RegExp): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && re.test(x)) : [];

/** Parses a lease file's text; null when it is not a lease. Bad list entries are dropped, unknown fields ignored. */
export function parseLease(text: string): LeaseRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1) return null;
  if (typeof r.pid !== 'number' || !Number.isInteger(r.pid) || r.pid <= 1) return null;
  if (typeof r.startedAt !== 'string' || Number.isNaN(Date.parse(r.startedAt))) return null;
  if (r.startTime !== null && typeof r.startTime !== 'string') return null;
  return {
    schema: 1,
    pid: r.pid,
    startTime: r.startTime,
    startedAt: r.startedAt,
    target: r.target === 'card-review' ? 'card-review' : 'pr-review',
    runIds: validIds(r.runIds, ID),
    agentIds: validIds(r.agentIds, ID),
    checkoutRoots: validIds(r.checkoutRoots, ROOT),
  };
}

/** Is the lease's owner still the process that made it? */
export function leaseIsLive(rec: LeaseRecord, deps: LeaseDeps = realDeps): boolean {
  if (!deps.isAlive(rec.pid)) return false;
  if (rec.startTime !== null) return deps.startTime(rec.pid) === rec.startTime;
  // no verifiable identity: a marker that cannot be checked keeps things for a bounded time only
  return deps.now() - Date.parse(rec.startedAt) < LEASE_NO_IDENTITY_MAX_MS;
}

const writeAtomic = (dir: string, name: string, text: string): void => {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(tmp, join(dir, name));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
};

/**
 * Benchmark side: creates this process's lease (dir 0700, file 0600, temp file + rename) and returns add/release.
 * Throws when the lease cannot be written: a benchmark without a lease would be swept by the next runner start.
 */
export function holdBenchmarkLease(
  paths: Pick<RunnerPaths, 'root'>,
  target: LeaseTarget,
  deps: Pick<LeaseDeps, 'startTime' | 'now'> = realDeps,
): BenchmarkLease {
  const dir = leasesDir(paths);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // not ours to change; the file itself is 0600
  }
  const name = `${process.pid}-${randomBytes(4).toString('hex')}.json`;
  const file = join(dir, name);
  const rec: LeaseRecord = {
    schema: 1,
    pid: process.pid,
    startTime: deps.startTime(process.pid),
    startedAt: new Date(deps.now()).toISOString(),
    target,
    runIds: [],
    agentIds: [],
    checkoutRoots: [],
  };
  const write = () => writeAtomic(dir, name, `${JSON.stringify(rec)}\n`);
  write();
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try {
      rmSync(file, { force: true });
    } catch {
      // never throws: the runner's lease sweep removes it once this process is gone
    }
  };
  process.once('exit', release);
  return {
    file,
    add(items) {
      if (released) return;
      const push = (list: string[], add: string[] | undefined, re: RegExp, what: string) => {
        for (const v of add ?? []) {
          if (!re.test(v)) throw new Error(`benchmark lease: not a valid ${what}: ${v}`);
          if (!list.includes(v)) list.push(v);
        }
      };
      push(rec.runIds, items.runIds, ID, 'run id');
      push(rec.agentIds, items.agentIds, ID, 'agent id');
      push(rec.checkoutRoots, items.checkoutRoots, ROOT, 'checkout root');
      write();
    },
    release,
  };
}

interface LeaseEntry {
  name: string;
  path: string;
  rec: LeaseRecord | null;
}

const readLeases = (paths: Pick<RunnerPaths, 'root'>): LeaseEntry[] => {
  const dir = leasesDir(paths);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LeaseEntry[] = [];
  for (const name of names) {
    if (!LEASE_FILE.test(name)) continue;
    const path = join(dir, name);
    let rec: LeaseRecord | null = null;
    try {
      // never through a symlink: only a regular file in the lease folder counts
      if (lstatSync(path).isFile()) rec = parseLease(readFileSync(path, 'utf8'));
    } catch {
      rec = null;
    }
    out.push({ name, path, rec });
  }
  return out;
};

/** Runner side: what the live leases hold. An unreadable, unparsable or stale lease keeps nothing. Never throws. */
export function liveBenchmarkLeases(
  paths: Pick<RunnerPaths, 'root'>,
  deps: LeaseDeps = realDeps,
): BenchmarkKeep {
  const pids = new Set<number>();
  const runIds = new Set<string>();
  const agentIds = new Set<string>();
  const checkoutRoots = new Set<string>();
  for (const { rec } of readLeases(paths)) {
    if (!rec || !leaseIsLive(rec, deps)) continue;
    pids.add(rec.pid);
    for (const id of rec.runIds) {
      runIds.add(id);
      agentIds.add(`pr-review-${id}`);
    }
    for (const id of rec.agentIds) agentIds.add(id);
    for (const r of rec.checkoutRoots) checkoutRoots.add(r);
  }
  return { pids, runIds, agentIds, checkoutRoots };
}

/**
 * Runner start, before `sweepBenchmarkLeases` drops the dead lease files: removes `agents/<id>` (and its temp dir) of
 * every agent id a dead card-review lease names. A live lease's ids, ids in `keepIds()` (persisted shift agents, live
 * leases) and pr-review leases are never touched; only validated ids are used, and `agents/<id>` itself is removed
 * (a symlink inside it is removed as a link, never followed). Returns how many it removed; never throws.
 */
export async function sweepDeadLeaseAgents(
  paths: RunnerPaths,
  keepIds: () => ReadonlySet<string>,
  deps: LeaseDeps = realDeps,
): Promise<number> {
  let removed = 0;
  try {
    const dead = readLeases(paths).filter(
      (e): e is LeaseEntry & { rec: LeaseRecord } =>
        !!e.rec && e.rec.target === 'card-review' && !leaseIsLive(e.rec, deps),
    );
    if (!dead.length) return 0;
    const keep = keepIds();
    const ids = new Set(dead.flatMap((e) => e.rec.agentIds).filter((id) => ID.test(id) && !keep.has(id)));
    for (const id of ids) {
      const r = await wipeAgent(paths, id).catch(() => ({ removed: false }));
      if (r.removed) removed++;
    }
  } catch {
    // the next start tries again
  }
  return removed;
}

/**
 * Runner start, after the other sweeps: removes the lease files whose owner is gone (or that are not leases), and temp
 * files older than an hour. Only files directly in the lease folder; never follows a symlink. Returns how many it
 * removed; never throws.
 */
export function sweepBenchmarkLeases(paths: Pick<RunnerPaths, 'root'>, deps: LeaseDeps = realDeps): number {
  const dir = leasesDir(paths);
  let removed = 0;
  const drop = (p: string) => {
    try {
      rmSync(p, { force: true });
      removed++;
    } catch {
      // the next sweep tries again
    }
  };
  for (const e of readLeases(paths)) if (!e.rec || !leaseIsLive(e.rec, deps)) drop(e.path);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!TMP_FILE.test(name)) continue;
    const p = join(dir, name);
    try {
      const st = lstatSync(p);
      if (st.isFile() && deps.now() - st.mtimeMs > TMP_MAX_AGE_MS) drop(p);
    } catch {
      // gone in between
    }
  }
  return removed;
}
