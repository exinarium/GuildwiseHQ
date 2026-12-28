import { randomUUID } from 'node:crypto';
import {
  type CeoRpc,
  ceoLimitText,
  DELEGATION,
  DELEGATION_FAILED,
  type DelegationRoute,
  type DelegationStatus,
  endOfEvent,
  involvementOf,
  isDelegationFailed,
  isRepairAction,
  maskSecrets,
  ownerMatterProblem,
  reroutesLeft,
  resultLine,
  routeLine,
  streamId,
  suggestRoutes,
} from '@aom/shared';
import { agentActor, orgScope } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import type { AppendInput, StoredEvent } from '../eventstore/types.ts';
import { ceoName } from '../push/ceo-name.ts';
import { recordDecisionIn } from './decision-memory.ts';
import { type CallOrigin, runAction } from './engine.ts';
import { notifyOwner } from './notify.ts';
import { loadCeo } from './state.ts';
import { createTask } from './tasks.ts';
import type { ActionEnv } from './types.ts';

type DelegateRpc = Extract<CeoRpc, { op: 'delegate' }>;

/** The events that can end a delegation (its target's terminal events). */
export const DELEGATION_END_EVENTS: ReadonlySet<string> = new Set([
  'DevOpsRequestCompleted',
  'DevOpsRequestCancelled',
  'ConsultationEnded',
  'CardFinalized',
  'CardCancelled',
]);

const ACTION_OF: Partial<Record<DelegationRoute, string>> = {
  devops: 'devops',
  consult: 'consult',
  card: 'intake',
};

export const delegationsOf = (db: Queryable, taskId: string): Promise<Row[]> =>
  rows(db, 'SELECT * FROM ceo_delegations WHERE task_id=$1 ORDER BY attempt', [taskId]);

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Who the route line names, from Ada's `--who` or the route's own facts. */
function whoOf(
  route: DelegationRoute,
  rpc: DelegateRpc,
  result: Record<string, unknown> | undefined,
): string {
  if (rpc.who) return rpc.who;
  const p = rpc.params;
  switch (route) {
    case 'devops':
      return str(result?.workstation) ? `DevOps on ${result?.workstation}` : 'DevOps';
    case 'consult': {
      const a = Array.isArray(p.agent) ? p.agent.join(', ') : (str(p.agent) ?? 'a colleague');
      return `${a} (advice)`;
    }
    case 'card':
      return 'the BA';
    case 'repair':
      return `a repair: ${str(p.action) ?? 'fix'}`;
    case 'owner':
      return str((p.matter as Record<string, unknown> | undefined)?.kind) ?? 'owner';
    default:
      return 'I';
  }
}

function targetOf(
  route: DelegationRoute,
  result: Record<string, unknown> | undefined,
): { kind: 'devops' | 'consultation' | 'card'; id: string } | undefined {
  if (route === 'devops' && str(result?.requestId)) return { kind: 'devops', id: String(result?.requestId) };
  if (route === 'consult' && str(result?.consultationId))
    return { kind: 'consultation', id: String(result?.consultationId) };
  if (route === 'card') {
    const id = str(result?.cardId) ?? str((result?.cards as Array<{ id?: string }> | undefined)?.[0]?.id);
    if (id) return { kind: 'card', id };
  }
  return undefined;
}

function deadlineOf(
  route: DelegationRoute,
  result: Record<string, unknown> | undefined,
  now: Date,
): Date | undefined {
  const min = (m: number) => new Date(now.getTime() + m * 60_000);
  if (route === 'devops') return min(DELEGATION.deadlineMinutes.devops);
  if (route === 'consult') {
    const at = str(result?.deadlineAt) ? new Date(String(result?.deadlineAt)) : undefined;
    return at && !Number.isNaN(at.getTime())
      ? new Date(at.getTime() + DELEGATION.deadlineMinutes.consultGrace * 60_000)
      : min(DELEGATION.deadlineMinutes.consultDefault);
  }
  return undefined;
}

/** A line in the task's thread as Ada's own message; outside text only in `data.result`, never in the body. */
function threadLine(
  orgId: string,
  agentId: string,
  threadId: string,
  body: string,
  delegation: Record<string, unknown>,
  extra: { result?: string | undefined; untrusted?: boolean | undefined } = {},
): AppendInput {
  return {
    streamId: streamId.thread(threadId),
    event: {
      type: 'ThreadMessagePosted',
      payload: {
        threadId,
        messageId: randomUUID(),
        authorKind: 'agent',
        authorAgentId: agentId,
        kind: 'chat',
        body,
        data: {
          delegation,
          ...(extra.result ? { result: extra.result, untrusted: extra.untrusted === true } : {}),
        },
      },
    },
    actor: agentActor(agentId),
    scope: orgScope(orgId),
  };
}

async function threadOf(db: Queryable, orgId: string, task: Row): Promise<string | undefined> {
  if (task.thread_id) return String(task.thread_id);
  const s = await one(db, 'SELECT chat_thread_id FROM ceo_settings WHERE org_id=$1', [orgId]);
  return s?.chat_thread_id ? String(s.chat_thread_id) : undefined;
}

/**
 * `aom ceo delegate`: Ada picks who does an owner's request. Every route acts through `runAction` (policy, limits, audit),
 * so delegating never widens what she may do; the server only adds the record, the watch, the one-line route and the
 * re-route limit.
 */
export async function delegate(
  env: ActionEnv,
  origin: CallOrigin,
  rpc: DelegateRpc,
): Promise<{ status: string; message: string; [k: string]: unknown }> {
  const { ctx, orgId } = env;
  const ceo = env.ceo;
  // 1. The task: an open one of this org, or a new one from the owner's chat.
  let task: Row | undefined;
  if (rpc.task) {
    task = await one(ctx.pool, 'SELECT * FROM ceo_tasks WHERE id=$1 AND org_id=$2', [rpc.task, orgId]);
    if (!task) return { status: 'refused', message: 'no such task' };
    if (['done', 'failed', 'cancelled'].includes(String(task.status)))
      return { status: 'refused', message: `the task is ${task.status}: open a new one for new work` };
  } else if (!rpc.title)
    return { status: 'refused', message: 'give --task <id> or --title for a new request' };
  else if (!origin.chatThreadId || origin.untrusted || origin.kind === 'order')
    return {
      status: 'refused',
      message: "a new request is opened from the owner's chat; in a wake, continue an open one with --task",
    };
  const attempts = task ? await delegationsOf(ctx.pool, String(task.id)) : [];
  const limit = (ceo.storedPolicy ?? ceo.policy).limits.maxReroutesPerTask;

  // 2. The route's own rules.
  const route = rpc.route;
  const p = rpc.params;
  if (route === 'repair' && !isRepairAction(String(p.action ?? '')))
    return {
      status: 'refused',
      message: `'${String(p.action ?? '')}' is not a repair; a repair is one of the board's mechanical fixes`,
    };
  if (route === 'owner') {
    const problem = ownerMatterProblem(
      p.matter as { kind?: string; key?: string } | undefined,
      ceo.effectivePolicy,
    );
    if (problem) return { status: 'refused', message: problem };
    if (!str(p.question)) return { status: 'refused', message: 'an owner question needs --question' };
  }
  if (route === 'consult' && !p.agent)
    return { status: 'refused', message: 'a consultation names the colleague: --agent <name>' };
  if (route === 'self' && !str(p.result))
    return { status: 'refused', message: 'say what you found or did: --result "<text>"' };
  if (
    route !== 'owner' &&
    reroutesLeft(
      attempts.map((a) => ({ route: a.route as DelegationRoute })),
      limit,
    ) <= 0
  )
    return {
      status: 'refused',
      message: `no re-routes left (${ceoLimitText('maxReroutesPerTask', limit)}); the server already reported to the owner`,
    };

  if (rpc.dryRun) {
    const devops = await one(
      ctx.pool,
      `SELECT 1 FROM agents WHERE org_id=$1 AND role_key='devops' AND status='active' LIMIT 1`,
      [orgId],
    );
    return {
      status: 'dry_run',
      message: 'Nothing was done.',
      suggestions: suggestRoutes(rpc.request ?? String(task?.request ?? rpc.title ?? ''), {
        devopsReachable: !!devops,
        consultAvailable: true,
        inWake: origin.kind === 'wake',
        tried: attempts.map((a) => ({ route: a.route, status: a.status })),
      }),
    };
  }

  // 3. The underlying action, through the policy.
  const taskId = task ? String(task.id) : randomUUID();
  const attempt = attempts.length + 1;
  let status: DelegationStatus = 'active';
  let actionId: string | undefined;
  let result: Record<string, unknown> | undefined;
  let message = '';
  const actionName = route === 'repair' ? String(p.action) : ACTION_OF[route];
  if (actionName) {
    const actionParams =
      route === 'repair'
        ? ((p.params as Record<string, unknown> | undefined) ?? {})
        : (p as Record<string, unknown>);
    const r = await runAction(
      env,
      {
        op: 'act',
        action: actionName as never,
        params: actionParams,
        reason: rpc.reason,
        confidence: rpc.confidence,
        evidence: [...rpc.evidence, `task:${taskId}`].slice(0, 20),
        key: `delegate:${taskId}:${attempt}`,
        dryRun: false,
      },
      origin,
    );
    result = (r.result ?? undefined) as Record<string, unknown> | undefined;
    message = r.message;
    // A refusal (also the consult action's quiet "Not opened") starts nothing and spends no attempt.
    if (r.status === 'refused' || r.status === 'duplicate' || (r.status === 'executed' && result?.refused))
      return { status: 'refused', message: r.message };
    actionId = r.actionId;
    if (r.status === 'recommended') status = 'waiting_owner';
    else if (route === 'repair') status = 'done';
  } else if (route === 'self') status = 'done';
  else if (route === 'owner') status = 'waiting_owner';

  // 4. Open the task (new request), end the active attempt, start this one, record the decision: one transaction.
  const now = ctx.clock.now();
  const who = whoOf(route, rpc, result);
  const target = targetOf(route, result);
  const deadline = status === 'active' ? deadlineOf(route, result, now) : undefined;
  if (!task) {
    await createTask(ctx, orgId, {
      id: taskId,
      title: rpc.title as string,
      request: rpc.request,
      threadId: origin.chatThreadId,
      by: { kind: 'ceo', agentId: env.agentId },
    });
    task = await one(ctx.pool, 'SELECT * FROM ceo_tasks WHERE id=$1', [taskId]);
  }
  if (!task) return { status: 'refused', message: 'the task could not be opened' };
  const realTaskId = String(task.id);
  const threadId = await threadOf(ctx.pool, orgId, task);
  const prev = attempts.at(-1);
  const delegationId = randomUUID();
  const line = routeLine({
    route,
    who,
    why: route === 'owner' ? (str(p.question) ?? rpc.why) : rpc.why,
    attempt,
    maxAttempts: limit + 1,
    previous: prev ? { route: prev.route, who: prev.who, status: prev.status } : undefined,
  });
  const watch = [...((task.watch as Array<{ kind: string; id: string }>) ?? [])];
  if (target && !watch.some((w) => w.id === target.id)) watch.push(target);
  const delegationData = {
    id: delegationId,
    taskId: realTaskId,
    attempt,
    route,
    who,
    status,
    ...(target ? { target } : {}),
  };
  const events: AppendInput[] = [];
  if (prev && (prev.status === 'active' || prev.status === 'waiting_owner'))
    events.push(
      endedEvent(orgId, env.agentId, prev, prev.route === 'owner' ? 'done' : 'cancelled', 'rerouted'),
    );
  events.push({
    streamId: streamId.ceoTask(realTaskId),
    event: {
      type: 'CeoDelegationStarted',
      payload: {
        delegationId,
        taskId: realTaskId,
        orgId,
        attempt,
        route,
        who: who.slice(0, 120),
        why: rpc.why,
        reason: rpc.reason,
        status,
        ...(target
          ? { target }
          : route === 'repair' && actionId
            ? { target: { kind: 'action', id: actionId } }
            : {}),
        ...(actionId ? { actionId } : {}),
        ...(deadline ? { deadlineAt: deadline.toISOString() } : {}),
        ...(threadId ? { threadId } : {}),
        by: 'ceo',
      },
    },
    actor: agentActor(env.agentId),
    scope: orgScope(orgId),
  });
  if (status !== 'active' && status !== 'waiting_owner')
    events.push(
      endedEvent(
        orgId,
        env.agentId,
        { id: delegationId, task_id: realTaskId },
        status,
        route === 'self' ? 'self' : 'event',
        {
          result:
            route === 'self' ? maskSecrets(String(p.result)).slice(0, DELEGATION.resultMaxChars) : undefined,
        },
      ),
    );
  events.push({
    streamId: streamId.ceoTask(realTaskId),
    event: {
      type: 'CeoTaskUpdated',
      payload: {
        taskId: realTaskId,
        orgId,
        status: status === 'waiting_owner' ? 'waiting_owner' : 'in_progress',
        watch: watch as never,
        by: 'ceo',
      },
    },
    actor: agentActor(env.agentId),
    scope: orgScope(orgId),
  });
  if (threadId) events.push(threadLine(orgId, env.agentId, threadId, line, delegationData));
  await withAppendTx(ctx.pool, async (tx) => {
    await ctx.store.append(events, { tx });
    // A route is Ada's choice, also in the owner's own turn: the owner asked for the work, not for the route.
    await recordDecisionIn(ctx, tx, {
      orgId,
      ceoAgentId: env.agentId,
      cls: 'delegation',
      what: line,
      reason: `${rpc.why}. ${rpc.reason}`,
      subjectKind: 'task',
      subjectId: realTaskId,
      subjectLabel: String(task?.title ?? ''),
      situation: `delegation|task:${realTaskId}`,
      refs: [realTaskId, ...(target ? [target.id] : [])],
      level: involvementOf(ceo.storedPolicy ?? ceo.policy).level,
      sourceRef: `delegation:${delegationId}`,
    });
  });
  return {
    status: status === 'waiting_owner' ? 'recommended' : 'executed',
    message: `${line}${message ? `\n${message}` : ''}`,
    taskId: realTaskId,
    delegationId,
    attempt,
    reroutesLeft: reroutesLeft(
      [...attempts.map((a) => ({ route: a.route as DelegationRoute })), { route }],
      limit,
    ),
  };
}

function endedEvent(
  orgId: string,
  agentId: string | null,
  d: Row | { id: string; task_id: string },
  status: DelegationStatus,
  cause: string,
  extra: { result?: string | undefined; untrusted?: boolean | undefined } = {},
): AppendInput {
  return {
    streamId: streamId.ceoTask(String(d.task_id)),
    event: {
      type: 'CeoDelegationEnded',
      payload: {
        delegationId: String(d.id),
        taskId: String(d.task_id),
        orgId,
        status,
        cause,
        ...(extra.result ? { result: extra.result } : {}),
        ...(extra.untrusted ? { untrusted: true } : {}),
      },
    },
    actor: agentId ? agentActor(agentId) : { kind: 'system', id: null },
    scope: orgScope(orgId),
  } as AppendInput;
}

export interface DelegationEnd {
  delegation: Row;
  status: DelegationStatus;
  cause: string;
  failed: boolean;
  /** No re-route left: the server reported to the owner; Ada is not woken to try again. */
  exhausted: boolean;
  /** Found by the stall sweep: the route failed earlier and Ada has not picked the next one yet. */
  stalled?: boolean | undefined;
}

/**
 * A target's event ends its delegation: the end is recorded, the result line posted, and at the re-route limit the owner
 * is told. Runs before the "what the CEO caused does not wake it" filter, so a delegation also ends when Ada ended its
 * target herself (that is `cancelled`, never a failure).
 */
export async function endDelegationOnEvent(
  ctx: Ctx,
  orgId: string,
  ceoAgentId: string | null,
  e: StoredEvent,
  resultText?: string,
): Promise<DelegationEnd | null> {
  const type = e.event.type;
  if (!DELEGATION_END_EVENTS.has(type)) return null;
  const p = (e.event as { payload: Record<string, unknown> }).payload;
  const id = str(p.requestId) ?? str(p.consultationId) ?? str(p.cardId);
  if (!id) return null;
  const d = await one(
    ctx.pool,
    `SELECT * FROM ceo_delegations WHERE org_id=$1 AND target_id=$2 AND status IN ('active','waiting_owner')
      ORDER BY started_at DESC LIMIT 1`,
    [orgId, id],
  );
  if (!d) return null;
  const selfCaused =
    (e.actor.kind === 'agent' && e.actor.id === ceoAgentId) ||
    (!!e.causationId && !!(await one(ctx.pool, 'SELECT 1 FROM ceo_actions WHERE id=$1', [e.causationId])));
  let end = endOfEvent(type, p);
  if (!end) {
    // A split card: the children replace it. Ada is told (card_split / task_follow_up) and delegates them on.
    if (type === 'CardCancelled' && p.cause === 'split') end = { status: 'cancelled', cause: 'split' };
    else return null;
  }
  if (type === 'DevOpsRequestCancelled' && selfCaused)
    end = { status: 'cancelled', cause: 'cancelled_by_ada' };
  const text =
    resultText ??
    (type === 'DevOpsRequestCompleted' && typeof p.summary === 'string' ? p.summary : undefined);
  return finishDelegation(ctx, orgId, ceoAgentId, d, end.status, end.cause, text);
}

/** Ends one delegation (event, deadline): the end event, the result line, and the owner report at the limit. */
export async function finishDelegation(
  ctx: Ctx,
  orgId: string,
  ceoAgentId: string | null,
  d: Row,
  status: DelegationStatus,
  cause: string,
  outsideText?: string,
): Promise<DelegationEnd> {
  const task = await one(ctx.pool, 'SELECT * FROM ceo_tasks WHERE id=$1', [d.task_id]);
  const threadId = d.thread_id
    ? String(d.thread_id)
    : task
      ? await threadOf(ctx.pool, orgId, task)
      : undefined;
  const result = outsideText ? maskSecrets(outsideText).slice(0, DELEGATION.resultMaxChars) : undefined;
  const failed = isDelegationFailed(status);
  const ceo = await loadCeo(ctx.pool, orgId);
  const limit = ceo ? (ceo.storedPolicy ?? ceo.policy).limits.maxReroutesPerTask : 2;
  const attempts = await delegationsOf(ctx.pool, String(d.task_id));
  const exhausted =
    failed &&
    reroutesLeft(
      attempts.map((a) => ({ route: a.route as DelegationRoute })),
      limit,
    ) <= 0;
  const events: AppendInput[] = [
    endedEvent(orgId, null, d, status, cause, { result, untrusted: result ? true : undefined }),
  ];
  const data = {
    id: String(d.id),
    taskId: String(d.task_id),
    attempt: d.attempt,
    route: d.route,
    who: d.who,
    status,
  };
  if (threadId && ceoAgentId)
    events.push(
      threadLine(
        orgId,
        ceoAgentId,
        threadId,
        resultLine({ route: d.route, who: d.who, status, cause }),
        data,
        {
          result,
          untrusted: true,
        },
      ),
    );
  if (exhausted && task)
    events.push(
      ...ownerReportEvents(orgId, ceoAgentId, threadId, d, attempts, cause, { ...data, exhausted: true }),
    );
  await ctx.store.append(events);
  if (exhausted && task) await notifyOwnerNotSolved(ctx, orgId, task, attempts.length, 'exhausted');
  return { delegation: d, status, cause, failed, exhausted };
}

/** The owner report when Ada cannot go on by herself: one line in the thread and the task waits for the owner. */
function ownerReportEvents(
  orgId: string,
  ceoAgentId: string | null,
  threadId: string | undefined,
  d: Row,
  attempts: Row[],
  cause: string,
  data: Record<string, unknown>,
): AppendInput[] {
  const events: AppendInput[] = [];
  const tried = attempts.map((a) => String(a.who)).join(', ');
  if (threadId && ceoAgentId)
    events.push(
      threadLine(
        orgId,
        ceoAgentId,
        threadId,
        `? I tried ${tried}; none of them solved it (${cause.replace(/_/g, ' ')}). Tell me how you want to go on.`.slice(
          0,
          DELEGATION.lineMaxChars,
        ),
        data,
      ),
    );
  events.push({
    streamId: streamId.ceoTask(String(d.task_id)),
    event: {
      type: 'CeoTaskUpdated',
      payload: { taskId: String(d.task_id), orgId, status: 'waiting_owner', by: 'system' },
    },
    actor: { kind: 'system', id: null },
    scope: orgScope(orgId),
  } as AppendInput);
  return events;
}

const notifyOwnerNotSolved = async (
  ctx: Ctx,
  orgId: string,
  task: Row,
  tried: number,
  why: 'exhausted' | 'stalled',
): Promise<unknown> =>
  notifyOwner(ctx, orgId, {
    kind: 'needs_you',
    title: `Not solved: ${String(task.title).slice(0, 150)}`,
    text: `${await ceoName(ctx.pool, orgId)} tried ${tried} way(s) to handle "${task.title}" and none of them solved it. Say how to go on.`,
    taskId: String(task.id),
    subject: `task:${task.id}`,
    once: { key: `task:${task.id}:${why}`, state: '1' },
  });

/** The wake that asks Ada to pick the next route after a failed one (re-routes left). */
export async function delegationFailedDetail(
  db: Queryable,
  end: DelegationEnd,
): Promise<{
  taskId: string;
  delegationId: string;
  title: string;
  tried: unknown[];
  suggestions: unknown[];
}> {
  const taskId = String(end.delegation.task_id);
  const task = await one(db, 'SELECT title, request FROM ceo_tasks WHERE id=$1', [taskId]);
  const attempts = await delegationsOf(db, taskId);
  const tried = attempts.map((a) => ({
    route: a.route,
    who: a.who,
    status: a.id === end.delegation.id ? end.status : a.status,
    cause: a.cause ?? undefined,
  }));
  return {
    taskId,
    delegationId: String(end.delegation.id),
    title: String(task?.title ?? ''),
    tried,
    suggestions: suggestRoutes(String(task?.request || task?.title || ''), {
      devopsReachable: true,
      consultAvailable: true,
      inWake: true,
      tried: tried.map((t) => ({ route: t.route, status: t.status })),
    }),
  };
}

/**
 * Deadlines: an active route past its deadline ends `timed_out` (a DevOps request that waits for the owner's approval
 * waits for the owner instead; one that already ended ends from the request). Then the stalls (see `stallSweep`).
 * Called from the operator step for each org, outside the involvement gate: the owner asked for this work.
 */
export async function delegationSweep(
  ctx: Ctx,
  orgId: string,
  ceoAgentId: string | null,
  now: Date,
): Promise<DelegationEnd[]> {
  const due = await rows(
    ctx.pool,
    `SELECT * FROM ceo_delegations WHERE org_id=$1 AND status='active' AND deadline_at IS NOT NULL AND deadline_at < $2`,
    [orgId, now],
  );
  const ended: DelegationEnd[] = [];
  for (const d of due) {
    if (d.target_kind === 'devops') {
      const r = await one(ctx.pool, 'SELECT status, result_summary FROM devops_requests WHERE id=$1', [
        d.target_id,
      ]);
      if (r?.status === 'needs_approval') {
        await ctx.store.append([endedEvent(orgId, null, d, 'waiting_owner', 'policy')]);
        continue;
      }
      // A request that already ended (its event was missed): end the route from the request, not as a time-out.
      const end =
        r?.status === 'cancelled'
          ? endOfEvent('DevOpsRequestCancelled', {})
          : r?.status === 'done' || r?.status === 'failed'
            ? endOfEvent('DevOpsRequestCompleted', { status: r.status })
            : null;
      if (end) {
        const text = typeof r?.result_summary === 'string' ? r.result_summary : undefined;
        ended.push(await finishDelegation(ctx, orgId, ceoAgentId, d, end.status, end.cause, text));
        continue;
      }
    }
    ended.push(await finishDelegation(ctx, orgId, ceoAgentId, d, 'timed_out', 'deadline'));
  }
  ended.push(...(await stallSweep(ctx, orgId, ceoAgentId, now)));
  return ended;
}

/** The wake dedupe key of a delegation (its failure wake and its stall wake). */
export const delegationWakeKey = (delegationId: string): string => `delegation:${delegationId}`;

/**
 * Stalls: a failed route, the newest on a still open task, with no newer attempt after `DELEGATION.stallMinutes`. The
 * first stall wakes Ada once more (returned with `stalled`); a second stall reports to the owner, as at the limit.
 */
async function stallSweep(
  ctx: Ctx,
  orgId: string,
  ceoAgentId: string | null,
  now: Date,
): Promise<DelegationEnd[]> {
  const stallMs = DELEGATION.stallMinutes * 60_000;
  const before = new Date(now.getTime() - stallMs);
  const stalled = await rows(
    ctx.pool,
    `SELECT d.* FROM ceo_delegations d JOIN ceo_tasks t ON t.id = d.task_id
      WHERE d.org_id=$1 AND d.status = ANY($2) AND d.ended_at < $3
        AND t.status IN ('open','in_progress','waiting_work')
        AND NOT EXISTS (SELECT 1 FROM ceo_delegations n WHERE n.task_id = d.task_id AND n.attempt > d.attempt)`,
    [orgId, [...DELEGATION_FAILED], before],
  );
  const out: DelegationEnd[] = [];
  for (const d of stalled) {
    const woken = await one(
      ctx.pool,
      `SELECT created_at FROM ceo_wakes WHERE org_id=$1 AND dedupe_key=$2 AND dedupe_state='stall'
        ORDER BY created_at DESC LIMIT 1`,
      [orgId, delegationWakeKey(String(d.id))],
    );
    const end: DelegationEnd = {
      delegation: d,
      status: d.status as DelegationStatus,
      cause: String(d.cause ?? 'stalled'),
      failed: true,
      exhausted: false,
      stalled: true,
    };
    if (!woken) {
      out.push(end);
      continue;
    }
    if (new Date(String(woken.created_at)).getTime() > before.getTime()) continue;
    // Second stall: Ada was woken again and still picked no route. The owner decides now.
    const task = await one(ctx.pool, 'SELECT * FROM ceo_tasks WHERE id=$1', [d.task_id]);
    if (!task) continue;
    const attempts = await delegationsOf(ctx.pool, String(d.task_id));
    const threadId = d.thread_id ? String(d.thread_id) : await threadOf(ctx.pool, orgId, task);
    await ctx.store.append(
      ownerReportEvents(orgId, ceoAgentId, threadId, d, attempts, 'stalled', {
        id: String(d.id),
        taskId: String(d.task_id),
        attempt: d.attempt,
        route: d.route,
        who: d.who,
        status: d.status,
        stalled: true,
      }),
    );
    await notifyOwnerNotSolved(ctx, orgId, task, attempts.length, 'stalled');
  }
  return out;
}
