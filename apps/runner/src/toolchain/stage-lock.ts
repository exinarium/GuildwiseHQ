import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pidAlive, procStartTime } from '../runs/proc.ts';

/**
 * A lock file per tool and version in the stage folder, so that several processes (a terminal install, a runner, a
 * second runner) never stage the same archive at once. The record is written to a temp file and hard-linked into place,
 * so the lock path never holds a partial record; a stale lock is removed under a `.reap` guard that compares the record.
 */

export interface StageLockDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  isAlive(pid: number): boolean;
  startTime(pid: number): Promise<string | null>;
  host(): string;
  timeoutMs: number;
  pollMinMs: number;
  pollMaxMs: number;
  noticeEveryMs: number;
}

export interface LockHolder {
  pid: number;
  host?: string;
  startedAt?: string;
  raw: string;
}

export class StageLockTimeoutError extends Error {
  readonly lockPath: string;
  readonly holder: LockHolder | null;
  readonly waitedMs: number;
  constructor(lockPath: string, holder: LockHolder | null, waitedMs: number) {
    super(`timed out waiting for ${lockPath}`);
    this.lockPath = lockPath;
    this.holder = holder;
    this.waitedMs = waitedMs;
  }
}

interface LockRecord {
  pid: number;
  host?: string;
  startedAt?: string;
  startTime?: string | null;
  token?: string;
}

export const stageLockPath = (stage: string, tool: string, version: string): string =>
  join(stage, `${tool}-${version}.lock`);

const defaults = (): StageLockDeps => ({
  now: Date.now,
  sleep: (ms) =>
    new Promise((r) => {
      // Keep the timer ref'd: a terminal CLI install has nothing else holding the event loop open while it waits.
      setTimeout(r, ms);
    }),
  isAlive: pidAlive,
  startTime: procStartTime,
  host: hostname,
  timeoutMs: 30 * 60_000,
  pollMinMs: 200,
  pollMaxMs: 5_000,
  noticeEveryMs: 60_000,
});

/** Tokens of the locks this process holds right now. */
const held = new Set<string>();

const FALLBACK = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV']);

/** Creates `path` exclusively with `json` as its complete content; false when it exists. */
function tryCreate(path: string, json: string): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, json, { flag: 'wx', mode: 0o600 });
    try {
      linkSync(tmp, path);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (!code || !FALLBACK.has(code)) throw err;
    }
    // no hard links on this filesystem: exclusive create, then write
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
    try {
      writeSync(fd, json);
    } finally {
      closeSync(fd);
    }
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

type Seen = { gone: true } | { gone: false; raw: string; rec: LockRecord | null };

function readHolder(path: string): Seen {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { gone: true };
    return { gone: false, raw: '', rec: null };
  }
  try {
    const rec = JSON.parse(raw) as LockRecord;
    if (!rec || typeof rec !== 'object' || !Number.isInteger(rec.pid) || rec.pid <= 0)
      return { gone: false, raw, rec: null };
    return { gone: false, raw, rec };
  } catch {
    return { gone: false, raw, rec: null };
  }
}

async function isStale(rec: LockRecord | null, d: StageLockDeps): Promise<boolean> {
  if (!rec) return true;
  if (rec.pid === process.pid) return !(rec.token && held.has(rec.token));
  if (!d.isAlive(rec.pid)) return true;
  if (rec.startTime) {
    const cur = await d.startTime(rec.pid);
    if (cur !== null && cur !== rec.startTime) return true;
  }
  return false;
}

const holderOf = (s: Seen | null): LockHolder | null =>
  s && !s.gone && s.rec
    ? {
        pid: s.rec.pid,
        ...(s.rec.host ? { host: s.rec.host } : {}),
        ...(s.rec.startedAt ? { startedAt: s.rec.startedAt } : {}),
        raw: s.raw,
      }
    : null;

/** Removes the stale lock `observed` under the guard; true when the caller may try to create the lock again. */
async function reap(
  path: string,
  observed: Extract<Seen, { gone: false }>,
  d: StageLockDeps,
  log: (l: string) => void,
  label: string,
): Promise<boolean> {
  const guard = `${path}.reap`;
  const token = randomUUID();
  const record = JSON.stringify({ pid: process.pid, token, startedAt: new Date(d.now()).toISOString() });
  if (!tryCreate(guard, record)) {
    const g = readHolder(guard);
    if (!g.gone && (await isStale(g.rec, d))) {
      const again = readHolder(guard);
      if (!again.gone && again.raw === g.raw) {
        try {
          unlinkSync(guard);
        } catch {}
      }
    }
    return false;
  }
  held.add(token);
  try {
    const now = readHolder(path);
    if (now.gone) return true;
    if (now.raw === observed.raw && (await isStale(now.rec, d))) {
      try {
        unlinkSync(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      log(
        `  removed a stale lock for ${label} (pid ${now.rec?.pid ?? 'unknown'}, since ${now.rec?.startedAt ?? 'unknown'})`,
      );
      return true;
    }
    return false;
  } finally {
    held.delete(token);
    const g = readHolder(guard);
    if (!g.gone && g.rec && (g.rec as LockRecord).token === token) {
      try {
        unlinkSync(guard);
      } catch {}
    }
  }
}

/**
 * Runs `fn` holding the lock for `tool` `version` in `stage`. Waits while a live process holds it, takes over a stale
 * lock, and releases in every outcome. Throws `StageLockTimeoutError` after `timeoutMs` (the lock is never broken).
 */
export async function withStageLock<T>(
  o: { stage: string; tool: string; version: string },
  over: Partial<StageLockDeps> | undefined,
  log: (l: string) => void,
  fn: () => Promise<T>,
): Promise<T> {
  const d: StageLockDeps = { ...defaults(), ...(over ?? {}) };
  const path = stageLockPath(o.stage, o.tool, o.version);
  const label = `${o.tool} ${o.version}`;
  const token = randomUUID();
  const start = d.now();
  const deadline = start + d.timeoutMs;
  let delay = d.pollMinMs;
  let lastNotice = Number.NEGATIVE_INFINITY;
  let last: Seen | null = null;
  const record = JSON.stringify({
    pid: process.pid,
    host: d.host(),
    startedAt: new Date(start).toISOString(),
    startTime: await d.startTime(process.pid),
    token,
  });

  for (;;) {
    if (tryCreate(path, record)) break;
    const h = readHolder(path);
    if (h.gone) continue;
    last = h;
    if ((await isStale(h.rec, d)) && (await reap(path, h, d, log, label))) continue;
    const t = d.now();
    if (t >= deadline) throw new StageLockTimeoutError(path, holderOf(last), t - start);
    if (t - lastNotice >= d.noticeEveryMs) {
      log(
        `  ${label}: waiting for another install (pid ${h.rec?.pid ?? 'unknown'}, since ${h.rec?.startedAt ?? 'unknown'}); lock ${path}`,
      );
      lastNotice = t;
    }
    await d.sleep(Math.max(0, Math.min(delay, deadline - t)));
    delay = Math.min(delay * 2, d.pollMaxMs);
  }
  held.add(token);
  try {
    return await fn();
  } finally {
    held.delete(token);
    try {
      const cur = readHolder(path);
      if (!cur.gone && cur.rec && cur.rec.token === token) unlinkSync(path);
      else if (!cur.gone) log(`  ${label}: the lock was replaced by another process; left in place`);
    } catch (err) {
      log(`  ${label}: could not remove ${path}: ${(err as Error).message}`);
    }
  }
}
