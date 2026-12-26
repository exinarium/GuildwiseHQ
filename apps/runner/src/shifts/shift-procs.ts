import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { StopEvidence } from '../devops/repair/types.ts';
import { envOf, type Proc, readProcs } from './orphans.ts';

/**
 * When a shift counts as stopped (`aom repair clear-stopped-shift`): no process of it is alive, its session ended a grace
 * period ago (or, without a session, it has been stuck in preparation for long), and no report of it is in flight.
 */

/** A shift whose event stream ended less than this long ago may still be ending: it is not cleared yet. */
export const STOP_GRACE_MS = 2 * 60 * 1000;
/** A shift that never got a session (stuck in preparation) counts as stopped this long after its start. */
export const PREP_STUCK_MS = 30 * 60 * 1000;

/**
 * The pids that belong to shift `shiftId`: every process whose environment has `AOM_SHIFT_ID=<id>`, or whose
 * `AOM_SHIFT_ENV_FILE` lies in `envDir` (the shift's own session-env folder), plus all their descendants.
 */
export function shiftProcessPids(
  shiftId: string,
  envDir?: string,
  procs: Proc[] = readProcs(),
  env: (pid: number) => string[] = envOf,
): number[] {
  const idLine = `AOM_SHIFT_ID=${shiftId}`;
  const prefix = envDir ? `${resolve(envDir)}${sep}` : null;
  const heads = procs
    .filter((p) =>
      env(p.pid).some(
        (e) =>
          e === idLine ||
          (prefix !== null && e.startsWith('AOM_SHIFT_ENV_FILE=') && resolve(e.slice(19)).startsWith(prefix)),
      ),
    )
    .map((p) => p.pid);
  const all = new Set<number>(heads);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs)
      if (!all.has(p.pid) && all.has(p.ppid)) {
        all.add(p.pid);
        grew = true;
      }
  }
  return [...all].sort((a, b) => a - b);
}

/** How long the processes a shift left behind get after SIGTERM at its end, before SIGKILL. */
export const SHIFT_SWEEP_GRACE_MS = 5000;

/** The runner itself and its ancestors: never swept (a runner started inside a shift must not kill itself). */
function selfAndAncestors(procs: Proc[], self = process.pid): Set<number> {
  const out = new Set<number>();
  for (let p: number | undefined = self; p && !out.has(p); ) {
    out.add(p);
    p = procs.find((x) => x.pid === p)?.ppid;
  }
  return out;
}

/**
 * The pids the end of shift `shiftId` stops: every process that carries the shift's id (`AOM_SHIFT_ID=<id>`) and no
 * session-env file of another session, or whose `AOM_SHIFT_ENV_FILE` lies in `envDir`, plus all their descendants;
 * never the runner itself or its ancestors.
 */
export function shiftSweepPids(
  shiftId: string,
  envDir: string | undefined,
  procs: Proc[],
  env: (pid: number) => string[],
  self = process.pid,
): number[] {
  const idLine = `AOM_SHIFT_ID=${shiftId}`;
  const prefix = envDir ? `${resolve(envDir)}${sep}` : null;
  const own = selfAndAncestors(procs, self);
  const heads = procs
    .filter((p) => !own.has(p.pid))
    .filter((p) => {
      const lines = env(p.pid);
      const file = lines.find((e) => e.startsWith('AOM_SHIFT_ENV_FILE='));
      const fileOk = file !== undefined && prefix !== null && resolve(file.slice(19)).startsWith(prefix);
      if (fileOk) return true;
      // the shift's id with another session's env file is a process of another runner that reused the id
      return lines.includes(idLine) && (file === undefined || prefix === null);
    })
    .map((p) => p.pid);
  const all = new Set<number>(heads);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs)
      if (!all.has(p.pid) && all.has(p.ppid) && !own.has(p.pid)) {
        all.add(p.pid);
        grew = true;
      }
  }
  return [...all].sort((a, b) => a - b);
}

/**
 * macOS: every process of this user with its environment (`ps -A -ww -E -o pid=,ppid=,command=`). The environment
 * follows the command, so each line's words are searched for the variables.
 */
export function psEnvProcs(text: string): Array<Proc & { words: string[] }> {
  const out: Array<Proc & { words: string[] }> = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), words: (m[3] ?? '').split(/\s+/) });
  }
  return out;
}

function listPsEnv(): string | undefined {
  const r = spawnSync('ps', ['-A', '-ww', '-E', '-o', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return r.error || r.status !== 0 ? undefined : r.stdout;
}

export interface ShiftSweepDeps {
  platform?: NodeJS.Platform;
  /** Linux: every process (default `/proc`). */
  procs?: () => Proc[];
  /** Linux: a process's environment (default `/proc/<pid>/environ`). */
  env?: (pid: number) => string[];
  /** macOS: the `ps -E` listing (undefined when it could not run). */
  psList?: () => string | undefined;
  kill?: (pid: number, sig: NodeJS.Signals) => boolean;
  alive?: (pid: number) => boolean;
  graceMs?: number;
  pollMs?: number;
  self?: number;
}

export interface ShiftSweepResult {
  found: number;
  /** Still alive after SIGKILL. */
  survivors: number[];
}

const signalPid = (pid: number, sig: NodeJS.Signals): boolean => {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  // a zombie is gone for this purpose: it runs nothing
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return process.platform !== 'linux';
  }
};

/** The processes of shift `shiftId` on this platform; null where they cannot be found. */
export function sweepTargets(
  shiftId: string,
  envDir: string | undefined,
  deps: ShiftSweepDeps = {},
): number[] | null {
  const platform = deps.platform ?? process.platform;
  const self = deps.self ?? process.pid;
  if (platform === 'linux')
    return shiftSweepPids(shiftId, envDir, (deps.procs ?? readProcs)(), deps.env ?? envOf, self);
  if (platform === 'darwin') {
    const text = (deps.psList ?? listPsEnv)();
    if (text === undefined) return null;
    const procs = psEnvProcs(text);
    const words = new Map(procs.map((p) => [p.pid, p.words]));
    return shiftSweepPids(shiftId, envDir, procs, (pid) => words.get(pid) ?? [], self);
  }
  return null;
}

/**
 * Stops every process shift `shiftId` left running (servers, watchers, load generators, children that left the
 * session's group): SIGTERM, then SIGKILL for what is still alive after `graceMs`. Never another shift's processes, and
 * never the runner. Null where the platform cannot list them (nothing is done).
 */
export async function killShiftProcesses(
  shiftId: string,
  envDir: string | undefined,
  deps: ShiftSweepDeps = {},
): Promise<ShiftSweepResult | null> {
  const targets = sweepTargets(shiftId, envDir, deps);
  if (targets === null) return null;
  if (targets.length === 0) return { found: 0, survivors: [] };
  const kill = deps.kill ?? signalPid;
  const alive = deps.alive ?? isAlive;
  const pollMs = deps.pollMs ?? 100;
  const waitGone = async (ms: number): Promise<number[]> => {
    const until = Date.now() + ms;
    for (;;) {
      const left = targets.filter(alive);
      if (left.length === 0 || Date.now() >= until) return left;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  };
  for (const p of targets) kill(p, 'SIGTERM');
  const stubborn = await waitGone(deps.graceMs ?? SHIFT_SWEEP_GRACE_MS);
  for (const p of stubborn) kill(p, 'SIGKILL');
  const survivors = stubborn.length ? await waitGone(2000) : [];
  return { found: targets.length, survivors };
}

/** What the supervisor knows of one shift id, for the stop rule. */
export interface ShiftStopFacts {
  shiftId: string;
  kind: string;
  cardRef?: string;
  projectKey?: string;
  /** The shift is in the supervisor's active list. */
  inActive: boolean;
  startedAt?: number;
  /** It got an agent session. */
  hasSession: boolean;
  /** When its event stream ended (absent: not ended, or no session). */
  streamEndedAt?: number;
  /** A terminal report waits for the server (`reportState` pending, a pending report or an outbox frame). */
  reportPending: boolean;
  /** Delegates of this shift still work. */
  delegates: number;
  /** What would be cleared (names, for the report). */
  leftovers: string[];
  record: Record<string, unknown>;
}

/** Decides whether a shift is stopped, with the reason it still counts as running when it is not. */
export function stopEvidenceOf(f: ShiftStopFacts, pids: number[] | null, now: number): StopEvidence {
  if (pids === null)
    return { stopped: false, why: "this workstation cannot prove the shift's processes are gone" };
  if (pids.length)
    return {
      stopped: false,
      why: `shift ${f.shiftId} is still running (pids ${pids.slice(0, 10).join(', ')})`,
    };
  if (f.delegates > 0)
    return { stopped: false, why: `shift ${f.shiftId} still has ${f.delegates} delegate(s) at work` };
  if (f.reportPending)
    return { stopped: false, why: `shift ${f.shiftId}: its report is still waiting for the server` };
  if (f.inActive) {
    if (f.hasSession) {
      if (f.streamEndedAt === undefined)
        return { stopped: false, why: `shift ${f.shiftId}: its session has not ended` };
      const left = f.streamEndedAt + STOP_GRACE_MS - now;
      if (left > 0)
        return {
          stopped: false,
          why: `shift ${f.shiftId} ended ${Math.round((now - f.streamEndedAt) / 1000)} s ago; wait ${Math.ceil(left / 1000)} s`,
        };
    } else {
      const left = (f.startedAt ?? now) + PREP_STUCK_MS - now;
      if (left > 0)
        return {
          stopped: false,
          why: `shift ${f.shiftId} is still preparing; it counts as stuck ${Math.ceil(left / 60_000)} min from now`,
        };
    }
  }
  return {
    stopped: true,
    cardRef: f.cardRef ?? '',
    kind: f.kind,
    ...(f.projectKey ? { projectKey: f.projectKey } : {}),
    leftovers: f.leftovers,
    record: f.record,
  };
}
