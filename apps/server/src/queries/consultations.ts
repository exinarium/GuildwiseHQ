import type { ConsultationPart, ShiftBrief } from '@aom/shared';
import { type Queryable, rows } from '../db/sql.ts';

const partsOf = (v: unknown): ConsultationPart[] =>
  (Array.isArray(v) ? v : []).filter(
    (p): p is ConsultationPart =>
      !!p &&
      typeof p === 'object' &&
      (p.kind === 'text' || p.kind === 'untrusted') &&
      typeof p.text === 'string',
  );

/**
 * The consultations about a card for its next shift's brief: the open ones first, then the latest ended ones. Each
 * question and answer keeps its parts (org text or untrusted). Pending advice never blocks the card.
 */
export async function cardConsultations(
  db: Queryable,
  cardId: string,
  limit = 10,
): Promise<NonNullable<ShiftBrief['consultations']>> {
  const list = await rows(
    db,
    `SELECT c.id, c.status, c.outcome, c.end_reason, c.order_applied,
            (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = c.id AND t.kind = 'question'
              ORDER BY t.event_seq LIMIT 1) AS question,
            (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = c.id AND t.role = 'answerer'
              ORDER BY t.event_seq DESC LIMIT 1) AS answer,
            (SELECT a.name FROM consultation_turns t JOIN agents a ON a.id = t.author_agent_id
              WHERE t.consultation_id = c.id AND t.role = 'answerer' ORDER BY t.event_seq DESC LIMIT 1) AS answered_by
       FROM consultations c
      WHERE (c.card_id = $1 OR c.asker_card_id = $1)
      ORDER BY (c.status = 'ended'), c.opened_at DESC, c.id
      LIMIT $2`,
    [cardId, limit],
  );
  return list.map((c) => {
    const answer = partsOf(c.answer);
    const oa = c.order_applied as { applied?: unknown; reason?: unknown } | null;
    return {
      id: String(c.id),
      status: String(c.status),
      question: partsOf(c.question),
      ...(c.outcome ? { outcome: String(c.outcome) } : {}),
      ...(c.end_reason ? { reason: String(c.end_reason) } : {}),
      ...(answer.length ? { answer } : {}),
      ...(c.answered_by ? { answeredBy: String(c.answered_by) } : {}),
      ...(oa && typeof oa.applied === 'boolean'
        ? { order: { applied: oa.applied, ...(typeof oa.reason === 'string' ? { reason: oa.reason } : {}) } }
        : {}),
    };
  });
}
