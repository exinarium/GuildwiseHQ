import type { DecidedEntry, DecidedSection, HandledEntry } from '@aom/shared';
import { type Queryable, type Row, rows } from '../db/sql.ts';
import { compensationsFor } from './compensation.ts';

/** The decisions taken for the owner that no daily report has listed yet (GW2-07 4.2). */

const ref = (cards: Map<string, string>, id: unknown): string | null =>
  typeof id === 'string' ? (cards.get(id) ?? null) : null;

async function cardRefs(db: Queryable, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  for (const r of await rows<{ id: string; ref: string }>(
    db,
    'SELECT id, ref FROM cards WHERE id = ANY($1::uuid[])',
    [ids],
  ))
    out.set(r.id, r.ref);
  return out;
}

function shape(r: Row, cards: Map<string, string>) {
  const s = (r.subject ?? {}) as { kind?: string; id?: string; label?: string };
  const c = r.change as {
    kind: 'card_diff' | 'commit' | 'pull_request' | 'design_report';
    cardId?: string;
    sha?: string;
    url?: string;
  } | null;
  const cardRef =
    ref(cards, r.card_id) ?? ref(cards, c?.cardId) ?? (s.kind === 'card' ? ref(cards, s.id) : null);
  return {
    subject: s.kind ? { kind: s.kind, id: s.id ?? '', label: s.label ?? '', cardRef } : null,
    change: c
      ? { kind: c.kind, cardId: c.cardId ?? null, cardRef, sha: c.sha ?? null, url: c.url ?? null }
      : null,
  };
}

/** Unreported decisions, oldest first: up to 60 decided and 10 handled (and the count of the rest). */
export async function decidedForYou(db: Queryable, orgId: string): Promise<DecidedSection> {
  const decidedRows = await rows(
    db,
    `SELECT d.*, a.status AS action_status, (a.inverse IS NOT NULL) AS action_undoable, i.options AS item_options
       FROM involvement_decisions d
       LEFT JOIN ceo_actions a ON a.id = d.action_id
       LEFT JOIN desk_items i ON i.id = d.desk_item_id
      WHERE d.org_id=$1 AND d.reported_in IS NULL AND d.section='decided'
        AND a.accepted_from IS NULL ORDER BY d.created_at LIMIT 60`,
    [orgId],
  );
  const handledRows = await rows(
    db,
    `SELECT * FROM involvement_decisions WHERE org_id=$1 AND reported_in IS NULL AND section='handled'
      ORDER BY created_at LIMIT 10`,
    [orgId],
  );
  const rest = await rows<{ n: number; matter: string | null }>(
    db,
    `SELECT count(*)::int AS n, mode() WITHIN GROUP (ORDER BY matter) AS matter
       FROM involvement_decisions WHERE org_id=$1 AND reported_in IS NULL AND section='handled'
        AND id NOT IN (SELECT id FROM involvement_decisions WHERE org_id=$1 AND reported_in IS NULL AND section='handled'
                        ORDER BY created_at LIMIT 10)`,
    [orgId],
  );
  const ids = [...decidedRows, ...handledRows]
    .flatMap((r) => [r.card_id, (r.change as any)?.cardId])
    .filter(Boolean) as string[];
  const cards = await cardRefs(db, [...new Set(ids)]);
  const comp = await compensationsFor(db, orgId, {
    actionIds: decidedRows.map((r) => r.action_id as string),
    decisionIds: decidedRows.map((r) => r.id as string),
  });
  const decided: DecidedEntry[] = decidedRows.map((r) => {
    const { subject, change } = shape(r, cards);
    const options = Array.isArray(r.item_options)
      ? (r.item_options as Array<{ id: string; label?: string }>)
      : [];
    const answered = String(r.matter).includes('answer_question') && subject?.kind === 'desk';
    return {
      decisionId: r.id,
      at: new Date(r.created_at).toISOString(),
      what: r.what,
      why: r.why,
      basis: r.basis,
      level: r.level,
      reversible: !!r.reversible,
      actionId: r.action_id ?? null,
      undoable: !!r.reversible && !!r.action_undoable && r.action_status !== 'undone',
      undone: r.action_status === 'undone',
      corrected: !!r.correction_id,
      compensation:
        comp.byDecision.get(r.id) ?? (r.action_id ? comp.byAction.get(r.action_id) : undefined) ?? null,
      subject,
      change,
      instead: answered
        ? options.map((o) => ({
            label: o.label ?? o.id,
            action: 'answer',
            params: { item: r.desk_item_id, option: o.id },
          }))
        : [],
    };
  });
  const handled: HandledEntry[] = handledRows.map((r) => {
    const { subject, change } = shape(r, cards);
    return { decisionId: r.id, at: new Date(r.created_at).toISOString(), what: r.what, subject, change };
  });
  const total = rest[0]?.n ?? 0;
  return {
    decided,
    handled: {
      entries: handled,
      more: total,
      moreWhat: String(rest[0]?.matter ?? '')
        .replace(/^section3:/, '')
        .replaceAll('_', ' '),
    },
  };
}
