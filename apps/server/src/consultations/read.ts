import {
  type ConsultationDetailDto,
  type ConsultationPart,
  type ConsultationSearchQuery,
  type ConsultationSummaryDto,
  clipLine,
  type GroupApprovalState,
  mapPartText,
  redactSecretShapes,
} from '@aom/shared';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import { keysetPage, keysetTime } from '../public-api/keyset.ts';

/**
 * The read side of consultations (the organization audit log): search, detail, the visibility rule and the redaction
 * every read goes through. The only place outside the writer that knows the consultation tables.
 */

/** Who reads: a signed-in person, or an agent (its shift). */
export type ConsultationReader = { kind: 'user'; userId: string } | { kind: 'agent'; agentId: string };

/** The projects a consultation touches: its project and the projects of the card it is about and of the asking card. */
export const touchedProjects = (c: string) =>
  `(SELECT ${c}.project_id AS project_id WHERE ${c}.project_id IS NOT NULL
    UNION SELECT k.project_id FROM cards k WHERE k.id IN (${c}.card_id, ${c}.asker_card_id))`;

/**
 * A person may read: an active Owner or Admin of its organization, or an active member of every project it touches
 * (a project-less one: Owners and Admins only). `$p` is the user id parameter.
 */
export const userMayReadSql = (c: string, p: string) => `(
  EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = ${c}.org_id AND om.user_id = ${p}::uuid
           AND om.status = 'active' AND om.role IN ('owner','admin'))
  OR (EXISTS (SELECT 1 FROM ${touchedProjects(c)} tp0)
      AND NOT EXISTS (SELECT 1 FROM ${touchedProjects(c)} tp
                       WHERE tp.project_id NOT IN (SELECT pm.project_id FROM project_members pm
                                                    WHERE pm.user_id = ${p}::uuid AND pm.status = 'active'))))`;

/**
 * An agent may read: one it took part in (asker or answerer), or one of its organization whose every touched project
 * its allow-list lets it work on (NULL: every project). `$p` is the agent id parameter.
 */
export const agentMayReadSql = (c: string, p: string) => `(
  ${c}.asker_agent_id = ${p}::uuid
  OR EXISTS (SELECT 1 FROM consultation_answerers ca WHERE ca.consultation_id = ${c}.id AND ca.agent_id = ${p}::uuid)
  OR EXISTS (SELECT 1 FROM agents ag WHERE ag.id = ${p}::uuid AND ag.org_id = ${c}.org_id
              AND EXISTS (SELECT 1 FROM ${touchedProjects(c)} tp0)
              AND NOT EXISTS (SELECT 1 FROM ${touchedProjects(c)} tp
                               WHERE ag.allowed_project_ids IS NOT NULL
                                 AND NOT (tp.project_id = ANY(ag.allowed_project_ids)))))`;

const mayReadSql = (r: ConsultationReader, c: string, p: string) =>
  r.kind === 'user' ? userMayReadSql(c, p) : agentMayReadSql(c, p);
const readerId = (r: ConsultationReader) => (r.kind === 'user' ? r.userId : r.agentId);

const partsOf = (v: unknown): ConsultationPart[] =>
  (Array.isArray(v) ? v : []).filter(
    (p): p is ConsultationPart =>
      !!p &&
      typeof p === 'object' &&
      (p.kind === 'text' || p.kind === 'untrusted') &&
      typeof p.text === 'string',
  );

/** Secret shapes are masked on every read (defence in depth: the write side already redacted them). */
export const redactParts = (parts: readonly ConsultationPart[]): ConsultationPart[] =>
  mapPartText(parts, redactSecretShapes);
const redact = (t: string | null | undefined): string | null => (t == null ? null : redactSecretShapes(t));
const textOf = (parts: readonly ConsultationPart[]) =>
  parts
    .map((p) => p.text)
    .join('\n')
    .trim();

/** The columns of a summary: question and outcome are derived from the turns (there is no text column). */
const SUMMARY_COLS = (
  c: string,
) => `${c}.id, ${c}.kind, ${c}.status, ${c}.outcome, ${c}.end_reason, ${c}.end_detail,
  ${c}.opened_at, ${c}.ended_at, ${c}.asker_kind, ${c}.asker_agent_id, ${c}.branch, ${c}.subject_file,
  ${c}.max_rounds, ${c}.rounds_used, ${c}.deadline_at, ${c}.depth, ${c}.parent_id, ${c}.order_applied, ${c}.org_id,
  (SELECT name FROM agents WHERE id = ${c}.asker_agent_id) AS asker_name,
  (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = ${c}.id AND t.kind = 'question'
    ORDER BY t.event_seq LIMIT 1) AS question,
  (SELECT t.parts FROM consultation_turns t WHERE t.consultation_id = ${c}.id AND t.role = 'answerer'
      AND t.kind IN ('answer','decision','no_answer') ORDER BY t.event_seq DESC LIMIT 1) AS answer,
  (SELECT coalesce(json_agg(json_build_object('id', a.id, 'name', a.name, 'role', a.role_key, 'routing', ca.routing)
                            ORDER BY ca.position), '[]'::json)
     FROM consultation_answerers ca JOIN agents a ON a.id = ca.agent_id WHERE ca.consultation_id = ${c}.id) AS answerers,
  (SELECT coalesce(json_agg(json_build_object('id', p.id, 'key', p.key) ORDER BY p.key), '[]'::json)
     FROM projects p WHERE p.id IN ${touchedProjects(c)}) AS projects,
  (SELECT coalesce(json_agg(json_build_object('id', k.id, 'ref', k.ref) ORDER BY k.ref), '[]'::json)
     FROM cards k WHERE k.id IN (${c}.card_id, ${c}.asker_card_id)) AS cards,
  (SELECT coalesce(array_agg(le.id ORDER BY le.created_at), '{}') FROM ledger_entries le
    WHERE le.source_consultation_id = ${c}.id) AS shared_entry_ids,
  EXISTS (SELECT 1 FROM consultation_turns t WHERE t.consultation_id = ${c}.id
           AND t.parts @> '[{"kind":"untrusted"}]'::jsonb) AS untrusted`;

/** The outcome text: the last answer of an advice or question consultation, else the consensus or close text. */
export function outcomeTextOf(r: Row): { parts: ConsultationPart[]; text: string } {
  const answer = partsOf(r.answer);
  if (r.kind !== 'group' && r.kind !== 'order' && answer.length)
    return { parts: redactParts(answer), text: redactSecretShapes(textOf(answer)) };
  const detail = redact(r.end_detail as string | null) ?? '';
  return { parts: detail ? [{ kind: 'text', text: detail }] : [], text: detail };
}

export function toSummary(r: Row): ConsultationSummaryDto {
  const answerers = (r.answerers ?? []) as Array<{ id: string; name: string; role: string | null }>;
  const outcome = r.outcome
    ? {
        kind: r.outcome,
        reason: (r.end_reason as string | null) ?? null,
        summary: clipLine(outcomeTextOf(r).text, 300),
      }
    : null;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    openedAt: iso(r.opened_at) as string,
    endedAt: iso(r.ended_at) ?? null,
    asker: {
      kind: r.asker_kind,
      id: r.asker_agent_id,
      name: (r.asker_name as string | null) ?? (r.asker_kind === 'ceo' ? 'Ada' : 'an agent'),
    },
    answerers: answerers.map((a) => ({ id: a.id, name: a.name, role: a.role ?? null })),
    subjects: {
      projects: r.projects ?? [],
      cards: r.cards ?? [],
      branch: (r.branch as string | null) ?? null,
      file: (r.subject_file as string | null) ?? null,
    },
    question: clipLine(redactSecretShapes(textOf(partsOf(r.question))), 300),
    outcome,
    sharedEntryIds: (r.shared_entry_ids ?? []) as string[],
    untrusted: !!r.untrusted,
  };
}

/** A word of 3+ letters makes a full-text query; anything shorter is matched as a substring. */
const hasWord = (q: string) => /[\p{L}\p{N}]{3,}/u.test(q);
const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

/**
 * Searches the organization's consultations the reader may read, newest first, paged by `(opened_at, id)`. The
 * visibility rule is in the same WHERE as the filters and the page, never applied after paging.
 */
export async function searchConsultations(
  db: Queryable,
  orgId: string,
  reader: ConsultationReader,
  q: ConsultationSearchQuery,
): Promise<{ rows: ConsultationSummaryDto[]; next: string | null }> {
  const filters = {
    orgId,
    projectId: q.projectId,
    cardRef: q.cardRef?.toUpperCase(),
    agentId: q.agentId,
    q: q.q,
    outcome: q.outcome,
    kind: q.kind,
    from: q.from,
    to: q.to,
  };
  // The WHERE is built inside the fetch, after the cursor is checked: a bad cursor is reported before a bad date.
  const page = await keysetPage(
    { cursor: q.cursor, limit: q.limit },
    { filters, shape: ['time', 'uuid'], positionOf: (r: Row) => [r.pos as string, r.id as string] },
    async (after, take) => {
      const params: unknown[] = [orgId, readerId(reader)];
      const p = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const where = ['c.org_id = $1::uuid', mayReadSql(reader, 'c', '$2')];
      if (q.projectId) where.push(`${p(q.projectId)}::uuid IN ${touchedProjects('c')}`);
      if (q.cardRef) {
        const ref = p(q.cardRef.trim());
        where.push(`EXISTS (SELECT 1 FROM cards k JOIN projects kp ON kp.id = k.project_id
                             WHERE kp.org_id = c.org_id AND upper(k.ref) = upper(${ref})
                               AND k.id IN (c.card_id, c.asker_card_id))`);
      }
      if (q.agentId) {
        const a = p(q.agentId);
        where.push(`(c.asker_agent_id = ${a}::uuid OR EXISTS (SELECT 1 FROM consultation_answerers ca2
                      WHERE ca2.consultation_id = c.id AND ca2.agent_id = ${a}::uuid))`);
      }
      if (q.q) {
        if (hasWord(q.q)) {
          const tq = p(q.q);
          where.push(`(c.search @@ websearch_to_tsquery('english', ${tq})
            OR EXISTS (SELECT 1 FROM consultation_turns t WHERE t.consultation_id = c.id
                        AND t.search @@ websearch_to_tsquery('english', ${tq})))`);
        } else {
          const like = p(likeOf(q.q));
          where.push(`(c.end_detail ILIKE ${like} OR EXISTS (SELECT 1 FROM consultation_turns t
                        WHERE t.consultation_id = c.id AND t.parts::text ILIKE ${like}))`);
        }
      }
      if (q.outcome === 'open') where.push(`c.status <> 'ended'`);
      else if (q.outcome) where.push(`c.outcome = ${p(q.outcome)}`);
      if (q.kind) where.push(`c.kind = ${p(q.kind)}`);
      const date = (v: string) => {
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) throw new HttpError(400, 'invalid_date', `not a date: ${v}`);
        return d.toISOString();
      };
      if (q.from) where.push(`c.opened_at >= ${p(date(q.from))}::timestamptz`);
      if (q.to) {
        // A plain date includes the whole day.
        const end = /^\d{4}-\d{2}-\d{2}$/.test(q.to)
          ? new Date(new Date(`${q.to}T00:00:00Z`).getTime() + 86_400_000).toISOString()
          : date(q.to);
        where.push(`c.opened_at < ${p(end)}::timestamptz`);
      }
      if (after) where.push(`(c.opened_at, c.id) < (${p(after[0])}::timestamptz, ${p(after[1])}::uuid)`);
      return rows(
        db,
        `SELECT ${SUMMARY_COLS('c')}, ${keysetTime('c.opened_at')} AS pos
           FROM consultations c
          WHERE ${where.join(' AND ')}
          ORDER BY c.opened_at DESC, c.id DESC
          LIMIT ${p(take)}`,
        params,
      );
    },
  );
  return { rows: page.data.map(toSummary), next: page.nextCursor };
}

/** The approval of a group an agent asked for, with Ada's texts redacted like every other text; null otherwise. */
function approvalOf(v: unknown): GroupApprovalState | null {
  if (!v || typeof v !== 'object') return null;
  const a = v as GroupApprovalState;
  return {
    ...a,
    ...(a.reason != null ? { reason: redactSecretShapes(a.reason) } : {}),
    ...(a.fallback
      ? {
          fallback: {
            ...a.fallback,
            ...(a.fallback.refused != null ? { refused: redactSecretShapes(a.fallback.refused) } : {}),
          },
        }
      : {}),
  };
}

/** One consultation with its full text, or undefined when it does not exist or the reader may not read it. */
export async function getConsultation(
  db: Queryable,
  id: string,
  reader: ConsultationReader,
  opts: { canShare?: boolean } = {},
): Promise<ConsultationDetailDto | undefined> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return undefined;
  const r = await one(
    db,
    `SELECT ${SUMMARY_COLS('c')}, c.approval, c.fallback_of FROM consultations c WHERE c.id = $1::uuid AND ${mayReadSql(reader, 'c', '$2')}`,
    [id, readerId(reader)],
  );
  if (!r) return undefined;
  const turns = await rows(
    db,
    `SELECT t.round, t.created_at, t.role, t.kind, t.parts, t.author_agent_id, a.name AS author_name
       FROM consultation_turns t LEFT JOIN agents a ON a.id = t.author_agent_id
      WHERE t.consultation_id = $1 ORDER BY t.event_seq`,
    [id],
  );
  const ledger = await rows(
    db,
    `SELECT le.id, p.key FROM ledger_entries le LEFT JOIN projects p ON p.id = le.project_id
      WHERE le.source_consultation_id = $1 ORDER BY le.created_at, le.id`,
    [id],
  );
  const summary = toSummary(r);
  const answerers = (r.answerers ?? []) as Array<{ name: string; routing: { text?: unknown } | null }>;
  const order = r.order_applied as {
    firstCardId: string;
    thenCardId: string;
    applied: boolean;
    reason?: string;
  } | null;
  const refOf = (cardId: string) => summary.subjects.cards.find((k) => k.id === cardId)?.ref ?? cardId;
  const out = outcomeTextOf(r);
  return {
    ...summary,
    approval: approvalOf(r.approval),
    fallbackOf: (r.fallback_of as string | null) ?? null,
    questionParts: redactParts(partsOf(r.question)),
    limits: {
      maxRounds: Number(r.max_rounds),
      roundsUsed: Number(r.rounds_used),
      deadlineAt: iso(r.deadline_at) as string,
      depth: Number(r.depth),
      parentId: (r.parent_id as string | null) ?? null,
    },
    routing: answerers
      .filter((a) => a.routing && typeof a.routing.text === 'string')
      .map((a) => ({ agentName: a.name, text: redactSecretShapes(String(a.routing?.text)) })),
    order: order
      ? {
          first: refOf(order.firstCardId),
          after: refOf(order.thenCardId),
          applied: !!order.applied,
          reason: redact(order.reason ?? null),
        }
      : null,
    outcomeDetail: r.outcome
      ? {
          kind: r.outcome,
          reason: (r.end_reason as string | null) ?? null,
          detail: redact(r.end_detail as string | null),
          parts: out.parts,
        }
      : null,
    turns: turns.map((t) => ({
      round: Number(t.round),
      at: iso(t.created_at) as string,
      role: t.role,
      kind: t.kind,
      author: { id: t.author_agent_id, name: (t.author_name as string | null) ?? 'an agent' },
      parts: redactParts(partsOf(t.parts)),
    })),
    ledger: ledger.map((l) => ({ entryId: l.id, projectKey: (l.key as string | null) ?? null })),
    canShare: !!opts.canShare && r.status === 'ended' && r.outcome !== 'no_answer',
  };
}
