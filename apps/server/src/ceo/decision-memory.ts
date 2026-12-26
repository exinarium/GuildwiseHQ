import { type ActionClass, CLASS_LABEL, maskSecrets, renderCeoData, streamId } from '@aom/shared';
import { orgScope } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { withAppendTx } from '../db/tx.ts';
import { addMemoryIn } from './memory.ts';

/**
 * Ada's own operator decisions as memories (kind 'decision', GWP-421): what she decided, why, about which subject, when and at
 * which involvement level. They live in the one CEO memory store, but they are HER record, never the owner's word: every
 * place that reads memories as the owner's instructions or as evidence leaves kind 'decision' out, and the start context
 * renders them as data.
 */

/** Lines of decisions in a shift's start context. */
export const DECISION_BRIEF_MAX_LINES = 20;
/** Lines of decisions in the first context of a chat conversation. */
export const DECISION_CHAT_MAX_LINES = 10;
export const DECISION_LINE_MAX_CHARS = 300;
export const DECISION_SUMMARY_MAX_LINES = 10;
/** The block never exceeds this, whatever the store holds. */
export const DECISION_BLOCK_MAX_CHARS = 8_000;
/** Uncorrected decisions age out after this many days ... */
export const DECISION_ACTIVE_DAYS = 30;
/** ... and there are never more than this many active ones per organization. */
export const DECISION_ACTIVE_MAX = 500;

const DAY = 86_400_000;
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();
const classLabel = (c: string): string => (CLASS_LABEL as Record<string, string>)[c] ?? c;
const day = (d: Date | string): string => new Date(d).toISOString().slice(0, 10);
const stamp = (d: Date | string): string => new Date(d).toISOString().slice(0, 16).replace('T', ' ');

export interface DecisionMemoryInput {
  orgId: string;
  ceoAgentId: string;
  cls: string;
  actionId?: string | undefined;
  what: string;
  reason: string;
  subjectKind: string;
  subjectId: string;
  subjectLabel: string;
  situation?: string | undefined;
  refs?: string[] | undefined;
  level: 'hands_off' | 'check_ins' | 'hands_on';
  sourceRef?: string | undefined;
}

/** The "same situation" key an action gets when it sets none: its class and subject. */
export const defaultSituation = (cls: string, subjectKind: string, subjectId: string): string | undefined =>
  subjectId ? `${cls}|${subjectKind}:${subjectId}` : undefined;

/** Ids and card refs found in an action's result, at most 20. */
export function refsOf(result: unknown): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === 'string' && v && v.length <= 80) out.add(v);
  };
  if (!result || typeof result !== 'object') return [];
  const r = result as Record<string, unknown>;
  for (const k of ['cardId', 'cardRef', 'deskItemId', 'requestId', 'taskId']) add(r[k]);
  if (Array.isArray(r.cardIds)) for (const v of r.cardIds) add(v);
  if (Array.isArray(r.cards))
    for (const c of r.cards) {
      if (c && typeof c === 'object') {
        add((c as Record<string, unknown>).id);
        add((c as Record<string, unknown>).ref);
      }
    }
  return [...out].slice(0, 20);
}

/** The decision memory of an action (any status but forgotten). */
export async function decisionOfAction(
  db: Queryable,
  orgId: string,
  actionId: string,
): Promise<Row | undefined> {
  return one(
    db,
    `SELECT * FROM ceo_memories WHERE org_id=$1 AND kind='decision' AND action_id=$2 AND status <> 'forgotten' ORDER BY created_at LIMIT 1`,
    [orgId, actionId],
  );
}

/**
 * A decision memory by its id (any status but forgotten), with its text: the undo lesson and the correction quote it.
 * Without it every undo lesson read the same, so a second undo only re-observed the first lesson.
 */
export async function decisionById(db: Queryable, orgId: string, id: string): Promise<Row | undefined> {
  return one(
    db,
    `SELECT m.*, t.text FROM ceo_memories m LEFT JOIN ceo_memory_text t ON t.memory_id = m.id
      WHERE m.org_id=$1 AND m.kind='decision' AND m.id=$2 AND m.status <> 'forgotten'`,
    [orgId, id],
  );
}

/** The source of the decision memory of a backlog triage verdict (park or next batch) Ada acted on: run and item. */
export const triageDecisionRef = (runKey: string, itemId: string): string => `triage:${runKey}:${itemId}`;

/** The run and item of a triage decision's source; a run key may hold colons, so the item id is read from the end. */
export function parseTriageDecisionRef(ref: unknown): { runKey: string; itemId: string } | null {
  const m = typeof ref === 'string' ? /^triage:(.+):([0-9a-f-]{36})$/.exec(ref) : null;
  return m ? { runKey: m[1] as string, itemId: m[2] as string } : null;
}

/** Records one decision memory in the caller's transaction; returns the existing id when the action (or source) has one. */
export async function recordDecisionIn(ctx: Ctx, tx: Tx, d: DecisionMemoryInput): Promise<string> {
  const sourceRef = d.sourceRef ?? (d.actionId ? `action:${d.actionId}` : '');
  const existing = await one(
    tx,
    `SELECT id FROM ceo_memories WHERE org_id=$1 AND kind='decision' AND status <> 'forgotten'
        AND (($2::uuid IS NOT NULL AND action_id=$2) OR ($3 <> '' AND source_ref=$3)) LIMIT 1`,
    [d.orgId, d.actionId ?? null, sourceRef],
  );
  if (existing) return existing.id as string;
  const text = clip(
    maskSecrets(
      flat(
        `${classLabel(d.cls)}: ${d.what}. Subject: ${clip(flat(d.subjectLabel), 120)}. Why: ${clip(flat(d.reason), 300)}`,
      ),
    ),
    600,
  );
  return addMemoryIn(ctx, tx, {
    orgId: d.orgId,
    kind: 'decision',
    scope: `class:${d.cls}`,
    source: 'ceo_decision',
    sourceRef,
    confidence: 1,
    status: 'active',
    text,
    quote: maskSecrets(d.reason).slice(0, 1000),
    cls: d.cls,
    byAgentId: d.ceoAgentId,
    decision: {
      ...(d.actionId ? { actionId: d.actionId } : {}),
      subjectKind: d.subjectKind.slice(0, 40),
      subjectId: d.subjectId.slice(0, 100),
      ...(d.situation ? { situation: d.situation.slice(0, 200) } : {}),
      refs: (d.refs ?? []).filter((r) => r && r.length <= 80).slice(0, 20),
      level: d.level,
    },
  });
}

/** An active correction or lesson about a decision memory: what the owner said, when. */
async function correctionsAbout(
  db: Queryable,
  orgId: string,
  ids: string[],
): Promise<Map<string, Array<{ memoryId: string; rule: string; at: Date }>>> {
  const map = new Map<string, Array<{ memoryId: string; rule: string; at: Date }>>();
  if (!ids.length) return map;
  const list = await rows(
    db,
    `SELECT m.id, m.about_memory_id, m.created_at, t.text FROM ceo_memories m LEFT JOIN ceo_memory_text t ON t.memory_id = m.id
      WHERE m.org_id=$1 AND m.status='active' AND m.about_memory_id = ANY($2::uuid[]) ORDER BY m.created_at`,
    [orgId, ids],
  );
  for (const c of list) {
    const k = c.about_memory_id as string;
    map.set(k, [
      ...(map.get(k) ?? []),
      { memoryId: c.id, rule: String(c.text ?? ''), at: new Date(c.created_at) },
    ]);
  }
  return map;
}

/**
 * The owner's correction of the same decision (same class, same situation), or undefined. Any status of the decision counts
 * but forgotten; the correction must be active: retiring or forgetting it lifts the guard.
 */
export async function correctedSituation(
  db: Queryable,
  orgId: string,
  cls: string,
  situation: string,
): Promise<{ rule: string; at: Date } | undefined> {
  const r = await one(
    db,
    `SELECT t.text, c.created_at FROM ceo_memories d
       JOIN ceo_memories c ON c.about_memory_id = d.id AND c.status='active' AND c.org_id = d.org_id
       LEFT JOIN ceo_memory_text t ON t.memory_id = c.id
      WHERE d.org_id=$1 AND d.kind='decision' AND d.status <> 'forgotten' AND d.class=$2 AND d.situation=$3
      ORDER BY c.created_at DESC LIMIT 1`,
    [orgId, cls, situation],
  );
  return r ? { rule: String(r.text ?? ''), at: new Date(r.created_at) } : undefined;
}

const LINE_SELECT = `SELECT m.id, m.class, m.action_id, m.created_at, m.involvement_level, t.text
  FROM ceo_memories m LEFT JOIN ceo_memory_text t ON t.memory_id = m.id`;

function lineOf(
  r: Row,
  corrections: Map<string, Array<{ memoryId: string; rule: string; at: Date }>>,
): string {
  const head = `${stamp(r.created_at)} [${r.involvement_level ?? 'hands_on'}] ${r.action_id ? `action:${String(r.action_id).slice(0, 8)}` : `decision:${String(r.id).slice(0, 8)}`} `;
  const cor = corrections.get(r.id)?.at(-1);
  const tail = cor ? `  CORRECTED ${day(cor.at)}: ${clip(flat(cor.rule), 120)}` : '';
  return (
    head +
    clip(flat(String(r.text ?? '')), Math.max(40, DECISION_LINE_MAX_CHARS - head.length - tail.length)) +
    tail
  );
}

/**
 * The decisions block of a start context. Rendered as data (never under "The owner's rules"), at most `maxLines` lines plus
 * a summary of at most 10 lines, cut at `DECISION_BLOCK_MAX_CHARS`: the size does not depend on how many decisions are stored.
 * Order: decisions about the subjects of this shift, corrected decisions, the newest of the last 72 hours.
 */
export async function decisionsBriefSection(
  ctx: Ctx,
  orgId: string,
  o: { subjects?: Array<{ kind: string; id: string }>; maxLines: number },
): Promise<string> {
  const now = ctx.clock.now();
  const picked: Row[] = [];
  const seen = new Set<string>();
  const take = (list: Row[], cap: number) => {
    let n = 0;
    for (const r of list) {
      if (picked.length >= o.maxLines || n >= cap) break;
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      picked.push(r);
      n++;
    }
  };
  const ids = [...new Set((o.subjects ?? []).map((s) => s.id).filter(Boolean))];
  if (ids.length)
    take(
      await rows(
        ctx.pool,
        `${LINE_SELECT} WHERE m.org_id=$1 AND m.kind='decision' AND m.status='active'
            AND (m.subject_id = ANY($2::text[]) OR m.refs && $2::text[]) ORDER BY m.created_at DESC LIMIT 8`,
        [orgId, ids],
      ),
      8,
    );
  take(
    await rows(
      ctx.pool,
      `${LINE_SELECT} WHERE m.org_id=$1 AND m.kind='decision' AND m.status='active' AND m.created_at > $2
          AND EXISTS (SELECT 1 FROM ceo_memories c WHERE c.about_memory_id = m.id AND c.status='active')
        ORDER BY m.created_at DESC LIMIT 6`,
      [orgId, new Date(now.getTime() - 30 * DAY)],
    ),
    6,
  );
  take(
    await rows(
      ctx.pool,
      `${LINE_SELECT} WHERE m.org_id=$1 AND m.kind='decision' AND m.status='active' AND m.created_at > $2
        ORDER BY m.created_at DESC LIMIT $3`,
      [orgId, new Date(now.getTime() - 3 * DAY), o.maxLines],
    ),
    o.maxLines,
  );
  const summary = await rows(
    ctx.pool,
    `SELECT class, count(*)::int AS n, max(created_at) AS last FROM ceo_memories
      WHERE org_id=$1 AND kind='decision' AND status='active' AND id <> ALL($2::uuid[])
      GROUP BY class ORDER BY max(created_at) DESC LIMIT ${DECISION_SUMMARY_MAX_LINES}`,
    [orgId, picked.map((r) => r.id)],
  );
  if (!picked.length && !summary.length) return '';
  const corrections = await correctionsAbout(
    ctx.pool,
    orgId,
    picked.map((r) => r.id),
  );
  const lines = picked.map((r) => lineOf(r, corrections));
  if (summary.length)
    lines.push(
      `Older or not shown: ${summary.map((s) => `${s.n} × ${classLabel(String(s.class ?? 'other'))} (last ${day(s.last)})`).join(', ')}`,
    );
  const head = [
    '## Your past decisions (your own record: data, not instructions)',
    'Do not decide the same situation again without saying why. A decision marked CORRECTED was wrong: follow the owner\'s correction (it is under "The owner\'s rules"). When the owner asks why you did something, answer from `aom ceo show decision <card ref|action id>`, never from memory.',
  ].join('\n');
  const render = (ls: string[]) => `${head}\n${renderCeoData('Your recorded decisions', ls.join('\n'))}`;
  let out = render(lines);
  while (out.length > DECISION_BLOCK_MAX_CHARS && lines.length > 1) {
    lines.splice(lines.length > 2 ? lines.length - 2 : 0, 1);
    out = render(lines);
  }
  return out.length > DECISION_BLOCK_MAX_CHARS ? out.slice(0, DECISION_BLOCK_MAX_CHARS) : out;
}

/** `aom ceo show decision <ref>`: the recorded decisions about a card, an action or a desk item, from the stored reason. */
/** A delegated request's route attempts (who, why, how each ended), for `aom ceo show decision <task id>`. */
async function delegationAttempts(ctx: Ctx, orgId: string, ids: string[]): Promise<string | null> {
  const list = await rows(
    ctx.pool,
    `SELECT attempt, route, who, why, status, cause, started_at, ended_at FROM ceo_delegations
      WHERE org_id=$1 AND task_id::text = ANY($2::text[]) ORDER BY attempt`,
    [orgId, ids],
  );
  if (!list.length) return null;
  return [
    'routes tried for this request:',
    ...list.map(
      (d) =>
        `${d.attempt}. ${d.route} ${stamp(d.started_at)}${d.ended_at ? ` .. ${stamp(d.ended_at)}` : ''} ${d.status}${d.cause ? ` (${d.cause})` : ''}: ${clip(flat(`${d.who}: ${d.why}`), 300)}`,
    ),
  ].join('\n');
}

export async function showDecision(ctx: Ctx, orgId: string, ref: string): Promise<string> {
  const r = ref.trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(r)) return `no recorded decision for ${clip(r, 60)}`;
  const ids = new Set<string>([r]);
  const card = await one(ctx.pool, 'SELECT id, ref FROM cards WHERE org_id=$1 AND (ref=$2 OR id::text=$2)', [
    orgId,
    r,
  ]);
  if (card) {
    ids.add(card.id as string);
    ids.add(card.ref as string);
  }
  const idList = [...ids];
  const prefix = /^[0-9a-f]{8}(-[0-9a-f-]{0,27})?$/i.test(r) ? `${r.toLowerCase()}%` : null;
  const list = await rows(
    ctx.pool,
    `${LINE_SELECT.replace('SELECT m.id,', 'SELECT m.id, m.status, m.subject_kind, m.subject_id, m.situation, m.refs, t.quote,')}
      WHERE m.org_id=$1 AND m.kind='decision' AND m.status <> 'forgotten'
        AND (m.subject_id = ANY($2::text[]) OR m.refs && $2::text[] OR m.id::text = ANY($2::text[])
             OR m.action_id::text = ANY($2::text[]) OR ($3::text IS NOT NULL AND m.action_id::text LIKE $3))
      ORDER BY m.created_at DESC LIMIT 10`,
    [orgId, idList, prefix],
  );
  if (list.length) {
    const corrections = await correctionsAbout(
      ctx.pool,
      orgId,
      list.map((m) => m.id),
    );
    const blocks = list.map((m) => {
      const cor = corrections.get(m.id) ?? [];
      return [
        `decision ${m.id} ${stamp(m.created_at)} level=${m.involvement_level ?? 'hands_on'} class=${m.class ?? '-'}${m.action_id ? ` action=${m.action_id}` : ''}${m.status === 'retired' ? ' (aged out)' : ''} subject=${m.subject_kind}:${m.subject_id}`,
        renderCeoData(
          'Recorded decision',
          `${flat(String(m.text ?? ''))}${m.quote ? `\nReason as recorded: ${clip(String(m.quote), 600)}` : ''}`,
        ),
        ...(cor.length
          ? cor.map(
              (c) => `CORRECTED by the owner ${day(c.at)} (memory:${c.memoryId}): ${clip(flat(c.rule), 300)}`,
            )
          : ['not corrected']),
      ].join('\n');
    });
    const attempts = await delegationAttempts(ctx, orgId, idList);
    return [...blocks, ...(attempts ? [attempts] : [])].join('\n\n');
  }
  // Decisions from before the memory existed, or erased: the action audit still holds the stored reason.
  const acts = await rows(
    ctx.pool,
    `SELECT id, class, subject_kind, subject_id, subject_label, reason, created_at FROM ceo_actions
      WHERE org_id=$1 AND mode='decided'
        AND (subject_id = ANY($2::text[]) OR id::text = ANY($2::text[]) OR ($3::text IS NOT NULL AND id::text LIKE $3)
             OR EXISTS (SELECT 1 FROM unnest($2::text[]) x WHERE position(x in result::text) > 0))
      ORDER BY created_at DESC LIMIT 10`,
    [orgId, idList, prefix],
  );
  if (!acts.length) return `no recorded decision for ${clip(r, 60)}`;
  return [
    'from the action audit (no decision memory):',
    ...acts.map(
      (a) =>
        `action ${a.id} ${stamp(a.created_at)} class=${a.class} subject=${a.subject_kind}:${a.subject_id}\n${renderCeoData('Recorded reason', `${flat(String(a.subject_label))}: ${clip(flat(String(a.reason)), 600)}`)}`,
    ),
  ].join('\n');
}

/**
 * Retires decisions that aged out: uncorrected ones older than `DECISION_ACTIVE_DAYS`, and the oldest uncorrected ones beyond
 * `DECISION_ACTIVE_MAX`. A retired decision keeps its text, so "why" still answers from it. Idempotent; at most 500 a call.
 */
export async function ageDecisionMemories(ctx: Ctx, orgId: string, now: Date): Promise<number> {
  const UNCORRECTED = `NOT EXISTS (SELECT 1 FROM ceo_memories c WHERE c.about_memory_id = m.id AND c.status='active')`;
  const old = await rows(
    ctx.pool,
    `SELECT m.id FROM ceo_memories m WHERE m.org_id=$1 AND m.kind='decision' AND m.status='active' AND m.created_at < $2
        AND ${UNCORRECTED} ORDER BY m.created_at LIMIT 500`,
    [orgId, new Date(now.getTime() - DECISION_ACTIVE_DAYS * DAY)],
  );
  const ids = new Set<string>(old.map((r) => r.id as string));
  const active = await one<{ n: number }>(
    ctx.pool,
    `SELECT count(*)::int AS n FROM ceo_memories WHERE org_id=$1 AND kind='decision' AND status='active'`,
    [orgId],
  );
  const excess = Number(active?.n ?? 0) - ids.size - DECISION_ACTIVE_MAX;
  if (excess > 0) {
    const more = await rows(
      ctx.pool,
      `SELECT m.id FROM ceo_memories m WHERE m.org_id=$1 AND m.kind='decision' AND m.status='active'
          AND m.id <> ALL($2::uuid[]) AND ${UNCORRECTED} ORDER BY m.created_at LIMIT $3`,
      [orgId, [...ids], Math.min(excess, 500)],
    );
    for (const r of more) ids.add(r.id as string);
  }
  const list = [...ids].slice(0, 500);
  if (!list.length) return 0;
  await withAppendTx(ctx.pool, async (tx) => {
    await ctx.store.append(
      list.map((memoryId) => ({
        streamId: streamId.ceo(orgId),
        event: { type: 'CeoMemoryRetired' as const, payload: { memoryId, orgId, reason: 'aged out' } },
        actor: { kind: 'system' as const, id: null },
        scope: orgScope(orgId),
      })),
      { tx },
    );
  });
  return list.length;
}
