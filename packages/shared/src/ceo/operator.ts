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
  'ci_red',
  'pin_lag',
  'draft_ready',
  'release_backlog',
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
} as const;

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
}

/** Whether Ada may act on a condition now. The order of the rules is part of the spec. */
export function operatorGate(i: OperatorGateInput): OperatorVerdict {
  if (i.hardNever) return { do: 'desk', why: 'this is always yours' };
  if (i.reservedKey && !i.reservedDelegated) return { do: 'desk', why: 'this is reserved for you' };
  // The triage gates each item itself (also at Hands-on, where it only suggests).
  if (i.kind === 'release_backlog') return { do: 'act' };
  if (i.level === 'hands_on') return { do: 'report', why: 'you are at Hands-on: Ada waits for you' };
  if (i.switchKind && i.switchOf(i.switchKind) === 'owner')
    return { do: 'desk', why: 'your setting for this is Ask me' };
  if (OPERATOR_SECTION3_KINDS.includes(i.kind)) {
    // Never `desk`: CI and pins are not asked of the owner at Hands-off and Check-ins.
    if (i.classMode !== 'decide')
      return { do: 'report', why: 'your setting for this action keeps it from Ada' };
    return { do: 'act' };
  }
  if (i.classMode === 'never') return { do: 'report', why: 'your setting for this action keeps it from Ada' };
  if (i.needsJudgment) return { do: 'wake', reason: 'a choice is needed' };
  return { do: 'act' };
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
