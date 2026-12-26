import {
  type DeskHold,
  type DeskHoldAction,
  PLATFORM_DESK_SUBKIND,
  RELEASE_SIGNATURE_SUBKIND,
} from '@aom/shared';
import type { Row } from '../db/sql.ts';

/**
 * The one classification of open Desk items: "Waiting on you" or "For your information". The Desk list, its counts, the
 * app badge, the push and the CEO summaries all use these predicates, so their numbers can never differ. Every SQL
 * fragment here uses table alias `d` (desk_items) and no parameters, so it fits into any query.
 */

/** The cards an item holds: its card and its affected cards. */
export const HELD_CARDS_SQL = `(d.affected_card_ids || CASE WHEN d.card_id IS NULL THEN '{}'::uuid[] ELSE ARRAY[d.card_id] END)`;

/** A card (alias `c`) parked on an open Desk item: blocked, with a blocker row whose item is still open. */
export const cardParkedOnDeskSql = (c: string) =>
  `(${c}.status = 'blocked' AND EXISTS (SELECT 1 FROM card_blockers pb JOIN desk_items pd ON pd.id = pb.desk_item_id WHERE pb.card_id = ${c}.id AND pd.status = 'open'))`;

/**
 * A card that moved on (alias `c`): done, cancelled, or merged and waiting only for manual QA. A merged card in QA that
 * is parked on an open Desk item is still live.
 */
export const cardSettledSql = (c: string) =>
  `(${c}.status IN ('done','cancelled') OR (${c}.finalize_result->>'mergeCommit' IS NOT NULL AND ${c}.stage IN ('qa_steps','manual_qa') AND NOT ${cardParkedOnDeskSql(c)}))`;

const CARD_OPEN = `hc.id = d.card_id AND hc.status NOT IN ('done','cancelled')`;

/**
 * Decision subkinds: what they hold is their own decision, not the card's progress. The SQL says whether that decision
 * is still pending; `null` means "pending while the item is open" (its own decide path closes it).
 */
export const DECISION_SUBJECTS: Readonly<Record<string, string | null>> = {
  // The card still sits at the approval step the item asks about.
  approval_step: `EXISTS (SELECT 1 FROM cards hc WHERE ${CARD_OPEN} AND hc.stage = d.data->>'stageId')`,
  // The merge still waits for the approval (or its approved merge is running).
  large_merge: `EXISTS (SELECT 1 FROM cards hc WHERE ${CARD_OPEN} AND hc.finalize_state IN ('awaiting_approval','running'))`,
  // The card still waits for the owner's decision on the requirement gap.
  requirement_gap: `EXISTS (SELECT 1 FROM cards hc WHERE ${CARD_OPEN} AND hc.finalize_desk_item_id = d.id)`,
  // Manual QA of a card that is still open.
  manual_qa: `EXISTS (SELECT 1 FROM cards hc WHERE ${CARD_OPEN})`,
  journey_gate: null,
  workstation_hold: null,
  workstation_local_step: null,
  devops: null,
  [RELEASE_SIGNATURE_SUBKIND]: null,
  ship_release: null,
  [PLATFORM_DESK_SUBKIND.deployApproval]: null,
  [PLATFORM_DESK_SUBKIND.downtimeApproval]: null,
  ceo_permission: null,
  // "<Env> is blocked: CI fails in …" (CI_BLOCKED_SUBKIND): the environment cannot be updated until CI passes or the
  // owner acts; the item closes itself once CI passes again.
  ci_blocked: null,
};

const quoted = (s: string) => `'${s.replace(/'/g, "''")}'`;
const DECISION_LIST = Object.keys(DECISION_SUBJECTS).map(quoted).join(',');

/** The item is a decision: an approval, or one of the decision subkinds (alias `d`). */
export const DESK_DECISION_SQL = `(d.kind = 'approval' OR COALESCE(d.subkind, '') IN (${DECISION_LIST}))`;

/** The item holds something: it parks a card (`blocking`), or it is a decision (alias `d`). */
export const DESK_HOLDS_SQL = `(d.blocking OR ${DESK_DECISION_SQL})`;

/**
 * What the item holds is still live (alias `d`). Any other approval (a taste rule, a hire, ...) holds only its own
 * decision: pending while it is open, whatever happens to the card it came from.
 */
export const DESK_SUBJECT_LIVE_SQL = `((d.kind = 'approval' AND COALESCE(d.subkind, '') NOT IN (${DECISION_LIST})) OR CASE COALESCE(d.subkind, '')
    ${Object.entries(DECISION_SUBJECTS)
      .map(([k, v]) => `WHEN ${quoted(k)} THEN ${v ?? 'TRUE'}`)
      .join('\n    ')}
    ELSE (cardinality(${HELD_CARDS_SQL}) = 0
          OR EXISTS (SELECT 1 FROM cards hc WHERE hc.id = ANY(${HELD_CARDS_SQL}) AND NOT ${cardSettledSql('hc')}))
  END)`;

/** THE classification: Waiting on you (alias `d`). Every other open item is For your information. */
export const DESK_WAITING_SQL = `(d.status = 'open' AND d.released_at IS NULL AND ${DESK_HOLDS_SQL} AND ${DESK_SUBJECT_LIVE_SQL})`;

/**
 * A held card (alias `c`) still held by a Waiting on you item (alias `d`): the per-card split of DESK_SUBJECT_LIVE_SQL.
 * A decision holds its own decision, so it marks its card for as long as it waits (DECISION_SUBJECTS already says
 * whether it does); any other item holds only the cards that have not moved on.
 */
export const heldCardStillHeldSql = (c: string) => `(${DESK_DECISION_SQL} OR NOT ${cardSettledSql(c)})`;

/** The org owner's time zone for the item's organization (alias `d`), null when unset. */
export const ORG_TIMEZONE_SQL = `(SELECT u.timezone FROM users u WHERE u.id = COALESCE((SELECT o.owner_user_id FROM organizations o WHERE o.id = d.org_id), d.org_id))`;

export function isDecisionItem(kind: string, subkind: string | null): boolean {
  return kind === 'approval' || (subkind !== null && Object.hasOwn(DECISION_SUBJECTS, subkind));
}

const LABEL: Record<DeskHoldAction, string> = {
  approve_design: 'approve design',
  merge: 'merge',
  answer_question: 'answer question',
  approve_deploy: 'approve deploy',
  approve_release: 'approve release',
  other: 'decide',
};

function actionOf(r: Row): { action: DeskHoldAction; label: string } {
  const sub = (r.subkind ?? '') as string;
  const data = (r.data ?? {}) as Record<string, unknown>;
  if (sub === 'approval_step') {
    const design = data.design;
    return design && typeof design === 'object'
      ? { action: 'approve_design', label: LABEL.approve_design }
      : { action: 'other', label: 'approve' };
  }
  if (sub === 'large_merge' || sub === 'requirement_gap') return { action: 'merge', label: LABEL.merge };
  if (sub === 'manual_qa') return { action: 'other', label: 'test' };
  if (sub === PLATFORM_DESK_SUBKIND.deployApproval || sub === PLATFORM_DESK_SUBKIND.downtimeApproval)
    return { action: 'approve_deploy', label: LABEL.approve_deploy };
  if (sub === RELEASE_SIGNATURE_SUBKIND || sub === 'ship_release')
    return { action: 'approve_release', label: LABEL.approve_release };
  if (sub === 'workstation_hold' || sub === 'devops' || sub === 'workstation_local_step')
    return { action: 'other', label: 'approve on your computer' };
  if (sub === 'ci_blocked') return { action: 'other', label: 'fix CI' };
  if (r.kind === 'question') return { action: 'answer_question', label: LABEL.answer_question };
  if (r.kind === 'approval') return { action: 'other', label: 'approve' };
  return { action: 'other', label: LABEL.other };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** What a waiting item holds: the action the owner must take and its subject (a card, a release, a deploy, a request). */
export function holdOf(r: Row): DeskHold {
  const { action, label } = actionOf(r);
  const data = (r.data ?? {}) as Record<string, unknown>;
  const firstCard =
    r.card_id ?? (Array.isArray(r.affected_card_ids) ? (r.affected_card_ids[0] ?? null) : null);
  if (firstCard) {
    const ref = r.card_id ? (r.card_ref ?? str(data.cardRef)) : str(data.cardRef);
    return { action, label, subject: { kind: 'card', id: firstCard, ref: ref ?? null } };
  }
  if (str(data.releaseId))
    return { action, label, subject: { kind: 'release', id: str(data.releaseId), ref: str(data.version) } };
  const deploy = str(data.deployId);
  if (deploy) return { action, label, subject: { kind: 'deploy', id: deploy, ref: str(data.version) } };
  const request = str(data.requestId) ?? str(data.holdRowId) ?? str(data.waitId);
  if (request) return { action, label, subject: { kind: 'request', id: request, ref: null } };
  return { action, label, subject: { kind: 'other', id: null, ref: null } };
}

/** What a stored release says (the `released` column). */
export interface DeskRelease {
  at: string;
  reason: 'merged' | 'done' | 'cancelled';
  cardId: string | null;
  cardRef: string | null;
  eventSeq: string | null;
  source: 'event' | 'backfill';
}

function safeZone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

const dayKey = (d: Date, tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);

/**
 * "GWP-45 merged at 01:57, no longer needs you", the time in the org's time zone; "... merged on 5 Dec at 01:57, ..." when
 * it was not today there. Formatted when read, so it always follows the org's current time zone.
 */
export function releaseNote(
  rel: DeskRelease,
  timezone: string | null | undefined,
  now: Date = new Date(),
): string {
  const tz = safeZone(timezone);
  const at = new Date(rel.at);
  const hhmm = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
  const day =
    dayKey(at, tz) === dayKey(now, tz)
      ? ''
      : `on ${new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short' }).format(at)} `;
  const subject = rel.cardRef ?? 'The card';
  return `${subject} ${rel.reason} ${day}at ${hhmm}, no longer needs you`;
}
