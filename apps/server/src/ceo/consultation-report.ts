import { type ConsultationReportEntry, clipLine, redactSecretShapes } from '@aom/shared';
import { outcomeTextOf, touchedProjects } from '../consultations/read.ts';
import { iso, type Queryable, rows } from '../db/sql.ts';

/**
 * "Team consultations" in the owner's daily report: the outcome of every top-level consultation that ended since the
 * last report (the marker is `ConsultationsReported`), oldest first. Only the decision or answer, never the turns; the
 * conversation itself is one link away for those who may read it.
 */
export async function unreportedConsultations(
  db: Queryable,
  orgId: string,
  limit = 20,
): Promise<{ entries: ConsultationReportEntry[]; more: number }> {
  const found = await rows(
    db,
    `SELECT c.id, c.kind, c.outcome, c.end_detail, c.ended_at,
            (SELECT name FROM agents WHERE id = c.asker_agent_id) AS asker_name,
            (SELECT coalesce(array_agg(a.name ORDER BY ca.position), '{}') FROM consultation_answerers ca
               JOIN agents a ON a.id = ca.agent_id WHERE ca.consultation_id = c.id) AS answerer_names,
            (SELECT coalesce(array_agg(p.key ORDER BY p.key), '{}') FROM projects p
              WHERE p.id IN ${touchedProjects('c')}) AS project_keys,
            (SELECT coalesce(array_agg(k.ref ORDER BY k.ref), '{}') FROM cards k
              WHERE k.id IN (c.card_id, c.asker_card_id)) AS card_refs,
            (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = c.id AND t.kind = 'question'
              ORDER BY t.event_seq LIMIT 1) AS question,
            (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = c.id AND t.role = 'answerer'
                AND t.kind IN ('answer','decision','no_answer') ORDER BY t.event_seq DESC LIMIT 1) AS answer,
            (SELECT le.id FROM ledger_entries le WHERE le.source_consultation_id = c.id
              ORDER BY le.created_at LIMIT 1) AS ledger_entry_id
       FROM consultations c
      WHERE c.org_id = $1 AND c.parent_id IS NULL AND c.status = 'ended' AND c.reported_in IS NULL
      ORDER BY c.ended_at, c.id LIMIT $2`,
    [orgId, limit + 1],
  );
  return {
    entries: found.slice(0, limit).map((r) => {
      const question = ((r.question ?? []) as Array<{ text: string }>).map((p) => p.text).join(' ');
      const cards = (r.card_refs ?? []) as string[];
      return {
        consultationId: r.id,
        kind: r.kind,
        endedAt: iso(r.ended_at) as string,
        asker: (r.asker_name as string | null) ?? 'an agent',
        answerers: (r.answerer_names ?? []) as string[],
        subjects: cards.length ? cards : ((r.project_keys ?? []) as string[]),
        question: clipLine(redactSecretShapes(question), 140),
        outcome: { kind: r.outcome, summary: clipLine(outcomeTextOf(r).text, 300) },
        ledgerEntryId: (r.ledger_entry_id as string | null) ?? null,
      };
    }),
    more: Math.max(0, found.length - limit),
  };
}

const OUTCOME_LABEL = { answer: 'Answer', decision: 'Decision', no_answer: 'No answer' } as const;

/** The report section; no lines at all when no consultation ended since the last report. */
export function consultationReportLines(entries: readonly ConsultationReportEntry[], more: number): string[] {
  if (entries.length === 0) return [];
  return [
    '',
    '## Team consultations',
    ...entries.map((e) => {
      const about = e.subjects.length ? ` about ${e.subjects.join(', ')}` : '';
      const who = e.answerers.length ? e.answerers.join(', ') : 'colleagues';
      const summary = e.outcome.summary ? `: ${e.outcome.summary}` : '';
      return `- ${e.asker} asked ${who}${about}: "${e.question}" → ${OUTCOME_LABEL[e.outcome.kind]}${summary} (read: /consultations/${e.consultationId})`;
    }),
    ...(more > 0 ? [`- and ${more} more in Organization settings → Audit log → Consultations`] : []),
  ];
}
