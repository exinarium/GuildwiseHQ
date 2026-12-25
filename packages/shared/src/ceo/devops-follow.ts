import { z } from 'zod';
import type { RepairActionName } from '../devops/repair.ts';

/** A flag value that may arrive as a JSON string through the flat `aom ceo act` flag parsing. */
const fromJsonText = (v: unknown): unknown => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

/** The `--params '<json>'` of Ada's `repair` action: an object, or its JSON text. */
export const RepairParamsFlagSchema = z
  .preprocess(fromJsonText, z.record(z.string(), z.unknown()))
  .default({});

/**
 * The `--repair` of Ada's `devops` action (Card 71): the Card 70 repair she asks DevOps to run on the card. A bare name
 * (`--repair branch-restore`), `{ action, params }` or its JSON text. The catalogue check is `RepairRequestSchema`'s.
 */
export const DevopsRepairFlagSchema = z.preprocess(
  (v) => {
    const j = fromJsonText(v);
    return typeof j === 'string' ? { action: j } : j;
  },
  z.object({
    action: z.string().min(1).max(60),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
);

/**
 * How Ada follows the DevOps requests she filed, and when she may run a repair herself (owner's Card 71). The thresholds
 * are the owner's decision: one line each.
 */
export const DEVOPS_FOLLOW = {
  /** No progress on an open (queued or running) request for this long: DevOps is stuck. */
  stuckMinutes: 30,
  /** Queued with no DevOps shift started for this long while the runner is connected: DevOps is offline. */
  queuedOfflineMinutes: 15,
  /** Failed attempts of the same job in 24 h that make DevOps itself the problem. */
  failedAttempts: 2,
  /** A terminal request of Ada's not closed after this long wakes her once more. */
  closeWithinMinutes: 15,
} as const;

/**
 * The Card 70 repair actions Ada may run herself, when a ground holds. Fixed in code; the owner changes it by a code
 * change only. Never: production releases, secrets, deletion, members, spending, rights. `undo` only of her own repairs.
 */
export const ADA_REPAIR_ACTIONS = [
  'branch-restore',
  'worktree-reattach',
  'remove-stale-lock',
  'undo',
] as const satisfies readonly RepairActionName[];
export type AdaRepairAction = (typeof ADA_REPAIR_ACTIONS)[number];

export const isAdaRepairAction = (name: string): name is AdaRepairAction =>
  (ADA_REPAIR_ACTIONS as readonly string[]).includes(name);

export const REPAIR_GROUNDS = ['stuck', 'offline', 'devops_problem'] as const;
export type RepairGround = (typeof REPAIR_GROUNDS)[number];

/** The words of a ground on the card and in the daily report. */
export const REPAIR_GROUND_WORDS: Record<RepairGround, string> = {
  stuck: 'was stuck',
  offline: 'was offline',
  devops_problem: 'was itself the problem',
};

export const DEVOPS_CLOSE_OUTCOMES = ['fixed', 'not_fixed', 'superseded', 'not_needed'] as const;
export type DevopsCloseOutcome = (typeof DEVOPS_CLOSE_OUTCOMES)[number];

export type DevopsRequestStatus = 'queued' | 'running' | 'needs_approval' | 'done' | 'failed' | 'cancelled';

/** What the server measured about one of Ada's requests. Never taken from card, ticket, mail or agent text. */
export interface DevopsFollowFacts {
  status: DevopsRequestStatus;
  /** The latest of: a status change, a thread message, the request shift's output or heartbeat. */
  lastProgressAt: Date;
  createdAt: Date;
  /** When the request reached its terminal status (its last update), for the close reminder. */
  endedAt?: Date | null;
  runnerConnected: boolean;
  /** An active, unpaused DevOps agent of the organization on the workstation, its runtime not paused. */
  devopsAvailable: boolean;
  /** Failed attempts of this job in 24 h. */
  failedAttempts24h: number;
  /** The latest failure was a runtime refusal. */
  runtimeRefusal: boolean;
  /** The request waits for a yes (needs_approval): the approver's turn, not DevOps'. */
  waitingForApproval: boolean;
}

const minutes = (from: Date, now: Date) => (now.getTime() - from.getTime()) / 60_000;
const isOpen = (s: DevopsRequestStatus) => s === 'queued' || s === 'running';
export const isDevopsFollowTerminal = (s: DevopsRequestStatus): boolean =>
  s === 'done' || s === 'failed' || s === 'cancelled';

/**
 * Which ground (if any) lets Ada repair herself. The order is part of the rule: offline, devops_problem, stuck. A runner
 * that is not connected gives no ground: nothing can run there, bringing it back is the owner's.
 */
export function repairGround(f: DevopsFollowFacts, now: Date): { ground: RepairGround; why: string } | null {
  if (!f.runnerConnected) return null;
  if (!f.devopsAvailable)
    return { ground: 'offline', why: 'no DevOps engineer is available on the workstation' };
  if (f.status === 'queued' && minutes(f.createdAt, now) >= DEVOPS_FOLLOW.queuedOfflineMinutes)
    return {
      ground: 'offline',
      why: `the request has waited ${Math.floor(minutes(f.createdAt, now))} minutes and no DevOps shift started`,
    };
  if (f.runtimeRefusal)
    return { ground: 'devops_problem', why: "the DevOps engineer's runtime refused the work" };
  if (f.failedAttempts24h >= DEVOPS_FOLLOW.failedAttempts)
    return {
      ground: 'devops_problem',
      why: `DevOps failed this job ${f.failedAttempts24h} times in 24 hours`,
    };
  if (
    isOpen(f.status) &&
    !f.waitingForApproval &&
    minutes(f.lastProgressAt, now) >= DEVOPS_FOLLOW.stuckMinutes
  )
    return {
      ground: 'stuck',
      why: `no progress for ${Math.floor(minutes(f.lastProgressAt, now))} minutes`,
    };
  return null;
}

export type FollowVerdict =
  | { do: 'nothing' }
  | { do: 'close'; outcome: 'fixed' }
  | {
      do: 'wake';
      cause: 'devops_ended' | 'devops_unclosed' | RepairGround;
      urgent: boolean;
      why?: string;
    };

/**
 * What the operator does with one of Ada's requests this pass. `conditionCleared`: the card is no longer parked on it
 * nor blocked (or the request has no card).
 */
export function followVerdict(
  f: DevopsFollowFacts & { closed: boolean; conditionCleared: boolean },
  now: Date,
): FollowVerdict {
  if (f.closed) return { do: 'nothing' };
  if (isDevopsFollowTerminal(f.status)) {
    if (f.status === 'done' && f.conditionCleared) return { do: 'close', outcome: 'fixed' };
    const ended = f.endedAt ?? f.lastProgressAt;
    if (minutes(ended, now) >= DEVOPS_FOLLOW.closeWithinMinutes)
      return { do: 'wake', cause: 'devops_unclosed', urgent: false };
    return { do: 'wake', cause: 'devops_ended', urgent: f.status !== 'done' };
  }
  const g = repairGround(f, now);
  if (g) return { do: 'wake', cause: g.ground, urgent: true, why: g.why };
  return { do: 'nothing' };
}

export type ConflictFollowVerdict =
  | { do: 'nothing' }
  | { do: 'close'; outcome: 'fixed' | 'not_needed' }
  /** Close as not_fixed and wake Ada once: the attempt failed. */
  | { do: 'close_failed' }
  | { do: 'wake'; cause: RepairGround; urgent: true; why: string };

/**
 * What the operator does at Hands-off with a conflict request the server opened for a card (origin `conflict`). Only a
 * move the runner applied (`applied`, the runner's measurement, never the summary text) is fixed; a failed attempt, a
 * move set aside or "Not resolved:" (done with no move) closes as not fixed and wakes her. `conditionCleared`: the card
 * is no longer parked on the request. Ada's own requests keep {@link followVerdict}.
 */
export function conflictFollowVerdict(
  f: DevopsFollowFacts & { closed: boolean; conditionCleared: boolean; applied: boolean },
  now: Date,
): ConflictFollowVerdict {
  if (f.closed) return { do: 'nothing' };
  if (isDevopsFollowTerminal(f.status)) {
    if (!f.conditionCleared) return { do: 'nothing' };
    if (f.status === 'cancelled') return { do: 'close', outcome: 'not_needed' };
    if (f.status === 'done' && f.applied) return { do: 'close', outcome: 'fixed' };
    return { do: 'close_failed' };
  }
  const g = repairGround(f, now);
  return g ? { do: 'wake', cause: g.ground, urgent: true, why: g.why } : { do: 'nothing' };
}
