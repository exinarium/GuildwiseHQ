import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { listPsEnv, PS_ENV_UID_COLUMNS, psEnvProcs, psEnvValue } from './ps-procs.ts';

/**
 * gate-fixes-2 Rework 1 (R3-B1): agent sessions an earlier runner process started and left running (a crash, an update,
 * a kill) are killed at start, before the push records distrust the clones they were writing (`recoverActiveClones`) and
 * before any new session starts. A session is recognised by its environment: `AOM_SHIFT_ENV_FILE` (every shift, chat
 * turn and box session gets it) pointing inside THIS runner's data dir. Its whole process tree goes (the sandboxed
 * commands are its children). Linux reads `/proc`, macOS one `ps -E` listing (ps-procs.ts) and applies the same rules to
 * the processes of this user only; elsewhere nothing is done and the caller logs it. On macOS the environment is read
 * from the command column, so a process of this user whose arguments name `AOM_SHIFT_ENV_FILE=<this data dir>/...`
 * while its environment lacks the variable would count as a session too (accepted: it cannot happen by accident).
 */

export interface Proc {
  pid: number;
  ppid: number;
}

/** Every process's pid and parent pid, from `/proc` (Linux). */
export const readProcs = (): Proc[] => {
  const out: Proc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      // pid (comm) state ppid ...: comm may hold spaces and parentheses, so read after the last ')'
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      out.push({ pid: Number(name), ppid: Number(rest[1]) });
    } catch {
      // gone, or not ours to read
    }
  }
  return out;
};

/** A process's environment lines (empty when it is gone or not ours to read). */
export const envOf = (pid: number): string[] => {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  } catch {
    return [];
  }
};

/**
 * The pids of this runner's orphaned sessions and all their descendants (never this process or its ancestors). A session
 * whose process, or any ancestor of it, is in `spare` (a live review benchmark holding a lease, benchmark-lease.ts) is
 * not an orphan: it belongs to that benchmark, and its whole tree is left alone.
 */
export function orphanSessionPids(
  root: string,
  procs: Proc[] = readProcs(),
  env = envOf,
  spare: ReadonlySet<number> = new Set(),
  me: number = process.pid,
): number[] {
  const prefix = `${resolve(root)}${sep}`;
  const self = new Set<number>();
  for (let p: number | undefined = me; p && !self.has(p); ) {
    self.add(p);
    p = procs.find((x) => x.pid === p)?.ppid;
  }
  const spared = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let p: number | undefined = pid; p && !seen.has(p); ) {
      if (spare.has(p)) return true;
      seen.add(p);
      p = procs.find((x) => x.pid === p)?.ppid;
    }
    return false;
  };
  const heads = procs
    .filter((p) => !self.has(p.pid) && !spared(p.pid))
    .filter((p) =>
      env(p.pid).some((e) => e.startsWith('AOM_SHIFT_ENV_FILE=') && resolve(e.slice(19)).startsWith(prefix)),
    )
    .map((p) => p.pid);
  const all = new Set<number>(heads);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs)
      if (!all.has(p.pid) && all.has(p.ppid) && !self.has(p.pid)) {
        all.add(p.pid);
        grew = true;
      }
  }
  return [...all];
}

export interface OrphanSweepDeps {
  platform?: NodeJS.Platform;
  /** macOS: the `ps -E` listing with uids (undefined when it could not run). */
  psList?: () => string | undefined;
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  /** Why the sweep could not look (macOS: the process list could not be read). */
  warn?: (msg: string) => void;
  /** This process (tests). */
  self?: number;
  /** This user's uid (tests). */
  uid?: number;
}

const realpathOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * macOS: the orphaned sessions from one `ps -E` listing, by the Linux rules (`orphanSessionPids`); only processes of this
 * user count. A string (the reason) when the listing cannot be trusted: it could not run, nothing in it parsed, or this
 * process is missing from it.
 */
export function macOrphanSessionPids(
  root: string,
  text: string | undefined,
  spare: ReadonlySet<number>,
  self: number,
  uid: number | undefined,
): number[] | string {
  if (text === undefined) return 'ps did not run';
  if (uid === undefined) return 'the uid of this process is unknown';
  const procs = psEnvProcs(text, { withUid: true });
  if (procs.length === 0) return 'no line of it parsed';
  if (!procs.some((p) => p.pid === self)) return 'this process is not in it';
  const files = new Map<number, string>();
  for (const p of procs) {
    if (p.uid !== uid) continue;
    const file = psEnvValue(p.command, 'AOM_SHIFT_ENV_FILE');
    if (file !== undefined) files.set(p.pid, file);
  }
  const env = (pid: number): string[] => {
    const file = files.get(pid);
    return file === undefined ? [] : [`AOM_SHIFT_ENV_FILE=${file}`];
  };
  // macOS reports /private/var/... for a root under /var/...: both spellings of this runner's own folder count
  const out = new Set<number>();
  for (const r of new Set([resolve(root), realpathOr(root)]))
    for (const pid of orphanSessionPids(r, procs, env, spare, self)) out.add(pid);
  return [...out];
}

/**
 * Kills the orphaned sessions (SIGKILL) and returns how many processes were signalled; null on a platform where they
 * cannot be looked for. On macOS a process list that cannot be read ends nothing: one warning, 0.
 */
export function killOrphanSessions(
  root: string,
  spare: ReadonlySet<number> = new Set(),
  deps: OrphanSweepDeps = {},
): number | null {
  const platform = deps.platform ?? process.platform;
  let pids: number[];
  if (platform === 'linux') pids = orphanSessionPids(root, readProcs(), envOf, spare);
  else if (platform === 'darwin') {
    const found = macOrphanSessionPids(
      root,
      (deps.psList ?? (() => listPsEnv(PS_ENV_UID_COLUMNS)))(),
      spare,
      deps.self ?? process.pid,
      deps.uid ?? process.getuid?.(),
    );
    if (typeof found === 'string') {
      deps.warn?.(
        `leftover agent sessions of an earlier runner were not looked for: the process list could not be read (${found})`,
      );
      return 0;
    }
    pids = found;
  } else return null;
  const kill = deps.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  let n = 0;
  for (const pid of pids)
    try {
      kill(pid, 'SIGKILL');
      n++;
    } catch {
      // already gone, or not ours
    }
  return n;
}
