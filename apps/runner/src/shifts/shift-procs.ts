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
