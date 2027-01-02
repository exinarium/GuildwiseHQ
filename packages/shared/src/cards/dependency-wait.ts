import { z } from 'zod';
import { DEPENDENCY_KIND_LABEL, DependencyKind } from './dependency-kind.ts';

/**
 * What a card held by a dependency waits for:
 * - `landed`: the other card has to land on the working branch;
 * - `review`: the other card has to pass review (the card is then built on its branch: build ahead);
 * - `update`: the card's branch has to be brought up to date with the other card (or rebuilt without it);
 * - `decision`: the other card was cancelled and Ada (or the owner) decides how this card goes on.
 */
export const DependencyAwaited = z.enum(['landed', 'review', 'update', 'decision']);
export type DependencyAwaited = z.infer<typeof DependencyAwaited>;

const Time = z.iso.datetime();

/** One open dependency a card waits on. */
export const DependencyWaitLineSchema = z.object({
  cardId: z.uuid(),
  ref: z.string(),
  title: z.string(),
  kind: DependencyKind,
  awaited: DependencyAwaited,
  /** How it acts for this card when not its kind ('only the order' acts as 'needs the code' where building ahead is not possible). */
  actsAs: DependencyKind.optional(),
  /** Since when the card waits for this line. */
  since: Time,
  /** The open decision on the desk (`decision` only). */
  deskItemId: z.uuid().optional(),
  /** `decision` only: the rebuild of the card's branch without the cancelled card's commit failed; the owner decides. */
  rebuildFailed: z.boolean().optional(),
  /** `decision` only: the cancelled card is the base card this card's branch is built on. */
  builtOn: z.boolean().optional(),
});
export type DependencyWaitLine = z.infer<typeof DependencyWaitLineSchema>;

/** Why a card waits on its dependencies, and since when (the earliest line). */
export const DependencyWaitSchema = z.object({
  since: Time,
  reason: z.string(),
  on: z.array(DependencyWaitLineSchema),
});
export type DependencyWait = z.infer<typeof DependencyWaitSchema>;

/** The desk question raised for each dependent card when a card it depends on is cancelled. */
export const DEPENDENCY_CANCELLED_SUBKIND = 'dependency_cancelled';

/** The options of that question. */
export const DEPENDENCY_DECISION_OPTIONS = {
  drop: 'drop',
  rebuild: 'rebuild',
  replace: 'replace',
  cancel: 'cancel',
} as const;
export const DependencyDecisionChoice = z.enum(['drop', 'rebuild', 'replace', 'cancel']);
export type DependencyDecisionChoice = z.infer<typeof DependencyDecisionChoice>;

/** Ada may cancel at most this many dependent cards of one cancelled card herself (the owner's mass-cancel rule). */
export const DEPENDENCY_CANCEL_CAP = 3;

/** "2 h 5 min", "12 min", "under a minute": the time between two instants. */
export function elapsedText(from: Date | string, now: Date): string {
  const ms = Math.max(0, now.getTime() - new Date(from).getTime());
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'under a minute';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

/** The text of one wait line: "GWP-611 to pass review (needs the code)". */
export function dependencyWaitLineText(
  l: Pick<DependencyWaitLine, 'ref' | 'kind' | 'awaited' | 'actsAs' | 'rebuildFailed' | 'builtOn'>,
): string {
  const kind = DEPENDENCY_KIND_LABEL[l.kind];
  switch (l.awaited) {
    case 'decision':
      if (l.builtOn)
        return l.rebuildFailed
          ? `a decision on ${l.ref}: the base card was cancelled (this branch is built on it; the branch rebuild failed; the owner decides)`
          : `a decision on ${l.ref}: the base card was cancelled (this branch is built on it; Ada decides)`;
      return l.rebuildFailed
        ? `a decision on cancelled ${l.ref} (the branch rebuild failed; the owner decides)`
        : `a decision on cancelled ${l.ref} (Ada decides)`;
    case 'update':
      return `this branch to be updated on ${l.ref} (${kind})`;
    case 'review':
      return `${l.ref} to pass review (${kind})`;
    default:
      return `${l.ref} to land${(l.actsAs ?? l.kind) === 'order' ? ' before it merges' : ''} (${kind})`;
  }
}

/**
 * The one sentence the board, the card detail and Ada read: on what the card waits and since when.
 * "Waiting for GWP-611 to pass review (needs the code); GWP-612 to land before it merges (only the order), since
 * 2026-12-24 14:02 UTC (2 h). It moves on its own when the wait ends or the order is removed."
 */
export function dependencyWaitText(w: Pick<DependencyWait, 'since' | 'on'>, now: Date): string {
  const at = new Date(w.since).toISOString().slice(0, 16).replace('T', ' ');
  const lines = w.on.map(dependencyWaitLineText).join('; ');
  const tail = w.on.some((l) => l.awaited === 'decision')
    ? ' It goes on once the decision is taken.'
    : ' It moves on its own when the wait ends or the order is removed.';
  return `Waiting for ${lines}, since ${at} UTC (${elapsedText(w.since, now)}).${tail}`;
}
