/**
 * The owner's Desk in Ada's chat: the order of "what needs me?", the words of each line, the yes and no of an item and the
 * one-line read-back. Pure; the server feeds it its own rows. GWP-606's owner's-word path still decides every item.
 */
import type { OwnerWordChoice } from '../ceo/owner-word.ts';
import type { DeskChoice, DeskItemDecision } from './choices.ts';

/** At most this many items in one "what needs me?" list; "show more" lists up to `DESK_CHAT_MORE`. */
export const DESK_CHAT_LIST_MAX = 10;
export const DESK_CHAT_MORE = 20;

/** What one waiting item says about itself, read from its Desk DTO and row. */
export interface DeskChatItemFacts {
  id: string;
  kind: string;
  subkind: string | null;
  title: string;
  cardRef: string | null;
  /** The base branch of the item's card (for the merge read-back). */
  baseBranch?: string | null | undefined;
  /** The stage of the item's card (for an approval step that is not a design). */
  stage?: string | null | undefined;
  holdAction: string | null;
  holdLabel: string | null;
  /** A release or deploy version, or a CI environment. */
  subjectRef?: string | null | undefined;
  urgent: boolean;
  pinned: boolean;
  blocking: boolean;
  affectedCount: number;
  /** Open cards that wait for this item's card. */
  openDependents: number;
  createdAt: string | Date;
  decision: DeskItemDecision | null | undefined;
}

export const DESK_CHAT_WORDS = {
  noAdvice: 'Ada has no recommendation for this one.',
  more: (n: number) => `And ${n} more: say "show more" or open the Desk.`,
  none: 'Nothing is waiting for you.',
  passkey: (link: string) => `Needs your passkey: ${link}`,
  deskOnly: (link: string) => `Decide it on the Desk: ${link}`,
  wait: {
    approve_design: (ref: string) => `the build of ${ref} does not start`,
    merge: (ref: string, n: number) =>
      `${ref} stays unmerged${n > 0 ? `, ${n} card${n === 1 ? '' : 's'} waiting for it stay${n === 1 ? 's' : ''} blocked` : ''}`,
    requirement_gap: (ref: string) => `${ref} stays open at finish`,
    manual_qa: (ref: string) => `${ref} is not marked done`,
    approve_release: 'the release does not go out',
    approve_deploy: 'the deploy does not go out',
    ci_blocked: (env: string) => `${env} is not updated`,
    parked: (ref: string) => `${ref} stays parked`,
    other: 'it stays on your Desk; nothing else waits on it',
  },
  unclear: (ref: string) =>
    `Your words for ${ref} were unclear: ask once (aom ceo desk clarify), or leave it waiting if you already asked.`,
  asked: (ref: string) => `Asked which you meant for ${ref}.`,
  left: {
    unclear: (ref: string) => `Left ${ref} waiting: your answer was unclear.`,
    owner_waits: (ref: string) => `Left ${ref} waiting: you said it can wait.`,
    needs_passkey: (ref: string, link: string) => `Left ${ref} waiting: it needs your passkey: ${link}.`,
    desk_only: (ref: string, link: string) => `Left ${ref} waiting: decide it on the Desk: ${link}.`,
  },
} as const;

export type DeskChatLeaveWhy = keyof typeof DESK_CHAT_WORDS.left;

/** The short name of an item in a line: its card ref, else the start of its id. */
export const deskChatRef = (i: { id: string; cardRef: string | null }): string =>
  i.cardRef ?? `item ${i.id.slice(0, 8)}`;

const DECISION_SUBJECTS: ReadonlySet<string> = new Set([
  'approval_step',
  'large_merge',
  'requirement_gap',
  'manual_qa',
]);

/**
 * The urgency tier: 0 blocks a release or the floor (urgent, a release or deploy, CI, or a blocker other open cards wait
 * for), 1 holds a card's progress (blocking or a decision), 2 everything else.
 */
export function urgencyTier(i: DeskChatItemFacts): 0 | 1 | 2 {
  if (i.urgent || i.pinned) return 0;
  if (i.holdAction === 'approve_release' || i.holdAction === 'approve_deploy') return 0;
  if (i.subkind === 'ci_blocked') return 0;
  if (i.blocking && i.openDependents > 0) return 0;
  if (i.blocking || (i.subkind && DECISION_SUBJECTS.has(i.subkind))) return 1;
  return 2;
}

/** Most urgent first: tier, then more affected cards, then oldest, then id. */
export function byUrgency(a: DeskChatItemFacts, b: DeskChatItemFacts): number {
  return (
    urgencyTier(a) - urgencyTier(b) ||
    b.affectedCount - a.affectedCount ||
    new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** "GWP-123 approve design: "Sign-in page"". The title is quoted: it is written by agents. */
export function whatLine(i: DeskChatItemFacts): string {
  const label = i.holdLabel ?? 'decide';
  return `${deskChatRef(i)} ${label}: "${i.title.replace(/\s+/g, ' ').slice(0, 140)}"`;
}

/** Ada's advice: the recommended choice and its reason. A standing fact is said as a plain sentence, never as advice. */
export function adviceLine(decision: DeskItemDecision | null | undefined): string {
  const rec = decision?.recommended;
  const choice = rec ? decision?.choices.find((c) => c.id === rec.choiceId) : undefined;
  if (!rec || !choice) return DESK_CHAT_WORDS.noAdvice;
  if (rec.fact) return `${DESK_CHAT_WORDS.noAdvice} ${rec.reason.replace(/\s+/g, ' ').slice(0, 160)}`;
  return `Ada advises: ${choice.label}${rec.reason ? ` (${rec.reason.replace(/\s+/g, ' ').slice(0, 160)})` : ''}.`;
}

/** "2 days", "5 hours", "10 minutes". */
export function ageWords(from: string | Date, now: Date): string {
  const ms = Math.max(0, now.getTime() - new Date(from).getTime());
  const min = Math.floor(ms / 60_000);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (min < 60) return plural(Math.max(1, min), 'minute');
  const h = Math.floor(min / 60);
  if (h < 48) return plural(h, 'hour');
  return plural(Math.floor(h / 24), 'day');
}

/** What happens if the owner waits, with how long it has waited. */
export function ifYouWaitLine(i: DeskChatItemFacts, now: Date): string {
  const ref = deskChatRef(i);
  const w = DESK_CHAT_WORDS.wait;
  let line: string;
  if (i.subkind === 'requirement_gap') line = w.requirement_gap(ref);
  else if (i.subkind === 'manual_qa') line = w.manual_qa(ref);
  else if (i.subkind === 'ci_blocked') line = w.ci_blocked(i.subjectRef ?? 'the environment');
  else if (i.holdAction === 'approve_design') line = w.approve_design(ref);
  else if (i.holdAction === 'merge') line = w.merge(ref, i.openDependents);
  else if (i.holdAction === 'approve_release') line = w.approve_release;
  else if (i.holdAction === 'approve_deploy') line = w.approve_deploy;
  else if (i.blocking && (i.kind === 'question' || i.kind === 'escalation')) line = w.parked(ref);
  else line = w.other;
  return `If you wait: ${line} (waiting ${ageWords(i.createdAt, now)}).`;
}

/** One numbered line of the list. */
export function waitingLine(
  n: number,
  i: DeskChatItemFacts,
  now: Date,
  flags: { passkeyOnly: boolean; deskOnly: boolean; link: string },
): string {
  const tail = flags.passkeyOnly
    ? ` ${DESK_CHAT_WORDS.passkey(flags.link)}`
    : flags.deskOnly
      ? ` ${DESK_CHAT_WORDS.deskOnly(flags.link)}`
      : '';
  return `${n}. ${whatLine(i)}. ${adviceLine(i.decision)} ${ifYouWaitLine(i, now)}${tail}`;
}

/**
 * The GWP-606 choice a GWP-607 choice makes, by its effect; null when the owner's-word path does not carry that effect
 * (QA, CI, journeys, phase reopen, budget, workstation holds, the release sheet): the owner decides those on the Desk.
 */
export function ownerWordChoiceOf(c: DeskChoice): { choice: OwnerWordChoice; text?: string } | null {
  const e = c.effect;
  switch (e.via) {
    case 'resolve':
      return e.resolution === 'approved'
        ? { choice: 'approve' }
        : e.resolution === 'rejected'
          ? { choice: 'reject' }
          : e.resolution === 'acknowledged'
            ? { choice: 'acknowledge' }
            : null;
    case 'approval':
      return { choice: e.action === 'approve' ? 'approve' : 'reject' };
    case 'answer':
      if (e.optionId) return { choice: `option:${e.optionId}` };
      return e.text ? { choice: 'answer', text: e.text } : null;
    case 'dismiss':
      return { choice: 'dismiss' };
    default:
      return null;
  }
}

const isYes = (c: DeskChoice) =>
  (c.effect.via === 'resolve' && c.effect.resolution === 'approved') ||
  (c.effect.via === 'approval' && c.effect.action === 'approve');
const isNo = (c: DeskChoice) =>
  (c.effect.via === 'resolve' && c.effect.resolution === 'rejected') ||
  (c.effect.via === 'approval' && c.effect.action === 'send_back') ||
  c.effect.via === 'dismiss';

/**
 * What a bare "yes" and "no" mean for this item: yes is its one approving choice (or the recommended answer option of a
 * question), no its one rejecting or dismissing choice. Null when there is none or more than one: Ada asks.
 */
export function yesNoOf(
  decision: DeskItemDecision | null | undefined,
  /**
   * The advice the owner was shown (the choice id recorded with the list); a yes to an answer option means only that
   * one. Left out: the item's current advice (used while the list itself is being made).
   */
  advised?: string | null,
): {
  yes: string | null;
  no: string | null;
} {
  if (!decision) return { yes: null, no: null };
  const carried = decision.choices.filter((c) => ownerWordChoiceOf(c) !== null);
  const yesChoices = carried.filter(isYes);
  let yes = yesChoices.length === 1 ? (yesChoices[0]?.id ?? null) : null;
  if (!yes && yesChoices.length === 0) {
    const shown = advised === undefined ? decision.recommended?.choiceId : advised;
    const rec = shown ? carried.find((c) => c.id === shown) : undefined;
    if (rec?.effect.via === 'answer' && rec.effect.optionId) yes = rec.id;
  }
  // a no that is an approving choice's opposite: prefer reject or send back over dismiss when both exist
  const rejecting = carried.filter((c) => isNo(c) && c.effect.via !== 'dismiss');
  const noChoices = rejecting.length ? rejecting : carried.filter(isNo);
  return { yes, no: noChoices.length === 1 ? (noChoices[0]?.id ?? null) : null };
}

/** The choice the owner named: 'yes', 'no', a choice id or a choice label. Null when it is none of them. */
export function deskChatChoiceOf(
  decision: DeskItemDecision | null | undefined,
  said: string,
  /** The advice recorded with the list the owner answered (see yesNoOf). */
  advised?: string | null,
): { choice: DeskChoice | null; unclear: boolean } {
  if (!decision) return { choice: null, unclear: false };
  const s = said.trim().toLowerCase();
  if (s === 'yes' || s === 'no') {
    const id = yesNoOf(decision, advised)[s];
    const choice = id ? (decision.choices.find((c) => c.id === id) ?? null) : null;
    return { choice, unclear: !choice };
  }
  const norm = (x: string) =>
    x
      .replace(/[\s_-]+/g, ' ')
      .trim()
      .toLowerCase();
  const choice =
    decision.choices.find((c) => c.id.toLowerCase() === s) ??
    decision.choices.find((c) => norm(c.label) === norm(said)) ??
    null;
  return { choice, unclear: false };
}

export type DeskChatOutcome =
  | 'decided'
  | 'needs_passkey'
  | 'desk_only'
  | 'unclear'
  | 'refused'
  | 'asked'
  | 'left_waiting';

/** The one line Ada reads back after deciding an item. */
export function readbackLine(i: DeskChatItemFacts, choice: DeskChoice, note?: string | undefined): string {
  const ref = deskChatRef(i);
  const withNote = note?.trim() ? ' with your note' : '';
  const e = choice.effect;
  if (i.subkind === 'approval_step' && e.via === 'approval') {
    const design = i.holdAction === 'approve_design';
    if (e.action === 'approve')
      return design ? `Approved the ${ref} design.` : `Approved ${ref}${i.stage ? ` at ${i.stage}` : ''}.`;
    return design ? `Sent the ${ref} design back${withNote}.` : `Sent ${ref} back${withNote}.`;
  }
  if (i.subkind === 'requirement_gap' && e.via === 'resolve')
    return e.resolution === 'approved' ? `Finished ${ref} anyway.` : `Kept ${ref} open.`;
  if (i.subkind === 'large_merge' && e.via === 'resolve')
    return e.resolution === 'approved'
      ? `Approved the ${ref} merge${i.baseBranch ? ` into ${i.baseBranch}` : ''}.`
      : `Rejected the ${ref} merge.`;
  if ((i.kind === 'question' || i.kind === 'escalation') && e.via === 'answer')
    return `Answered the ${ref} question: ${choice.label}.`;
  if (e.via === 'dismiss') return `Dismissed ${ref}${withNote}.`;
  return `${choice.label}: ${ref}${withNote}.`;
}

/** The read-back of an item that needs the passkey or the Desk. */
export const passkeyLine = (
  i: { id: string; cardRef: string | null; holdLabel?: string | null },
  link: string,
) => `${deskChatRef(i)}${i.holdLabel ? ` (${i.holdLabel})` : ''} needs your passkey: ${link}.`;
export const deskOnlyLine = (i: { id: string; cardRef: string | null }, link: string) =>
  `Decide ${deskChatRef(i)} on the Desk: ${link}.`;
