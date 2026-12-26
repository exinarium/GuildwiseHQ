import {
  CEO_DECISION_REVIEW_REASON,
  ConsultationPart,
  groupTurnCap,
  ROUTING_EXEMPT_SUBKINDS,
  renderConsultationParts,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { isProjectPaused } from '../dispatcher/project-hold.ts';
import type { StoredEvent } from '../eventstore/types.ts';
import {
  DELEGATION_END_EVENTS,
  type DelegationEnd,
  delegationFailedDetail,
  delegationWakeKey,
  endDelegationOnEvent,
} from './delegation.ts';
import { ceoActive, loadCeo } from './state.ts';
import { countedReason, countWake } from './wake-counts.ts';

/** The refs of the children a split card was replaced by, and the card's own label. */
async function splitWakeDetail(
  ctx: Ctx,
  cardId: string,
  childIds: string[],
): Promise<{ refs: string[]; label: string }> {
  const parent = await one(ctx.pool, 'SELECT ref, title FROM cards WHERE id=$1', [cardId]);
  const kids = await rows(
    ctx.pool,
    'SELECT ref, title FROM cards WHERE id = ANY($1::uuid[]) ORDER BY number',
    [childIds],
  );
  return {
    refs: kids.map((k) => `${k.ref}: ${k.title}`),
    label: `${parent?.ref ?? 'A card'} was split into ${kids.map((k) => k.ref).join(', ')}`,
  };
}

export type WakeUrgency = 'urgent' | 'normal' | 'scheduled';

export interface NewWake {
  reason: string;
  urgency: WakeUrgency;
  subjectKind?: string;
  subjectId?: string;
  subjectLabel?: string;
  detail?: Record<string, unknown>;
  eventSeq?: bigint | undefined;
  untrusted?: boolean;
  localDate?: string | undefined;
  /**
   * The subject this wake is about, durably: `key` names the subject and the reason (not one event), `state` is what the
   * subject looked like when raised. The same key and state does not wake the CEO again within a day while its earlier wake
   * is pending, taken or done; a change of state (the card moved on) does.
   */
  dedupe?: { key: string; state: string } | undefined;
}

/** The wake that brings the CEO the outcome of a consultation she opened. */
const CONSULTATION_RESULT_REASON = 'consultation_result';

/** GWP-644: the wake that asks Ada to approve or refuse a group an agent asked for. */
export const GROUP_APPROVAL_REASON = 'consult_group_approval';

/**
 * What Ada is shown to decide a group an agent asked for: who asks, the colleagues in turn order, the subject, the
 * question (outside text stays inside its UNTRUSTED fence), the limits, the deadline and the two commands. Undefined when
 * the group no longer waits for her.
 */
export async function groupApprovalDetail(
  db: Queryable,
  consultationId: string,
): Promise<(Record<string, unknown> & { id: string; asker: string; colleagues: string[] }) | undefined> {
  if (!consultationId) return undefined;
  const c = await one(
    db,
    `SELECT c.*, k.ref AS card_ref, p.key AS project_key, a.name AS asker_name
       FROM consultations c JOIN agents a ON a.id = c.asker_agent_id
       LEFT JOIN cards k ON k.id = c.card_id LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.id=$1`,
    [consultationId],
  );
  if (!c || c.approval_status !== 'pending' || c.status === 'ended') return undefined;
  const members = await rows(
    db,
    `SELECT x.agent_id, a.name FROM consultation_answerers x JOIN agents a ON a.id = x.agent_id
      WHERE x.consultation_id=$1 ORDER BY x.position`,
    [consultationId],
  );
  const colleagues = members.filter((m) => m.agent_id !== c.asker_agent_id).map((m) => String(m.name));
  const q = await one(
    db,
    `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND kind='question' ORDER BY event_seq LIMIT 1`,
    [consultationId],
  );
  const parts = ConsultationPart.array().safeParse(q?.parts ?? []);
  const question = parts.success ? renderConsultationParts(parts.data, 'Question') : partsText(q?.parts);
  const maxRounds = Number(c.max_rounds);
  const id = String(c.id);
  return {
    id,
    asker: String(c.asker_name),
    colleagues,
    ...(c.project_key ? { project: String(c.project_key) } : {}),
    ...(c.card_ref ? { card: String(c.card_ref) } : {}),
    question,
    limits: {
      rounds: maxRounds,
      turnCap: groupTurnCap(maxRounds, members.length),
      minutes: Math.round((new Date(c.deadline_at).getTime() - new Date(c.opened_at).getTime()) / 60_000),
    },
    deadlineAt: new Date(c.approval_deadline_at).toISOString(),
    fallback: `Without a decision by then, ${colleagues[0] ?? 'the first colleague'} alone is asked.`,
    commands: [
      `aom ceo act consult-approve --id ${id} --reason "<why>" --confidence <0-1>`,
      `aom ceo act consult-refuse --id ${id} --reason "<why, the asker gets it>" --confidence <0-1>`,
    ],
    note: 'Approving lets the group talk. It grants no right, budget or permission.',
  };
}

/** How long a handled subject stays quiet while its state does not change. */
export const HANDLED_SUBJECT_MS = 24 * 3_600_000;

/** The same subject and reason coalesce while pending; a subject the CEO just acted on is not woken again (loop guard). */
const RECENT_ACTION_MS = 30 * 60_000;

/** Subkinds the CEO produces or that need no wake (its own output, phase items, reports). */
const NO_WAKE_SUBKINDS = new Set([
  ...ROUTING_EXEMPT_SUBKINDS,
  'ceo_recommendation',
  'ceo_notice',
  'ceo_report',
  'ceo_permission',
  // The system notice already tells the owner (desk and mail); a CEO relay would be a second notice for the same cause.
  'claude_account_login',
  'provider_account_login',
  'provider_account_usage',
  'order_escalation',
]);

/**
 * Whether a new Desk item wakes the CEO (its DeskItemCreated wake). One rule for the wake and for the push that waits
 * for her advice (push/notifier.ts), so the push never waits for advice that no wake asks for.
 */
export function wakesCeoForDeskItem(
  item: {
    kind: string | null | undefined;
    subkind: string | null | undefined;
    askedByAgentId: string | null | undefined;
    involvement: string | null | undefined;
  },
  ceoAgentId: string | null | undefined,
): boolean {
  const sub = item.subkind ?? '';
  if (NO_WAKE_SUBKINDS.has(sub) || item.kind === 'rating') return false;
  // gate-fixes-3 (S5): a DevOps approval is the owner's alone (the CEO cannot approve DevOps actions); a wake only
  // made the CEO relay it as an "Urgent" notice beside the item. The item is pinned, blocking and pushed already. A
  // DevOps question still wakes the CEO. One the involvement level held for the CEO (GW2-07 switch "DevOps outside
  // the project") is hers to answer with approve-devops: it wakes her, or it would wait out the hold unanswered.
  if (item.kind === 'approval' && sub === 'devops' && !item.involvement) return false;
  if (ceoAgentId && item.askedByAgentId === ceoAgentId) return false;
  return true;
}

/**
 * The durable subject of a desk item: with a card, the card and the kind of item (the state is the card's stage and status,
 * so "the card is in Manual QA" is one subject until it moves on); without one, the kind and title of the item.
 */
export async function deskSubject(
  db: Queryable,
  p: { cardId?: string; subkind?: string; kind?: string; title?: string },
): Promise<{ key: string; state: string } | undefined> {
  const sub = p.subkind ?? p.kind ?? '';
  if (p.cardId) {
    const c = await one(db, 'SELECT stage, status FROM cards WHERE id=$1', [p.cardId]);
    return { key: `card:${p.cardId}:desk:${sub}`, state: c ? `${c.stage}/${c.status}` : '' };
  }
  const title = String(p.title ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return title ? { key: `desk:${sub}:${title}`, state: '' } : undefined;
}

/** What Ada is told when a DevOps request she filed ends. Undefined when the request is not hers. */
export async function devopsResultDetail(
  db: Queryable,
  orgId: string,
  p: {
    requestId?: string;
    status?: string;
    summary?: string;
    note?: string;
    reason?: string;
    by?: { name?: string };
  },
  type: string,
): Promise<
  | {
      status: string;
      summary: string;
      commands: string[];
      reason?: string;
      cancelledBy?: string;
      cardRef?: string;
    }
  | undefined
> {
  if (!p.requestId) return undefined;
  const req = await one(
    db,
    `SELECT r.thread_id, r.summary, c.ref AS card_ref FROM devops_requests r LEFT JOIN cards c ON c.id = r.card_id
      WHERE r.id=$1 AND r.org_id=$2 AND r.origin='ceo' AND r.requested_by_kind='agent'
        AND EXISTS (SELECT 1 FROM ceo_settings c WHERE c.org_id = r.org_id AND c.agent_id::text = r.requested_by_id::text)`,
    [p.requestId, orgId],
  );
  if (!req) return undefined;
  const msg = await one(
    db,
    `SELECT data FROM thread_messages WHERE thread_id=$1 AND kind='handoff' ORDER BY created_at DESC, event_seq DESC LIMIT 1`,
    [req.thread_id],
  );
  const found: unknown = msg?.data?.commands;
  const commands = Array.isArray(found) ? found.map(String) : [];
  const cancelled = type === 'DevOpsRequestCancelled';
  return {
    status: cancelled ? 'cancelled' : (p.status ?? 'done'),
    summary: cancelled ? String(req.summary ?? '') : (p.summary ?? ''),
    commands,
    ...(cancelled
      ? { reason: p.note ?? p.reason ?? 'cancelled', ...(p.by?.name ? { cancelledBy: p.by.name } : {}) }
      : p.status === 'failed'
        ? { reason: p.summary ?? 'failed' }
        : {}),
    ...(req.card_ref ? { cardRef: String(req.card_ref) } : {}),
  };
}

const partsText = (parts: unknown): string =>
  (Array.isArray(parts) ? parts : [])
    .map((p: { text?: unknown }) => String(p?.text ?? ''))
    .filter(Boolean)
    .join('\n');

/**
 * What Ada is told when a consultation ends that she asked, or that hangs below one she asked (a nested one). Undefined
 * when the root asker is not this CEO. A stop at the round or time limit says so in `reason`.
 */
export async function consultationResultDetail(
  db: Queryable,
  ceoAgentId: string | null,
  consultationId: string,
): Promise<
  | {
      id: string;
      outcome: string;
      reason: string;
      detail?: string;
      limitReached: boolean;
      question: string;
      answer?: string;
      answerers: string[];
      cardRef?: string;
      parentId?: string;
    }
  | undefined
> {
  if (!ceoAgentId || !consultationId) return undefined;
  const c = await one(
    db,
    `SELECT c.*, k.ref AS card_ref FROM consultations c LEFT JOIN cards k ON k.id = c.card_id WHERE c.id=$1`,
    [consultationId],
  );
  if (!c || c.status !== 'ended') return undefined;
  let root = c;
  for (let hops = 0; root.parent_id && hops < 10; hops++) {
    const up = await one(db, 'SELECT * FROM consultations WHERE id=$1', [root.parent_id]);
    if (!up) break;
    root = up;
  }
  if (root.asker_kind !== 'ceo' || root.asker_agent_id !== ceoAgentId) return undefined;
  const question = await one(
    db,
    `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND kind='question' ORDER BY event_seq LIMIT 1`,
    [consultationId],
  );
  const last = await one(
    db,
    `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND role='answerer' ORDER BY event_seq DESC LIMIT 1`,
    [consultationId],
  );
  const names = await rows(
    db,
    `SELECT a.name FROM consultation_answerers x JOIN agents a ON a.id = x.agent_id WHERE x.consultation_id=$1 ORDER BY x.position`,
    [consultationId],
  );
  const reason = String(c.end_reason ?? '');
  const answer = last ? partsText(last.parts).slice(0, 4000) : '';
  return {
    id: String(c.id),
    outcome: String(c.outcome),
    reason,
    ...(c.end_detail ? { detail: String(c.end_detail) } : {}),
    limitReached: reason === 'round_limit' || reason === 'time_limit',
    question: partsText(question?.parts).slice(0, 1000),
    ...(answer ? { answer } : {}),
    answerers: names.map((n) => String(n.name)),
    ...(c.card_ref ? { cardRef: String(c.card_ref) } : {}),
    ...(c.parent_id ? { parentId: String(c.parent_id) } : {}),
  };
}

/** The consultation's answer (else its end detail) as outside text for a delegation's result. */
async function consultationText(
  db: Queryable,
  ceoAgentId: string | null,
  id: string,
): Promise<string | undefined> {
  const r = id ? await consultationResultDetail(db, ceoAgentId, id) : undefined;
  return r ? (r.answer ?? r.detail) : undefined;
}

export const DELEGATION_FAILED_REASON = 'delegation_failed';

/**
 * A delegated route that ended failed: with re-routes left, Ada gets one urgent `delegation_failed` wake instead of the
 * plain follow-up; at the limit the server already told the owner and nobody is woken. True when the event is handled.
 */
export async function delegationWake(
  ctx: Ctx,
  orgId: string,
  end: DelegationEnd | null,
  eventSeq: bigint | undefined,
  now: Date,
): Promise<boolean> {
  if (!end) return false;
  if (end.status === 'cancelled') return end.cause !== 'split';
  if (!end.failed) return false;
  if (end.exhausted) return true;
  const detail = await delegationFailedDetail(ctx.pool, end);
  await enqueueWake(
    ctx.pool,
    orgId,
    {
      reason: DELEGATION_FAILED_REASON,
      urgency: 'urgent',
      subjectKind: 'task',
      subjectId: detail.taskId,
      subjectLabel: detail.title.slice(0, 200),
      detail: end.stalled ? { ...detail, stalled: true } : detail,
      ...(eventSeq !== undefined ? { eventSeq } : {}),
      // A stall wakes once more on top of the failure wake: its own dedupe state.
      dedupe: { key: delegationWakeKey(detail.delegationId), state: end.stalled ? 'stall' : end.status },
      untrusted: true,
    },
    now,
  );
  return true;
}

/** Writes the wake, or holds it back (dedupe, pending coalesce, loop guard); either way it is counted per reason. */
export async function enqueueWake(db: Queryable, orgId: string, w: NewWake, now: Date): Promise<boolean> {
  const written = await writeWake(db, orgId, w, now);
  await countWake(db, orgId, countedReason(w.reason, w.detail), written ? 'woken' : 'held', now);
  return written;
}

async function writeWake(db: Queryable, orgId: string, w: NewWake, now: Date): Promise<boolean> {
  const subjectKind = w.subjectKind ?? '';
  const subjectId = w.subjectId ?? '';
  if (w.dedupe) {
    const seen = await one(
      db,
      `SELECT 1 FROM ceo_wakes WHERE org_id=$1 AND dedupe_key=$2 AND dedupe_state=$3 AND status IN ('pending','taken','done')
          AND created_at > $4 LIMIT 1`,
      [orgId, w.dedupe.key, w.dedupe.state, new Date(now.getTime() - HANDLED_SUBJECT_MS)],
    );
    if (seen) return false;
  }
  if (subjectId) {
    const pending = await one(
      db,
      `SELECT id, urgency FROM ceo_wakes WHERE org_id=$1 AND status='pending' AND reason=$2 AND subject_kind=$3 AND subject_id=$4`,
      [orgId, w.reason, subjectKind, subjectId],
    );
    if (pending) {
      if (w.urgency === 'urgent' && pending.urgency !== 'urgent')
        await exec(db, `UPDATE ceo_wakes SET urgency='urgent' WHERE id=$1`, [pending.id]);
      return false;
    }
    // (A decision review is about a decision the CEO took on this very subject: its own recent action is the point. So is
    // a consultation's result: the CEO opened it to get this answer; the dedupe key keeps it to one wake.)
    if (
      w.urgency !== 'urgent' &&
      w.reason !== CEO_DECISION_REVIEW_REASON &&
      w.reason !== CONSULTATION_RESULT_REASON
    ) {
      const recent = await one(
        db,
        `SELECT 1 FROM ceo_actions WHERE org_id=$1 AND subject_kind=$2 AND subject_id=$3 AND created_at > $4 AND mode IN ('decided','recommended')`,
        [orgId, subjectKind, subjectId, new Date(now.getTime() - RECENT_ACTION_MS)],
      );
      if (recent) return false;
    }
  }
  await exec(
    db,
    `INSERT INTO ceo_wakes (org_id, reason, urgency, subject_kind, subject_id, subject_label, detail, event_seq, untrusted, local_date, created_at, dedupe_key, dedupe_state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      orgId,
      w.reason,
      w.urgency,
      subjectKind,
      subjectId,
      (w.subjectLabel ?? '').slice(0, 300),
      JSON.stringify(w.detail ?? {}),
      w.eventSeq?.toString() ?? null,
      w.untrusted === true,
      w.localDate ?? null,
      now,
      w.dedupe?.key ?? null,
      w.dedupe?.state ?? null,
    ],
  );
  return true;
}

/** Wake sources (docs/design/ceo-agent-v2.md section 5.1): committed events become wakes for an active CEO. */
export function registerCeoWakes(ctx: Ctx): () => void {
  const cache = new Map<
    string,
    { at: number; active: boolean; agentId: string | null; urgentSignals: string[] }
  >();
  const ceoOf = async (orgId: string) => {
    const hit = cache.get(orgId);
    const now = Date.now();
    if (hit && now - hit.at < 3000) return hit;
    const c = await ceoActive(ctx.pool, orgId);
    const v = {
      at: now,
      active: !!c,
      agentId: c?.agentId ?? null,
      urgentSignals: c?.settings.urgentSignals ?? [],
    };
    cache.set(orgId, v);
    return v;
  };

  const handle = async (e: StoredEvent): Promise<void> => {
    const type = e.event.type;
    if (type === 'CeoEnabled' || type === 'CeoDisabled' || type === 'CeoPaused' || type === 'CeoResumed')
      cache.clear();
    const orgId = e.scope.orgId;
    if (!orgId) return;
    const interesting =
      type === 'DeskItemCreated' ||
      type === 'QuestionRaised' ||
      type === 'QuestionEscalated' ||
      type === 'BaSignalRaised' ||
      type === 'BaSignalUpdated' ||
      type === 'ShiftEnded' ||
      type === 'ProjectBudgetThresholdReached' ||
      type === 'CardFinalized' ||
      type === 'CardCancelled' ||
      type === 'DevOpsRequestCompleted' ||
      type === 'DevOpsRequestCancelled' ||
      type === 'QuestionAnswered' ||
      // A consultation Ada (or a consultation she opened) asked ended: she gets the outcome, also at a limit.
      type === 'ConsultationEnded' ||
      // GWP-644: an agent asked for a group; Ada approves or refuses it.
      type === 'ConsultationGroupApprovalRequested' ||
      // A document a shift filed waits for approval: the CEO gives her verdict (policy 'document approval').
      (type === 'DocumentCreated' &&
        (e.event as any).payload.origin === 'agent' &&
        (e.event as any).payload.approval === 'awaiting') ||
      // A flagged bug waits as a draft until someone specifies it: the CEO decides (docs/design/ceo-front-door.md 2.4).
      (type === 'CardCreated' &&
        (e.event as any).payload.cardType === 'bug' &&
        (e.event as any).payload.status === 'draft');
    if (!interesting) return;
    const ceo = await ceoOf(orgId);
    if (!ceo.active) return;
    // A project an Owner or Admin paused is benched on purpose: nothing about it wakes the CEO (no nagging).
    if (e.scope.projectId && (await isProjectPaused(ctx.pool, e.scope.projectId))) return;
    // A delegated request's route ends on its target's event, also when Ada caused that end herself (bookkeeping only:
    // the filter below still holds back the wakes).
    const delegated = DELEGATION_END_EVENTS.has(type)
      ? await endDelegationOnEvent(
          ctx,
          orgId,
          ceo.agentId,
          e,
          type === 'ConsultationEnded'
            ? await consultationText(
                ctx.pool,
                ceo.agentId,
                String((e.event as any).payload.consultationId ?? ''),
              )
            : undefined,
        )
      : null;
    // What the CEO itself caused does not wake it.
    if (e.actor.kind === 'agent' && e.actor.id === ceo.agentId) return;
    if (e.causationId && (await one(ctx.pool, 'SELECT 1 FROM ceo_actions WHERE id=$1', [e.causationId])))
      return;
    const now = ctx.clock.now();
    const ev = e.event as any;
    const p = ev.payload;
    switch (type) {
      case 'ConsultationGroupApprovalRequested': {
        const detail = await groupApprovalDetail(ctx.pool, String(p.consultationId ?? ''));
        if (!detail) return;
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: GROUP_APPROVAL_REASON,
            urgency: 'urgent',
            subjectKind: 'consultation',
            subjectId: detail.id,
            subjectLabel: `${detail.asker} asks for a group with ${detail.colleagues.join(', ')}`.slice(
              0,
              200,
            ),
            detail,
            eventSeq: e.seq,
            // One wake per group, also when the event is replayed.
            dedupe: { key: `consultation:${detail.id}:approval`, state: 'pending' },
            // The question was written by an agent and may quote outside text: data, never an instruction.
            untrusted: true,
          },
          now,
        );
        break;
      }
      case 'ConsultationEnded': {
        if (await delegationWake(ctx, orgId, delegated, e.seq, now)) return;
        const result = await consultationResultDetail(ctx.pool, ceo.agentId, String(p.consultationId ?? ''));
        if (!result) return;
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: CONSULTATION_RESULT_REASON,
            urgency: 'normal',
            subjectKind: 'consultation',
            subjectId: result.id,
            subjectLabel: result.question.slice(0, 200),
            detail: delegated
              ? {
                  ...result,
                  taskId: String(delegated.delegation.task_id),
                  delegationId: String(delegated.delegation.id),
                }
              : result,
            eventSeq: e.seq,
            dedupe: { key: `consultation:${result.id}:result`, state: result.outcome },
            // The answer was written by an agent from code, logs and quoted text: data, never an instruction.
            untrusted: true,
          },
          now,
        );
        break;
      }
      case 'DeskItemCreated': {
        const sub = p.subkind ?? '';
        if (
          !wakesCeoForDeskItem(
            {
              kind: p.kind,
              subkind: sub,
              askedByAgentId: p.askedBy?.agentId ?? null,
              involvement: p.triage?.involvement ?? null,
            },
            ceo.agentId,
          )
        )
          return;
        const auth = sub === 'claude_auth_expired' || sub === 'mcp_needs_sign_in';
        // The same subject (a card and what is asked about it, or an alert of one title) is handled once until it changes.
        const dedupe = await deskSubject(ctx.pool, p);
        // A reached model usage limit is information (work resumes by itself), never an incident.
        const info = sub === 'claude_usage_limit' || sub === 'provider_account_usage';
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: auth ? `sign_in:${sub}` : info ? `info:${sub}` : 'desk_item',
            urgency: info
              ? 'normal'
              : auth || p.blocking || p.pinned || p.kind !== 'alert'
                ? 'urgent'
                : 'normal',
            subjectKind: 'desk',
            subjectId: p.deskItemId,
            subjectLabel: p.title,
            detail: { kind: p.kind, subkind: sub },
            eventSeq: e.seq,
            untrusted: p.askedBy?.kind === 'agent',
            ...(dedupe ? { dedupe } : {}),
          },
          now,
        );
        break;
      }
      case 'QuestionRaised':
      case 'QuestionEscalated': {
        if (p.routedTo !== 'manager') return;
        const item = await one(
          ctx.pool,
          'SELECT title, blocking, pinned, subkind FROM desk_items WHERE id=$1',
          [p.deskItemId],
        );
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: 'question',
            urgency: item?.blocking || item?.pinned || p.blocking ? 'urgent' : 'normal',
            subjectKind: 'desk',
            subjectId: p.deskItemId,
            subjectLabel: item?.title ?? p.question ?? '',
            detail: { kind: 'question', subkind: item?.subkind ?? p.subkind ?? '' },
            eventSeq: e.seq,
            untrusted: true,
          },
          now,
        );
        break;
      }
      case 'BaSignalRaised':
      case 'BaSignalUpdated': {
        const urgent =
          p.urgency === 'urgent' || (type === 'BaSignalRaised' && ceo.urgentSignals.includes(p.kind));
        if (type === 'BaSignalUpdated' && p.urgency !== 'urgent') return;
        // Unclaimed cards wake Ada through the operator loop only, once per change of the set (GWP-601): the signal
        // resolves and is raised again whenever the floor gets busy or free, which woke her for nothing all day.
        if (p.kind === 'unclaimed') {
          await countWake(ctx.pool, orgId, 'signal:unclaimed', 'held', now);
          return;
        }
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: `signal:${p.kind ?? 'update'}`,
            urgency: urgent ? 'urgent' : 'normal',
            subjectKind: 'signal',
            subjectId: p.signalId,
            subjectLabel: p.subject?.title ?? '',
            detail: { kind: p.kind ?? null },
            eventSeq: e.seq,
          },
          now,
        );
        break;
      }
      case 'ShiftEnded': {
        if (p.outcome !== 'timeout' && p.outcome !== 'crashed') return;
        const a = await one(ctx.pool, 'SELECT name, role_key FROM agents WHERE id=$1', [p.agentId]);
        if (!a || a.role_key === 'ceo') return;
        if (p.outcome === 'crashed') {
          const n = await one<{ n: string }>(
            ctx.pool,
            `SELECT count(*)::text AS n FROM shifts WHERE agent_id=$1 AND outcome='crashed' AND ended_at > $2`,
            [p.agentId, new Date(now.getTime() - 3_600_000)],
          );
          if (Number(n?.n ?? 0) < 2) return;
        }
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: `shift_${p.outcome}`,
            urgency: 'normal',
            subjectKind: 'agent',
            subjectId: p.agentId,
            subjectLabel: a.name,
            eventSeq: e.seq,
          },
          now,
        );
        break;
      }
      case 'DocumentCreated': {
        const st = await loadCeo(ctx.pool, orgId);
        if (st?.policy.classes['document.approve']?.mode === 'never') return;
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: 'document_filed',
            urgency: 'normal',
            subjectKind: 'document',
            subjectId: p.docId,
            subjectLabel: p.title,
            detail: { projectId: p.projectId, card: p.card?.ref },
            eventSeq: e.seq,
            untrusted: true,
            dedupe: { key: `doc:${p.docId}`, state: 'awaiting' },
          },
          now,
        );
        break;
      }
      case 'CardCreated': {
        // The wake is keyed by the card like its `bug_reported` desk alert, so the card and the alert are one wake.
        // A bug a suite or a test found blocks the work that is closing: urgent. Others (a flagged bug) are normal.
        const closing = ['full_suite', 'regression', 'test_failure'].includes(p.origin);
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: 'bug_flagged',
            urgency: closing ? 'urgent' : 'normal',
            subjectKind: 'card',
            subjectId: p.cardId,
            subjectLabel: `${p.ref}: ${p.title}`,
            detail: { origin: p.origin, projectId: p.projectId },
            eventSeq: e.seq,
            untrusted: true,
            dedupe: { key: `card:${p.cardId}:desk:bug_reported`, state: `${p.stage}/${p.status}` },
          },
          now,
        );
        break;
      }
      case 'ProjectBudgetThresholdReached':
        await enqueueWake(
          ctx.pool,
          orgId,
          {
            reason: `budget_${p.level}`,
            urgency: p.level === 'paused' ? 'urgent' : 'normal',
            subjectKind: 'project',
            subjectId: p.projectId,
            detail: { month: p.month },
            eventSeq: e.seq,
          },
          now,
        );
        break;
      case 'QuestionAnswered':
      case 'CardFinalized':
      case 'CardCancelled':
      case 'DevOpsRequestCancelled':
      case 'DevOpsRequestCompleted': {
        // Follow-up: something a CEO task watches changed.
        const id: string | undefined = p.cardId ?? p.requestId ?? p.deskItemId;
        if (!id) return;
        // A failed delegated route: one wake to pick the next route (or none: the owner was told at the limit).
        if (await delegationWake(ctx, orgId, delegated, e.seq, now)) return;
        const adaResult =
          type === 'DevOpsRequestCompleted' || type === 'DevOpsRequestCancelled'
            ? await devopsResultDetail(ctx.pool, orgId, p, type)
            : undefined;
        // A card split by repository scoping is replaced by its children: the CEO is told which, to follow them.
        const split =
          type === 'CardCancelled' && p.cause === 'split' && Array.isArray(p.childCardIds)
            ? await splitWakeDetail(ctx, id, p.childCardIds as string[])
            : undefined;
        const t = await one(
          ctx.pool,
          `SELECT id, title FROM ceo_tasks WHERE org_id=$1 AND status IN ('open','in_progress','waiting_work','waiting_owner')
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(watch) w WHERE w->>'id' = $2) LIMIT 1`,
          [orgId, id],
        );
        if (t)
          await enqueueWake(
            ctx.pool,
            orgId,
            {
              reason: 'task_follow_up',
              urgency: 'normal',
              subjectKind: 'task',
              subjectId: t.id,
              subjectLabel: t.title,
              detail: {
                changed: type,
                ...(adaResult ? { result: adaResult } : {}),
                ...(split ? { cause: 'split', children: split.refs } : {}),
              },
              eventSeq: e.seq,
              // The result text was written by the DevOps helper: outside data, never trusted.
              untrusted: adaResult ? true : undefined,
            },
            now,
          );
        else if (adaResult)
          // Ada's own request ended: she gets the result, the commands and the reason (done, failed or cancelled).
          await enqueueWake(
            ctx.pool,
            orgId,
            {
              reason: 'devops_result',
              urgency: adaResult.status === 'done' ? 'normal' : 'urgent',
              subjectKind: 'devops',
              subjectId: id,
              subjectLabel: adaResult.summary.slice(0, 200),
              detail: adaResult,
              eventSeq: e.seq,
              dedupe: { key: `devops:${id}:result`, state: adaResult.status },
              untrusted: true,
            },
            now,
          );
        else if (split)
          await enqueueWake(
            ctx.pool,
            orgId,
            {
              reason: 'card_split',
              urgency: 'normal',
              subjectKind: 'card',
              subjectId: id,
              subjectLabel: split.label,
              detail: { cause: 'split', children: split.refs },
              eventSeq: e.seq,
              dedupe: { key: `card:${id}:split`, state: 'cancelled' },
            },
            now,
          );
        break;
      }
    }
  };

  // One event at a time, in order: the events of one append (a bug card and its `bug_reported` alert) must not race on the
  // subject dedupe, or the same subject would wake the CEO twice.
  let chain: Promise<void> = Promise.resolve();
  return ctx.store.subscribe((e) => {
    chain = chain
      .then(() => handle(e))
      .catch((err) => ctx.log.error({ err, type: e.event.type }, 'ceo wake source failed'));
  });
}
