import { randomUUID } from 'node:crypto';
import {
  type CeoActionName,
  CHECK_RUNS_UNAVAILABLE,
  type ChecklistItem,
  type CheckRunRecord,
  type ConsultationPart,
  checkRunRefusal,
  DESK_SUBKIND,
  type FinishWithGapParams,
  FinishWithGapParamsSchema,
  GAP_LIST_CHANGED,
  GAP_LIST_UNCONFIRMED,
  type GapReasonClass,
  gapFinishRefusal,
  gapNeedsCheckRun,
  involvementRoute,
  streamId,
  switchBasis,
} from '@aom/shared';
import { z } from 'zod';
import { userActor } from '../commands/common.ts';
import {
  consultAllowanceProblem,
  consultRecommendKey,
  endConsultation,
  isOpenRefused,
  openConsultation,
  recordAskerReply,
} from '../commands/consultations.ts';
import {
  type GapDecision,
  gapListedAt,
  gapListKey,
  gapListOf,
  resolveRequirementGapIn,
} from '../commands/finalize.ts';
import { decideGroup } from '../consultations/group-approval.ts';
import { consultationLedgerCheck } from '../consultations/dedup.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { agentByName, cardOf, ceoBy, itemScope, refuse, truncate } from './actions.ts';
import type { ActionDef, Prepared } from './types.ts';

/**
 * Ada asks colleagues a read-only question without a card (a consultation). The answer is advice only: opening or
 * replying to a consultation changes no card, right, setting or file; the answering shift is read-only. The one-way
 * `message` action and its daily cap stay as they are.
 */

/** One flag or the same flag repeated (`--agent a --agent b`), or a comma list. */
const names = z
  .union([z.string(), z.array(z.string())])
  .transform((v) =>
    (Array.isArray(v) ? v : [v])
      .flatMap((s) => s.split(','))
      .map((s) => s.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().min(1).max(120)).min(1).max(5));

const ConsultP = z
  .object({
    agent: names,
    question: z.string().trim().min(3).max(8000),
    /** Outside text (a log, a customer mail) kept as untrusted through every hop. */
    quote: z.string().max(20000).optional(),
    quoteLabel: z.string().trim().max(120).optional(),
    project: z.string().min(1).max(60).optional(),
    card: z.string().min(1).max(40).optional(),
    branch: z.string().trim().min(1).max(200).optional(),
    rounds: z.coerce.number().int().min(1).max(10).optional(),
    minutes: z.coerce.number().int().min(1).max(120).optional(),
    /** A group conversation (2 to 5 agents): shared turns, one outcome, the limits counted for the whole group. */
    group: z.coerce.boolean().optional(),
    /** Ask even when the ledger already has an entry that is practically the same question. */
    force: z.coerce.boolean().optional(),
  })
  .strict()
  .refine((p) => !p.group || p.agent.length >= 2, {
    message: 'a group consultation needs at least two agents (--agent a --agent b)',
  });
type ConsultP = z.infer<typeof ConsultP>;

const consult: ActionDef<ConsultP> = {
  cls: 'consult.agent',
  schema: ConsultP,
  undoable: false,
  describe: (p, pr) => `Ask ${pr.subjectLabel}: "${truncate(p.question, 80)}"`,
  async prepare(env, p) {
    const db = env.ctx.pool;
    const agents = [];
    for (const n of p.agent) {
      const a = await agentByName(db, env.orgId, n);
      if (!a) return refuse(`agent ${n} not found`);
      if (a.status !== 'active') return refuse(`${a.name} is ${a.status}`);
      if (a.id === env.agentId || a.role_key === 'ceo') return refuse('the CEO does not consult itself');
      agents.push(a);
    }
    let projectId: string | undefined;
    let cardId: string | undefined;
    if (p.card) {
      const card = await cardOf(db, env, p.card);
      if (!card) return refuse(`card ${p.card} not found`);
      cardId = card.id as string;
      projectId = card.project_id as string;
    }
    if (p.project) {
      const proj = await one(
        db,
        `SELECT id FROM projects WHERE org_id=$1 AND (lower(key)=lower($2) OR id::text=$2)`,
        [env.orgId, p.project],
      );
      if (!proj) return refuse(`project ${p.project} not found`);
      if (projectId && projectId !== proj.id) return refuse('the card is not in that project');
      projectId = proj.id as string;
    }
    const agentIds = agents.map((a) => a.id as string);
    const notAllowed = await consultAllowanceProblem(db, env.orgId, agentIds, projectId);
    if (notAllowed) return refuse(notAllowed);
    // The same question should not be asked twice: the ledger is checked first (earlier consultation outcomes on top).
    const dup = await consultationLedgerCheck(db, {
      orgId: env.orgId,
      projectId: projectId ?? null,
      question: p.question,
      force: !!p.force,
    });
    if (dup) return refuse(dup.refusal);
    const label = agents.map((a) => `${a.name} (${a.role_key})`).join(', ');
    // Every consultation is its own subject, and its own round limit and deadline bound what Ada does on it: the
    // per-subject daily cap does not apply (the org's open limit and the hourly cap still do). The owner's corrections
    // stay per agent through `situation`; a recommendation made again (same agents, question and subject) is matched
    // through `recommendKey`, since the fresh subject id never repeats.
    return {
      subjectKind: 'consultation',
      subjectId: randomUUID(),
      subjectLabel: truncate(label, 120),
      targetAgentId: agentIds[0] as string,
      situation: `consult.agent|agent:${agentIds[0] as string}`,
      boundedBySubject: true,
      recommendKey: consultRecommendKey(agentIds, p.question, { projectId, cardId, branch: p.branch }),
      data: { agentIds, projectId, cardId },
    };
  },
  async execute(env, p, pr) {
    const d = pr.data as { agentIds: string[]; projectId?: string; cardId?: string };
    const question: ConsultationPart[] = [{ kind: 'text', label: 'Question', text: p.question }];
    if (p.quote?.trim())
      question.push({ kind: 'untrusted', label: p.quoteLabel || 'Quoted text', text: p.quote });
    const r = await withAppendTx(env.ctx.pool, (tx) =>
      openConsultation(env.ctx, tx, {
        consultationId: pr.subjectId,
        orgId: env.orgId,
        askerKind: 'ceo',
        askerAgentId: env.agentId,
        answererAgentIds: d.agentIds,
        question,
        ...(d.projectId ? { projectId: d.projectId } : {}),
        ...(d.cardId ? { cardId: d.cardId } : {}),
        ...(p.branch ? { branch: p.branch } : {}),
        ...(p.rounds ? { rounds: p.rounds } : {}),
        ...(p.minutes ? { minutes: p.minutes } : {}),
        ...(p.group ? { kind: 'group' as const } : {}),
      }),
    );
    if (isOpenRefused(r))
      return { message: `Not opened: ${r.detail}`, result: { refused: r.refused, code: r.code } };
    env.ctx.services.dispatcher.trigger();
    if (p.group)
      return {
        message: `Opened a group consultation with ${pr.subjectLabel}: they take turns, propose, agree or vote no answer, and it ends with one outcome (by ${r.deadlineAt.toISOString()} at the latest, ${r.maxRounds} round(s) of every participant). You moderate it: \`consult-close\` ends it with your own outcome.`,
        result: {
          consultationId: r.consultationId,
          deadlineAt: r.deadlineAt.toISOString(),
          maxRounds: r.maxRounds,
          group: true,
        },
      };
    return {
      message: `Asked ${pr.subjectLabel}. The answer comes back as a consultation_result wake (by ${r.deadlineAt.toISOString()} at the latest, ${r.maxRounds} round(s)).`,
      result: {
        consultationId: r.consultationId,
        deadlineAt: r.deadlineAt.toISOString(),
        maxRounds: r.maxRounds,
      },
    };
  },
};

const ConsultReplyP = z
  .object({
    id: z.uuid(),
    text: z.string().trim().min(1).max(8000).optional(),
    end: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .refine((p) => (p.text === undefined) !== (p.end === undefined), {
    message: 'give either --text (a reply) or --end (why the consultation ends)',
  });
type ConsultReplyP = z.infer<typeof ConsultReplyP>;

const consultReply: ActionDef<ConsultReplyP> = {
  cls: 'consult.agent',
  schema: ConsultReplyP,
  undoable: false,
  describe: (p, pr) =>
    p.end !== undefined
      ? `End ${pr.subjectLabel}`
      : `Reply on ${pr.subjectLabel}: "${truncate(p.text ?? '', 80)}"`,
  async prepare(env, p) {
    const c = await one(env.ctx.pool, 'SELECT * FROM consultations WHERE id=$1 AND org_id=$2', [
      p.id,
      env.orgId,
    ]);
    if (!c) return refuse(`consultation ${p.id} not found`);
    // The consultation's round limit and deadline bound the replies: Ada carries it through all its rounds.
    const base = {
      subjectKind: 'consultation',
      subjectId: c.id as string,
      subjectLabel: 'the consultation',
      boundedBySubject: true,
    };
    if (c.asker_agent_id !== env.agentId)
      return { ...base, refuse: 'only the asker replies on a consultation' };
    if (c.status === 'ended') return { ...base, refuse: `the consultation already ended (${c.outcome})` };
    if (p.text !== undefined && c.status !== 'awaiting_asker')
      return { ...base, refuse: 'the consultation does not wait for a reply' };
    return { ...base, data: { consultation: c } };
  },
  async execute(env, p, pr) {
    const id = pr.subjectId;
    const r = await withAppendTx(env.ctx.pool, (tx) =>
      recordAskerReply(env.ctx, tx, {
        consultationId: id,
        agentId: env.agentId,
        ...(p.end !== undefined ? { end: p.end } : {}),
        ...(p.text !== undefined
          ? { parts: [{ kind: 'text', label: 'Reply', text: p.text } as ConsultationPart] }
          : {}),
      }),
    );
    env.ctx.services.dispatcher.trigger();
    return {
      message:
        r.status === 'ended' ? 'The consultation is ended.' : 'Replied; the colleague takes the next round.',
      result: { consultationId: id, status: r.status },
    };
  },
};

const ConsultCloseP = z
  .object({
    id: z.uuid(),
    outcome: z.enum(['answer', 'decision', 'no_answer']),
    text: z.string().trim().min(3).max(2000),
    /** The outcome is something others need: it is written to the ledger with a link to the consultation. */
    share: z.coerce.boolean().optional(),
  })
  .strict();
type ConsultCloseP = z.infer<typeof ConsultCloseP>;

/**
 * Ada closes a group consultation she moderates with one outcome of her own (the group's last proposal, a decision, or no
 * answer). It changes nothing else: the outcome is advice, like every consultation outcome.
 */
const consultClose: ActionDef<ConsultCloseP> = {
  cls: 'consult.agent',
  schema: ConsultCloseP,
  undoable: false,
  describe: (p, pr) => `Close ${pr.subjectLabel} (${p.outcome})`,
  async prepare(env, p) {
    const c = await one(env.ctx.pool, 'SELECT * FROM consultations WHERE id=$1 AND org_id=$2', [
      p.id,
      env.orgId,
    ]);
    if (!c) return refuse(`consultation ${p.id} not found`);
    const base = {
      subjectKind: 'consultation',
      subjectId: c.id as string,
      subjectLabel: 'the group consultation',
      boundedBySubject: true,
    };
    if (c.kind !== 'group') return { ...base, refuse: 'only a group consultation is closed this way' };
    if (c.asker_agent_id !== env.agentId)
      return { ...base, refuse: 'only the one who opened the group closes it' };
    if (c.status === 'ended') return { ...base, refuse: `the consultation already ended (${c.outcome})` };
    return { ...base, data: { consultation: c } };
  },
  async execute(env, p, pr) {
    const id = pr.subjectId;
    const r = await withAppendTx(env.ctx.pool, (tx) =>
      endConsultation(
        env.ctx,
        tx,
        id,
        p.outcome,
        p.outcome === 'no_answer' ? 'asker_ended' : 'answered',
        `Closed by the moderator: ${p.text}`,
        undefined,
        { shared: !!p.share },
      ),
    );
    env.ctx.services.dispatcher.trigger();
    return {
      message: r.ended ? `The group consultation is closed (${p.outcome}).` : 'It had already ended.',
      result: { consultationId: id, outcome: p.outcome, ended: r.ended },
    };
  },
};

const ConsultDecideP = z.object({ id: z.uuid() }).strict();
type ConsultDecideP = z.infer<typeof ConsultDecideP>;

/**
 * Ada approves or refuses a group an agent asked for (docs/investigations/GWP-644-*.md 4.6). Only the first decision
 * counts: a late one (after the fallback or an earlier decision) is logged on the consultation and answered with
 * "already decided" as a result, not a refusal, so that log commits. Approval lets the group talk; it grants no right,
 * budget or permission, and every participant's consultation allowance is checked again.
 */
const consultDecide = (kind: 'approve' | 'refuse'): ActionDef<ConsultDecideP> => ({
  cls: 'consult.agent',
  schema: ConsultDecideP,
  undoable: false,
  describe: (_p, pr) => `${kind === 'approve' ? 'Approve' : 'Refuse'} ${pr.subjectLabel}`,
  async prepare(env, p) {
    const c = await one(env.ctx.pool, 'SELECT * FROM consultations WHERE id=$1 AND org_id=$2', [
      p.id,
      env.orgId,
    ]);
    if (!c) return refuse(`consultation ${p.id} not found`);
    const base = {
      subjectKind: 'consultation',
      subjectId: c.id as string,
      subjectLabel: 'the group an agent asked for',
      boundedBySubject: true,
    };
    if (!c.approval_status || c.asker_kind !== 'agent')
      return { ...base, refuse: 'only a group an agent asked for waits for your approval' };
    if (kind === 'refuse' && !(env.reason ?? '').trim())
      return { ...base, refuse: 'give the reason the asker gets (--reason "...")' };
    return { ...base, data: {} };
  },
  async execute(env, _p, pr) {
    const id = pr.subjectId;
    const r = await withAppendTx(env.ctx.pool, (tx) =>
      decideGroup(
        env.ctx,
        tx,
        id,
        kind === 'approve'
          ? { kind, by: env.agentId }
          : { kind, by: env.agentId, reason: (env.reason ?? '').trim() },
      ),
    );
    if (!r.applied) {
      if (r.problem)
        return {
          message: `Not ${kind === 'approve' ? 'approved' : 'refused'}: ${r.problem}. The group still waits; refuse it, or it falls back to the first colleague.`,
          result: { consultationId: id, applied: false, problem: r.problem },
        };
      const as =
        r.decidedAs === 'fallback'
          ? 'it already fell back to the first colleague'
          : `it was already ${r.decidedAs}`;
      return {
        message: `Consultation ${id} was already decided (${as}); nothing changed.`,
        result: { consultationId: id, applied: false, alreadyDecided: true, decidedAs: r.decidedAs },
      };
    }
    env.ctx.services.dispatcher.trigger();
    return {
      message:
        kind === 'approve'
          ? 'Approved: the group starts and ends with one outcome within its limits. This grants no right, budget or permission.'
          : 'Refused: the consultation ended and the asker gets your reason.',
      result: { consultationId: id, applied: true, status: r.status },
    };
  },
});

/**
 * Ada decides a requirement gap (GWP-114's "Finish anyway, or keep it open?") when the owner's switch "Finish without a
 * requirement" is hers (owner's Card 71, point 4). She may finish only a gap that needs a real device or whose check runs
 * elsewhere anyway, with a reason in her own words; a security criterion or a check that never ran needs a check run
 * (Card 69) first. The rules are the server's: text in a card or an agent's checklist can only make an item stricter.
 */
const finishWithGap: ActionDef<FinishWithGapParams> = {
  cls: 'card.finish_with_gap',
  schema: FinishWithGapParamsSchema,
  auditRefusals: true,
  undoable: false,
  describe: (p, pr) =>
    p.decision === 'finish' ? `Finish ${pr.subjectLabel} with a gap` : `Keep ${pr.subjectLabel} open`,
  async prepare(env, p) {
    const item = await one(
      env.ctx.pool,
      `SELECT * FROM desk_items WHERE id=$1 AND org_id=$2 AND kind='approval' AND subkind=$3`,
      [p.item, env.orgId, DESK_SUBKIND.requirementGap],
    );
    if (!item) return refuse(`requirement gap ${p.item} not found in this organization`);
    const card = await one(env.ctx.pool, 'SELECT * FROM cards WHERE id=$1 AND org_id=$2', [
      item.card_id,
      env.orgId,
    ]);
    const base: Prepared = {
      subjectKind: 'card',
      subjectId: (card?.id as string | undefined) ?? (item.id as string),
      subjectLabel: truncate(String(card?.ref ?? item.title), 80),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    if (!card || card.finalize_state !== 'awaiting_approval' || card.finalize_desk_item_id !== item.id)
      return { ...base, refuse: 'the card no longer waits on this decision' };
    const stored = env.ceo.storedPolicy ?? env.ceo.policy;
    const ada =
      involvementRoute(stored, 'approval', DESK_SUBKIND.requirementGap, { addresseeIsOwner: true }) === 'ada';
    const routed: Prepared = {
      ...base,
      deskMode: ada ? 'decide' : 'recommend',
      ...(ada ? {} : { ownerKeeps: 'finish_without' }),
      reservedKey: ada ? null : 'finalize_merge',
      involvement: { matter: 'finish_without', basis: switchBasis(stored, 'finish_without') },
    };
    if (p.decision === 'keep_open') return { ...routed, data: { item, gaps: [] } };
    const missing = gapListOf(item);
    // The list she read (or, without one, the list at her call, pinned into the stored params) is the list execute and
    // a later accept act on: resolveRequirementGapIn refuses another one under the item lock.
    const listKey = gapListKey(missing);
    if (p.listKey && p.listKey !== listKey) return { ...base, refuse: GAP_LIST_CHANGED };
    if (!p.listKey && env.acceptedFrom) return { ...base, refuse: GAP_LIST_UNCONFIRMED };
    const rule = gapFinishRefusal(missing, p.gaps);
    if (rule) return { ...base, refuse: rule };
    // A security item or a check that never ran: the recorded check run must exist, never skipped.
    const runs = new Map<string, CheckRunRecord>();
    // A run must finish after the list was last set: a rewrite raises the gap again.
    const raisedAt = await gapListedAt(env.ctx.pool, item);
    for (const g of p.gaps) {
      const m = missing[g.item - 1] as ChecklistItem;
      if (!gapNeedsCheckRun(m, g)) continue;
      const lookup = env.ctx.services.checkRuns;
      if (!lookup) return { ...base, refuse: CHECK_RUNS_UNAVAILABLE };
      const runId = g.checkRun as string;
      const run = await lookup.find(env.ctx.pool, env.orgId, runId);
      const bad = checkRunRefusal(run, {
        runId,
        cardId: card.id as string,
        raisedAt,
        headSha: (card.head_sha as string | null) ?? null,
      });
      if (bad) return { ...base, refuse: `item ${g.item}: ${bad}` };
      runs.set(runId, run as CheckRunRecord);
    }
    const gaps: GapDecision[] = [...p.gaps]
      .sort((a, b) => a.item - b.item)
      .map((g) => {
        const run = g.checkRun ? runs.get(g.checkRun) : undefined;
        return {
          reasonClass: g.reasonClass as GapReasonClass,
          reason: g.reason.trim(),
          neverRan: g.neverRan === true,
          checkRun: run ? { id: run.id, status: run.status } : null,
        };
      });
    return { ...routed, ...(p.listKey ? {} : { pinParams: { listKey } }), data: { item, gaps, listKey } };
  },
  async execute(env, p, pr) {
    const item = pr.data?.item as { id: string };
    const gaps = (pr.data?.gaps ?? []) as GapDecision[];
    const resolution = p.decision === 'finish' ? 'approved' : 'rejected';
    let ws: string | null = null;
    let closed = false;
    await withAppendTx(env.ctx.pool, async (tx) => {
      const locked = await one(tx, `SELECT * FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`, [
        item.id,
      ]);
      if (!locked) return;
      closed = true;
      const listKey = resolution === 'approved' ? ((pr.data?.listKey as string | undefined) ?? null) : null;
      // The owner who accepted her recommendation decides as the owner, with her gaps (as actions12 does).
      ws = await resolveRequirementGapIn(
        env.ctx,
        tx,
        env.owner,
        locked,
        resolution,
        p.note,
        listKey,
        env.acceptedFrom
          ? { kind: 'owner', gaps, recommendedBy: env.agentName }
          : { kind: 'ceo', agentId: env.agentId, agentName: env.agentName, gaps },
      );
      await env.ctx.store.append(
        [
          {
            streamId: streamId.desk(item.id),
            event: {
              type: 'DeskItemResolved',
              payload: {
                deskItemId: item.id,
                resolution,
                note: p.note,
                by: env.acceptedFrom ? { kind: 'user', userId: env.owner.id } : ceoBy(env),
              },
            },
            actor: userActor(env.owner.id),
            scope: itemScope(locked),
          },
        ],
        { tx },
      );
    });
    if (!closed)
      return { message: 'This decision was already taken.', result: { item: item.id, already_closed: true } };
    if (ws) await env.ctx.services.gateway.deliverPending(ws);
    env.ctx.services.dispatcher.trigger();
    return {
      message:
        p.decision === 'finish'
          ? `Finished ${pr.subjectLabel} with a gap.`
          : `Kept ${pr.subjectLabel} open; it is back in Build.`,
      result: { item: item.id, decision: p.decision, gaps },
    };
  },
};

export const ACTIONS14: Partial<Record<CeoActionName, ActionDef>> = {
  consult,
  'consult-reply': consultReply,
  'consult-close': consultClose,
  'consult-approve': consultDecide('approve'),
  'consult-refuse': consultDecide('refuse'),
  'finish-with-gap': finishWithGap,
};
