import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/**
 * Process helpers for supervised services: a service is started in its own process group (`setsid`, Node's `detached`),
 * so the whole tree can be signalled with a negative pid, and it survives the runner. A pid alone is not an identity
 * (pids are reused): the start time is kept next to it and compared when the runner re-adopts a process.
 */

/** Is something running under this pid? */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, we may not signal it
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const linuxStartTime = (pid: number): string | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name (field 2) may contain spaces and parentheses: count fields after the last ')'.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return rest[19] ?? null; // field 22 (starttime), 0-based index 19 after "state"
  } catch {
    return null;
  }
};

/**
 * The same start time as procStartTime, read synchronously (for sync sweeps). Two processes that compare start times
 * (a lease owner and the runner) must use the same reader, so the strings are equal for the same process.
 */
export function procStartTimeSync(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux') return linuxStartTime(pid);
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** The kernel's start time of a process (an opaque string that is stable for the life of the process), or null. */
export async function procStartTime(pid: number): Promise<string | null> {
  if (process.platform === 'linux') return linuxStartTime(pid);
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    );
  });
}

/** Is `pid` still the process that was started at `startTime`? */
export async function sameProcess(pid: number, startTime: string | null): Promise<boolean> {
  if (!pidAlive(pid)) return false;
  if (!startTime) return true;
  const now = await procStartTime(pid);
  return now === null ? false : now === startTime;
}

/** Lists the members of a process group (injectable so the stop can be tested without real processes). */
export type GroupReader = (pgid: number) => number[];

/** Reads the process group of every process: `/proc/<pid>/stat` field 5 on Linux, `ps` elsewhere. */
export const realGroupReader: GroupReader = (pgid) => {
  if (!Number.isInteger(pgid) || pgid <= 1) return [];
  if (process.platform === 'linux') {
    const out: number[] = [];
    let names: string[] = [];
    try {
      names = readdirSync('/proc');
    } catch {
      return [];
    }
    for (const n of names) {
      if (!/^\d+$/.test(n)) continue;
      try {
        const stat = readFileSync(`/proc/${n}/stat`, 'utf8');
        // fields after the last ')': state ppid pgrp ...
        const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        // a zombie holds nothing any more (no ports, no files): it only waits for its parent to reap it
        if (Number(rest[2]) === pgid && rest[0] !== 'Z') out.push(Number(n));
      } catch {
        // gone in between
      }
    }
    return out;
  }
  try {
    const text = execFileSync('ps', ['-A', '-o', 'pid=,pgid='], { timeout: 3000, encoding: 'utf8' });
    const out: number[] = [];
    for (const line of text.split('\n')) {
      const [pid, g] = line.trim().split(/\s+/).map(Number);
      if (pid && g === pgid) out.push(pid);
    }
    return out;
  } catch {
    return [];
  }
};

/** The live members of a process group. */
export function groupMembers(pgid: number, reader: GroupReader = realGroupReader): number[] {
  return reader(pgid);
}

/**
 * Signals a process group (the leader's pid is the group id). Group only: a pid on its own is never signalled, so a
 * reused pid outside the group cannot be hit. Returns false when there is no such group or it may not be signalled.
 */
export function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

export interface GroupProbe {
  members: GroupReader;
  alive: (pid: number) => boolean;
  startTime: (pid: number) => Promise<string | null>;
}

const realProbe: GroupProbe = { members: realGroupReader, alive: pidAlive, startTime: procStartTime };

/**
 * Is the group `pgid` still the one this runner started (with its leader at `startTime`)? Yes when the leader is alive
 * and is the same process, or when the leader is gone but the group still has members: the kernel never hands out a pid
 * that is still in use as a process group id, so a leaderless group with members cannot be a recycled one. A live
 * process with the leader's pid but another start time is someone else's: never signalled.
 */
export async function ownGroup(
  pgid: number,
  startTime: string | null,
  probe: GroupProbe = realProbe,
): Promise<boolean> {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  if (probe.alive(pgid)) {
    if (!startTime) return true;
    const now = await probe.startTime(pgid);
    return now !== null && now === startTime;
  }
  return probe.members(pgid).length > 0;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface StopGroupOpts {
  probe?: GroupProbe;
  signal?: (pgid: number, sig: NodeJS.Signals) => boolean;
  /** How long to wait for the group to empty after the SIGKILL. */
  killWaitMs?: number;
  pollMs?: number;
}

/**
 * Stops a service's whole process group: SIGTERM to the group, then waits until the group is EMPTY (not only the
 * leader: `pnpm dev` exits before its `vite` child), SIGKILL to the group after `graceMs`, and waits again. A group that
 * is not ours any more (a recycled pid) is never signalled. Returns the members that survived (empty when it stopped).
 */
export async function stopGroup(
  pgid: number,
  startTime: string | null,
  graceMs = 10_000,
  opts: StopGroupOpts = {},
): Promise<{ survivors: number[] }> {
  const probe = opts.probe ?? realProbe;
  const signal = opts.signal ?? signalGroup;
  const poll = opts.pollMs ?? 100;
  if (!(await ownGroup(pgid, startTime, probe))) return { survivors: [] };
  if (probe.members(pgid).length === 0) return { survivors: [] };
  signal(pgid, 'SIGTERM');
  const until = Date.now() + graceMs;
  while (Date.now() < until && probe.members(pgid).length > 0) await sleep(poll);
  if (probe.members(pgid).length === 0) return { survivors: [] };
  // The leader may have gone since; the group is still ours while it has members (see ownGroup).
  if (await ownGroup(pgid, startTime, probe)) signal(pgid, 'SIGKILL');
  const hard = Date.now() + (opts.killWaitMs ?? 3000);
  while (Date.now() < hard && probe.members(pgid).length > 0) await sleep(Math.min(poll, 50));
  return { survivors: probe.members(pgid) };
}
