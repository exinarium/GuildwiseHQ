import type { TriageReportEntry } from '../backlog/triage.ts';
import { renderTriageLines } from '../backlog/triage.ts';
import type { InvolvementKind, InvolvementLevel, SwitchValue } from './involvement-schema.ts';
import type { OwnerReservedKey } from './policy.ts';

/**
 * The operator loop (GW2-07, GWP-420): Ada watches the board on a steady cadence and acts within the owner's involvement
 * level. This file holds the pure parts: the constants, the "act, wake, leave or report" gate and the words of the
 * "What I did" section of her report.
 */

export const OPERATOR_KINDS = [
  'stuck',
  'environment',
  /** Ada follows each DevOps request she filed until she closes it (owner's Card 71). */
  'devops_follow',
  'ci_red',
  'pin_lag',
  'draft_ready',
  'release_backlog',
  // Every queue keeps moving (GWP-602).
  'question',
  'blocked',
  'design_wait',
  'merge_conflict',
  'merge_check',
  'draft_ba',
  'board_still',
] as const;
export type OperatorKind = (typeof OPERATOR_KINDS)[number];

export const OPERATOR = {
  /** One operator step per organization every 5 minutes (the sweep itself runs every 60 seconds). */
  intervalMinutes: 5,
  maxActsPerPass: 5,
  maxWakesPerPass: 3,
  /** A key closed less than this long ago does not act again (flap guard). */
  cooldownHours: 6,
  claimIdleHours: 2,
  stopLossWaitMinutes: 30,
  handoffRefusals: 2,
  draftQuietMinutes: 30,
  /** A board with movable open cards, no running shift and no progress this long stands still. */
  stillMinutes: 30,
  /** A board that still stands still this long after it was found wakes Ada again (once). */
  stillDueMinutes: 15,
  /** A blocked card that no open item holds is a stall after this long. */
  blockedWaitMinutes: 15,
  /** A design held for Ada, an idle merge check and a queued BA spec task are stalls after this long. */
  queueWaitMinutes: 30,
} as const;

/** The order a pass handles its conditions in (deadline kinds first). */
export const OPERATOR_ORDER: readonly OperatorKind[] = [
  'question',
  'board_still',
  'ci_red',
  'environment',
  'devops_follow',
  'merge_conflict',
  'merge_check',
  'blocked',
  'design_wait',
  'pin_lag',
  'stuck',
  'draft_ba',
  'draft_ready',
  'release_backlog',
];

/** A question that stops a card gets a first action within 15 minutes, at any hour (quiet hours are never read). */
export const QUESTION_CLOCK = {
  /** The rule: a first action within this many minutes of the question being asked. */
  firstActionMinutes: 15,
  /** No first action yet: Ada gets a deadline wake. */
  nudgeMinutes: 5,
  /** Still no first action: the system passes it on, so the rule holds even when Ada cannot run. */
  guardMinutes: 12,
  /** After the first action, still open and still blocking: one more wake for Ada. */
  followUpMinutes: 60,
} as const;

export type QuestionClockStep = 'nudge' | 'guard' | 'follow_up' | 'none';

/**
 * What the question clock does now for one open blocking question (pure). `askedAt` is T0; `firstActionAt` the earliest
 * first action seen (or null); `nudged`/`followedUp` whether that wake was already written.
 */
export function questionClockStep(q: {
  askedAt: Date;
  now: Date;
  firstActionAt: Date | null;
  nudged: boolean;
  followedUp: boolean;
}): QuestionClockStep {
  const age = q.now.getTime() - q.askedAt.getTime();
  if (q.firstActionAt) {
    const since = q.now.getTime() - q.firstActionAt.getTime();
    return !q.followedUp && since >= QUESTION_CLOCK.followUpMinutes * 60_000 ? 'follow_up' : 'none';
  }
  if (age >= QUESTION_CLOCK.guardMinutes * 60_000) return 'guard';
  if (!q.nudged && age >= QUESTION_CLOCK.nudgeMinutes * 60_000) return 'nudge';
  return 'none';
}

/** CI and pins are never asked of the owner at Hands-off and Check-ins (GW2-07 section 3). */
export const OPERATOR_SECTION3_KINDS: readonly OperatorKind[] = ['ci_red', 'pin_lag'];

export type OperatorVerdict =
  /** Ada acts herself, through the normal action path. */
  | { do: 'act' }
  /** Judgment is needed: Ada is woken with the facts. */
  | { do: 'wake'; reason: string }
  /** The owner's: it stays (or is raised) on the owner's Desk. The loop never creates a new owner item. */
  | { do: 'desk'; why: string }
  /** No action at this level or setting: listed in the report only. */
  | { do: 'report'; why: string };

export interface OperatorGateInput {
  kind: OperatorKind;
  /** `involvementOf(storedPolicy).level` (absent block = hands_on). */
  level: InvolvementLevel;
  /** `(k) => effectiveSwitch(storedPolicy, k)`. */
  switchOf: (k: InvolvementKind) => SwitchValue;
  /** The reserved key of the item or remedy, when it has one. */
  reservedKey?: OwnerReservedKey | null | undefined;
  /** The effective policy delegates the reserved key to Ada. */
  reservedDelegated: boolean;
  /** The remedy touches a hard-never class. */
  hardNever: boolean;
  /** The effective policy's mode for the remedy's class. */
  classMode: 'decide' | 'recommend' | 'never';
  /** The remedy is a choice (a loop, an unclaimed card): Ada decides, so she is woken. */
  needsJudgment: boolean;
  /** The GW2-07 switch that governs the condition (environment problem, budget extension). */
  switchKind?: InvolvementKind | undefined;
  /** The CEO's configured name, for the reasons the owner reads (Ada when not given). */
  ceoName?: string | undefined;
}

/** Whether Ada may act on a condition now. The order of the rules is part of the spec. */
export function operatorGate(i: OperatorGateInput): OperatorVerdict {
  const name = i.ceoName?.trim() || 'Ada';
  if (i.hardNever) return { do: 'desk', why: 'this is always yours' };
  if (i.reservedKey && !i.reservedDelegated) return { do: 'desk', why: 'this is reserved for you' };
  // The triage gates each item itself (also at Hands-on, where it only suggests).
  if (i.kind === 'release_backlog') return { do: 'act' };
  if (i.level === 'hands_on') return { do: 'report', why: `you are at Hands-on: ${name} waits for you` };
  if (i.switchKind && i.switchOf(i.switchKind) === 'owner')
    return { do: 'desk', why: 'your setting for this is Ask me' };
  if (OPERATOR_SECTION3_KINDS.includes(i.kind)) {
    // Never `desk`: CI and pins are not asked of the owner at Hands-off and Check-ins.
    if (i.classMode !== 'decide')
      return { do: 'report', why: `your setting for this action keeps it from ${name}` };
    return { do: 'act' };
  }
  if (i.classMode === 'never')
    return { do: 'report', why: `your setting for this action keeps it from ${name}` };
  if (i.needsJudgment) return { do: 'wake', reason: 'a choice is needed' };
  return { do: 'act' };
}

// ------------------------------------------------------------------------------------------------ the wake decision

/** What the operator last told Ada about one condition (kept on its log row). */
export interface WakeMemory {
  /** The state fingerprint Ada was last woken with (null: a row from before this was kept). */
  state: string | null;
  /** Set conditions: member id -> the member's state and when it was last seen (ISO). */
  members: Record<string, { state: string; seenAt: string }>;
  /** When Ada was last woken for this condition (ISO), null if never. */
  wokeAt: string | null;
}

/** A condition as the operator sees it on this pass. */
export interface WakeNow {
  /** The condition's state fingerprint; undefined: the key alone says it. */
  state?: string | undefined;
  /** Set conditions (unclaimed cards): member id -> member state. */
  members?: Record<string, string> | undefined;
  /** An escalation deadline: the condition wakes Ada again, once, when it falls due. */
  dueAt?: Date | undefined;
}

export type WakeWhy = 'new' | 'changed' | 'due' | 'known';

export interface WakeDecision {
  wake: boolean;
  why: WakeWhy;
  /** The members that made a set condition change (new, back after a long absence, or in another state). */
  added: string[];
  /** What to remember for the next pass (write it only when the wake was sent, or when nothing woke). */
  memory: WakeMemory;
}

/** The canonical fingerprint of a member set: `id=state` pairs, sorted by id. */
export function fingerprintOf(members: Record<string, string>): string {
  return Object.keys(members)
    .sort()
    .map((k) => `${k}=${members[k]}`)
    .join(',');
}

/**
 * Whether the operator wakes Ada for a condition she may already know (GWP-601): only when it is new, its state changed
 * since she was last told, or a deadline fell due. A set that only shrinks does not wake; a member that leaves and comes
 * back within `rememberMs` is not new. Each deadline fires once. When unsure (no remembered state), it wakes.
 */
export function operatorWakeDecision(
  prev: WakeMemory | null,
  cur: WakeNow,
  now: Date,
  rememberMs: number = OPERATOR.cooldownHours * 3_600_000,
): WakeDecision {
  const at = now.toISOString();
  const members: WakeMemory['members'] = {};
  const added: string[] = [];
  if (cur.members) {
    for (const [id, state] of Object.entries(cur.members)) {
      members[id] = { state, seenAt: at };
      const was = prev?.members[id];
      if (!was || now.getTime() - new Date(was.seenAt).getTime() > rememberMs || was.state !== state)
        added.push(id);
    }
  }
  // Members that left recently are remembered, so a flapping card is not new when it comes back.
  for (const [id, m] of Object.entries(prev?.members ?? {}))
    if (!members[id] && now.getTime() - new Date(m.seenAt).getTime() <= rememberMs) members[id] = m;
  added.sort();
  const memory = (wake: boolean): WakeMemory => ({
    state: cur.state ?? (cur.members ? fingerprintOf(cur.members) : null) ?? prev?.state ?? null,
    members,
    wokeAt: wake ? at : (prev?.wokeAt ?? null),
  });
  const decide = (why: WakeWhy): WakeDecision => ({
    wake: why !== 'known',
    why,
    added: why === 'known' ? [] : added,
    memory: memory(why !== 'known'),
  });
  if (!prev) return decide('new');
  if (cur.members && added.length) return decide('changed');
  if (!cur.members && cur.state !== undefined && cur.state !== prev.state) return decide('changed');
  if (cur.dueAt && cur.dueAt.getTime() <= now.getTime()) {
    if (!prev.wokeAt || cur.dueAt.getTime() > new Date(prev.wokeAt).getTime()) return decide('due');
  }
  return decide('known');
}

// ------------------------------------------------------------------------------------------------ the report

export type OperatorOutcome = 'acted' | 'woke_ada' | 'left_for_owner' | 'reported' | 'failed' | 'in_progress';

export interface OperatorEntry {
  key: string;
  kind: OperatorKind;
  at: string;
  saw: string;
  did: string;
  outcome: OperatorOutcome;
  link?: { kind: 'card' | 'devops' | 'desk' | 'ci'; id: string; label: string } | undefined;
  why?: string | undefined;
  actionId?: string | undefined;
  /** The triage verdicts of a `release_backlog` run, printed as child lines. */
  triage?: TriageReportEntry[] | undefined;
}

export const OPERATOR_EMPTY_TEXT = 'Nothing needed me since the last report.';

/** One entry as a plain line. */
export function operatorLine(e: OperatorEntry): string {
  const ref = e.link ? ` (${e.link.label})` : '';
  const why = e.why ? ` Why: ${e.why}` : '';
  if (e.outcome === 'left_for_owner') return `Left for you: ${e.saw}.${why}`;
  if (e.outcome === 'reported') return `Saw: ${e.saw}. ${e.did}${why}`;
  if (e.outcome === 'in_progress') return `Saw: ${e.saw}. Doing: ${e.did}${ref}.${why}`;
  if (e.outcome === 'failed') return `Saw: ${e.saw}. Tried: ${e.did}${ref}.${why}`;
  return `Saw: ${e.saw}. Did: ${e.did}${ref}.${why}`;
}

/** The "What I did" section as markdown. Always present, so the owner learns where to look. */
export function renderOperatorSection(entries: readonly OperatorEntry[]): string {
  const body = entries.length
    ? entries
        .map((e) =>
          [
            `- ${operatorLine(e)}`,
            ...renderTriageLines(e.triage ?? []).map((l) => `  - ${l.trimStart()}`),
          ].join('\n'),
        )
        .join('\n')
    : OPERATOR_EMPTY_TEXT;
  return `## What I did\n${body}`;
}
