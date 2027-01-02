import { exec, one, type Queryable, rows } from '../db/sql.ts';
import type { StoredEvent } from '../eventstore/types.ts';
import {
  cardSettledSql,
  DESK_DECISION_SQL,
  DESK_HOLDS_SQL,
  DESK_SUBJECT_LIVE_SQL,
  type DeskRelease,
  HELD_CARDS_SQL,
  isDecisionItem,
} from '../queries/desk-attention.ts';

export interface ReleaseOptions {
  /** When it happened: the event's time. Omitted (the backfill): the time the last held card settled. */
  at?: Date | undefined;
  eventSeq: string | null;
  source: 'event' | 'backfill';
  /** Only the items that hold this card. */
  cardId?: string | undefined;
  /** Only this item. */
  deskItemId?: string | undefined;
  /** Leave decision items alone (an item just raised: its decision may be recorded by the next event of the batch). */
  releaseOnly?: boolean | undefined;
  /**
   * Leave this item alone: the event decides it in place (QaPassed, QaSkipped, a refused merge approval), and the same
   * batch resolves it with the person's answer.
   */
  decidedItemId?: string | undefined;
}

/**
 * An approval step whose card already recorded the decision of this very item (ApprovalDecided): the approve or send
 * back resolves the item in the same batch, after StageCompleted moved the card on, so the system must not close it
 * first (alias `d`).
 */
const APPROVAL_DECIDED_IN_PLACE_SQL = `(COALESCE(d.subkind, '') = 'approval_step' AND EXISTS (
    SELECT 1 FROM cards ac WHERE ac.id = d.card_id AND ac.approval->>'deskItemId' = d.id::text
       AND ac.approval->>'state' IN ('approved','sent_back')))`;

export interface ReleaseResult {
  released: Array<{ id: string; ref: string | null }>;
  closed: Array<{ id: string; ref: string | null }>;
}

const REASON_SQL = `CASE WHEN hc.status = 'cancelled' THEN 'cancelled'
                         WHEN hc.finalize_result->>'mergeCommit' IS NOT NULL THEN 'merged' ELSE 'done' END`;

/**
 * The open items whose held subject moved on, released or closed. Items that hold cards (questions,
 * environment problems, escalations, ...) stay open as For your information, with a release record and a trail entry.
 * Decision items (approvals and gates) whose decision is no longer needed are closed by the system, with the reason as
 * the answer and in the trail. Picks only open items that are not released yet, so a second run changes nothing.
 * Never writes `blocking`.
 */
export async function releaseStaleHolds(tx: Queryable, o: ReleaseOptions): Promise<ReleaseResult> {
  const stale = await rows<{
    id: string;
    kind: string;
    subkind: string | null;
    card_ref: string | null;
    card_id: string | null;
    reason: DeskRelease['reason'] | null;
    settled_at: Date | null;
  }>(
    tx,
    `SELECT d.id, d.kind, d.subkind, last.ref AS card_ref, last.id AS card_id, last.reason, last.settled_at
       FROM desk_items d
       LEFT JOIN LATERAL (
         SELECT hc.id, hc.ref, ${REASON_SQL} AS reason, COALESCE(hc.finalized_at, hc.updated_at) AS settled_at
           FROM cards hc
          WHERE hc.id = ANY(${HELD_CARDS_SQL}) AND ${cardSettledSql('hc')}
          ORDER BY (hc.id = $1::uuid) DESC, COALESCE(hc.finalized_at, hc.updated_at) DESC
          LIMIT 1) last ON TRUE
      WHERE d.status = 'open' AND d.released_at IS NULL AND ${DESK_HOLDS_SQL} AND NOT ${DESK_SUBJECT_LIVE_SQL}
        AND ($1::uuid IS NULL OR d.card_id = $1::uuid OR $1::uuid = ANY(d.affected_card_ids))
        AND ($2::uuid IS NULL OR d.id = $2::uuid)
        AND (NOT $3::boolean OR NOT ${DESK_DECISION_SQL})
        AND ($4::uuid IS NULL OR d.id <> $4::uuid)
        AND ($5::text <> 'event' OR NOT ${APPROVAL_DECIDED_IN_PLACE_SQL})
      ORDER BY d.created_at, d.id`,
    [o.cardId ?? null, o.deskItemId ?? null, o.releaseOnly === true, o.decidedItemId ?? null, o.source],
  );
  const result: ReleaseResult = { released: [], closed: [] };
  for (const d of stale) {
    const at = o.at ?? d.settled_at ?? new Date();
    const atIso = new Date(at).toISOString();
    const reason = d.reason ?? 'done';
    const what = d.card_ref ? `${d.card_ref} ${reason}` : 'The decision was taken elsewhere';
    if (isDecisionItem(d.kind, d.subkind)) {
      const note = `Closed by the system: ${what}; this is no longer needed.`;
      const done = await rows(
        tx,
        `UPDATE desk_items SET status='answered', answer_option='acknowledged', answer=$2, answered_at=$3, updated_at=$3, wait_reason=NULL, wait_since=NULL,
                attention_trail = attention_trail || $4::jsonb
          WHERE id=$1 AND status='open' AND released_at IS NULL
          RETURNING id`,
        [
          d.id,
          note,
          at,
          JSON.stringify([
            { at: atIso, kind: 'closed', note, cardId: d.card_id, eventSeq: o.eventSeq, source: o.source },
          ]),
        ],
      );
      if (done.length === 0) continue; // answered or released meanwhile
      await exec(tx, 'DELETE FROM card_blockers WHERE desk_item_id=$1', [d.id]);
      result.closed.push({ id: d.id, ref: d.card_ref });
    } else {
      const released: DeskRelease = {
        at: atIso,
        reason,
        cardId: d.card_id,
        cardRef: d.card_ref,
        eventSeq: o.eventSeq,
        source: o.source,
      };
      const note = `${d.card_ref ?? 'The card'} ${reason}, no longer needs you`;
      const done = await rows(
        tx,
        `UPDATE desk_items SET released_at=$2, released=$3::jsonb, updated_at=$2,
                attention_trail = attention_trail || $4::jsonb
          WHERE id=$1 AND status='open' AND released_at IS NULL
          RETURNING id`,
        [
          d.id,
          at,
          JSON.stringify(released),
          JSON.stringify([
            { at: atIso, kind: 'released', note, cardId: d.card_id, eventSeq: o.eventSeq, source: o.source },
          ]),
        ],
      );
      if (done.length === 0) continue; // answered or released meanwhile
      result.released.push({ id: d.id, ref: d.card_ref });
    }
  }
  return result;
}

/** Desk events after which a newly raised or merged item may already hold only settled cards. */
export const DESK_RELEASE_EVENTS = new Set(['QuestionRaised', 'DeskItemCreated', 'QuestionMerged']);

/**
 * Releases the open items that held a subject which moved on. Runs last for its event (RELEASES_DESK_HOLDS in
 * projections/index.ts), after the card and testing projectors: a pure function of projection state and `e.createdAt`,
 * so a replay gives the same result.
 */
export async function releaseDeskHolds(tx: Queryable, e: StoredEvent): Promise<void> {
  const p = (e.event.payload ?? {}) as { cardId?: unknown; deskItemId?: unknown; intoDeskItemId?: unknown };
  const base = { at: e.createdAt, eventSeq: e.seq.toString(), source: 'event' as const };
  if (DESK_RELEASE_EVENTS.has(e.event.type)) {
    const item = e.event.type === 'QuestionMerged' ? p.intoDeskItemId : p.deskItemId;
    if (typeof item !== 'string') return;
    await releaseStaleHolds(tx, { ...base, deskItemId: item, releaseOnly: true });
    return;
  }
  if (typeof p.cardId !== 'string') return;
  // A card event that names a Desk item is that item's own path (its resolution follows in the same batch).
  const decidedItemId = typeof p.deskItemId === 'string' ? p.deskItemId : undefined;
  await releaseStaleHolds(tx, { ...base, cardId: p.cardId, decidedItemId });
}

/**
 * The survivor of a merged question waits on you again: it was released, and the duplicate parks a card that is still
 * live. Clears the release and records it in the trail. Returns true when it re-armed the item.
 */
export async function rearmMergedQuestion(
  tx: Queryable,
  e: StoredEvent,
  intoId: string,
  dupBlocking: boolean,
  dupCards: string[],
): Promise<boolean> {
  if (!dupBlocking || dupCards.length === 0) return false;
  const live = await one(
    tx,
    `SELECT hc.ref FROM cards hc WHERE hc.id = ANY($2::uuid[]) AND NOT ${cardSettledSql('hc')}
        AND EXISTS (SELECT 1 FROM desk_items d WHERE d.id = $1 AND d.status = 'open' AND d.released_at IS NOT NULL)
      ORDER BY hc.ref LIMIT 1`,
    [intoId, dupCards],
  );
  if (!live) return false;
  const note = `${live.ref} still needs you: a new question was merged into this one`;
  await exec(
    tx,
    `UPDATE desk_items SET released_at=NULL, released=NULL, updated_at=$2,
            attention_trail = attention_trail || $3::jsonb WHERE id=$1`,
    [
      intoId,
      e.createdAt,
      JSON.stringify([
        { at: new Date(e.createdAt).toISOString(), kind: 'waiting_again', note, eventSeq: e.seq.toString() },
      ]),
    ],
  );
  return true;
}
