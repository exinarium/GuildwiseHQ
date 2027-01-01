/**
 * APP-21: the limits of report 8.1 on the Guildwise app's side (design section 6): one run at a time, the waiting line,
 * the runs per day and the source size. The wall time, free disk and written bytes are held by the broker too.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

export const LIMITS_DEFAULT = {
  wallMinutes: 30,
  waiting: 5,
  runsPerDay: 40,
  sourceMaxBytes: 200 * 1024 * 1024,
  diskFloorGb: 30,
  runWriteGb: 20,
};
export type Limits = typeof LIMITS_DEFAULT;
export const LIMITS_RANGE: Record<keyof Limits, [number, number]> = {
  wallMinutes: [5, 60],
  waiting: [0, 20],
  runsPerDay: [1, 500],
  sourceMaxBytes: [1024 * 1024, 200 * 1024 * 1024],
  diskFloorGb: [5, 500],
  runWriteGb: [1, 200],
};
/** the fixed limits, held by the broker's command prefix */
export const MAX_PROCESSES = 2000;
export const MAX_CPU_SECONDS = 3600;
export const NICE = 10;
/** the Guildwise app's own backstop past the broker's wall time */
export const BACKSTOP_EXTRA_MS = 2 * 60_000;

/** Reads limits.json; anything out of range or unknown falls back to the default (the server can never raise them). */
export function parseLimits(text: string | null): Limits {
  const out = { ...LIMITS_DEFAULT };
  if (!text) return out;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text);
  } catch {
    return out;
  }
  for (const k of Object.keys(LIMITS_RANGE) as (keyof Limits)[]) {
    const v = j[k];
    const [lo, hi] = LIMITS_RANGE[k];
    if (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi) out[k] = v as number;
  }
  return out;
}

export class LimitError extends Error {}

function dayOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Runs started today by the Mac's clock, from history.jsonl. */
export function runsToday(historyFile: string, now: Date): number {
  if (!existsSync(historyFile)) return 0;
  const today = dayOf(now);
  let n = 0;
  for (const line of readFileSync(historyFile, 'utf8').split('\n')) {
    try {
      const j = JSON.parse(line);
      if (typeof j.at === 'string' && dayOf(new Date(j.at)) === today) n++;
    } catch {}
  }
  return n;
}

export function checkDaily(historyFile: string, now: Date, limits: Limits): void {
  if (runsToday(historyFile, now) >= limits.runsPerDay)
    throw new LimitError(
      `This Mac already ran ${limits.runsPerDay} Apple builds today, the most allowed. Try again tomorrow.`,
    );
}

export function recordStart(
  historyFile: string,
  entry: { id: string; at: string; kind: string; commit: string },
): void {
  appendFileSync(historyFile, `${JSON.stringify({ ...entry, state: 'started' })}\n`, { mode: 0o600 });
}

/** The run lock: exclusive create with the pid; a lock whose pid is gone is stale and replaced. */
export function takeLock(lockFile: string, pid: number, alive: (pid: number) => boolean): boolean {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      writeSync(fd, String(pid));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const held = Number(readFileSync(lockFile, 'utf8').trim());
      if (Number.isInteger(held) && held > 0 && alive(held)) return false;
      rmSync(lockFile, { force: true });
    }
  }
  return false;
}

export function releaseLock(lockFile: string, pid: number): void {
  try {
    if (Number(readFileSync(lockFile, 'utf8').trim()) === pid) rmSync(lockFile, { force: true });
  } catch {}
}

/** A ticket in the waiting line; refused past `waiting` tickets of live processes. */
export function joinQueue(
  queueDir: string,
  id: string,
  pid: number,
  limits: Limits,
  alive: (pid: number) => boolean,
): string {
  mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  let waiting = 0;
  for (const f of readdirSync(queueDir)) {
    const p = Number(readFileSync(join(queueDir, f), 'utf8').trim());
    if (Number.isInteger(p) && alive(p)) waiting++;
    else rmSync(join(queueDir, f), { force: true });
  }
  if (waiting >= limits.waiting)
    throw new LimitError(
      `${waiting} Apple builds are already waiting on this Mac, the most allowed. Nothing was started.`,
    );
  const ticket = join(queueDir, `${Date.now()}-${id}`);
  const fd = openSync(ticket, 'wx', 0o600);
  writeSync(fd, String(pid));
  closeSync(fd);
  return ticket;
}
