import {
  type Actor,
  DESK_SUBKIND,
  DEVOPS_TOPICS,
  type DeskOption,
  ENV_OPTION_DEVOPS,
  ENV_OPTION_FIXED,
  type EnvironmentProblem,
  environmentProblemOf,
  type QuestionTopic,
  type ShiftReport,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { devopsQueueSentence } from '../dispatcher/devops.ts';
import { conflict } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { platformDevopsGuard } from '../platform-team/devops-guard.ts';
import { agentActor, cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';
import { createDevOpsRequestIn, devopsAgentOn, releaseSwitchItem, threadMessage } from './devops.ts';
import { failDevopsRequestEvents } from './devops-retire.ts';
import { releaseClaimEvents } from './shifts.ts';

type QuestionReport = Extract<ShiftReport, { kind: 'question' }>;

/** An answer to an environment problem is reused for this long before the same problem raises a new question. */
export const ENV_ANSWER_WINDOW_HOURS = 24;

export interface EnvGate {
  state: 'open' | 'answered';
  deskItemId: string;
  title: string;
  answer?: string;
  answeredAt?: Date;
  repeatCount?: number;
}

/**
 * An open or recently answered environment question for this problem, else undefined. An answer that sent the problem
 * to DevOps does not count as answered (the request is the work in progress).
 */
export async function environmentProblemGate(
  db: Queryable,
  orgId: string,
  problemKey: string,
  now: Date,
): Promise<EnvGate | undefined> {
  const open = await one(
    db,
    `SELECT id, title FROM desk_items
      WHERE org_id=$1 AND subject_key=$2 AND subkind=$3 AND status='open' ORDER BY created_at, id LIMIT 1`,
    [orgId, problemKey, DESK_SUBKIND.environmentProblem],
  );
  if (open) return { state: 'open', deskItemId: open.id, title: open.title };
  const since = new Date(now.getTime() - ENV_ANSWER_WINDOW_HOURS * 3_600_000);
  const done = await one(
    db,
    `SELECT id, title, answer, answered_at, repeat_count FROM desk_items
      WHERE org_id=$1 AND subject_key=$2 AND subkind=$3 AND status='answered'
        AND answer_option IS DISTINCT FROM $5 AND answered_at > $4
      ORDER BY answered_at DESC LIMIT 1`,
    [orgId, problemKey, DESK_SUBKIND.environmentProblem, since, ENV_OPTION_DEVOPS],
  );
  if (!done) return undefined;
  return {
    state: 'answered',
    deskItemId: done.id,
    title: done.title,
    answer: String(done.answer ?? ''),
    answeredAt: done.answered_at,
    repeatCount: Number(done.repeat_count ?? 1),
  };
}

/** The sentence a refused request or action gets back. */
export function environmentGateRefusal(g: EnvGate): string {
  return g.state === 'open'
    ? `The owner has an open question about this environment problem (${g.deskItemId.slice(0, 8)}). It is not sent to DevOps by itself: answering "Let DevOps fix it" there sends it.`
    : `The owner already answered this environment problem: "${(g.answer ?? '').slice(0, 500)}". Re-run with that answer; no DevOps request was made.`;
}

/** The problem a free text is about on this workstation, when it names a target and a failure. */
export const problemOfText = (text: string, workstationId: string): EnvironmentProblem | null =>
  environmentProblemOf(text, workstationId);

/** What `raiseQuestion` needs to raise an environment question as a Desk item for the owner. */
export interface EnvQuestionPlan {
  problem: EnvironmentProblem | null;
  /** The extra options of the question (fixed ids). */
  options: DeskOption[];
  /** An open question about the same problem: the new one is merged into it. */
  duplicate?: { id: string; title: string };
  /** Set when this card was already given the answer to an earlier question about it. */
  recurrenceOf?: { id: string; answer: string };
  workstationId: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * An environment question of an agent (`--topic environment|sandbox|tooling|tests`, or a text that names a target and a
 * failure). It never files a DevOps request: it is one Desk question for the owner per problem. Undefined: not an
 * environment question. `result`: answered here (the owner's recent answer is returned, nothing new is raised).
 * `plan`: raise the question with these additions.
 */
export async function environmentQuestion(
  ctx: Ctx,
  tx: Tx,
  shift: Row,
  card: Row,
  agent: Row,
  report: QuestionReport,
): Promise<
  | { result: { accepted: boolean; message: string; continueShift?: boolean } }
  | { plan: EnvQuestionPlan }
  | undefined
> {
  const topic = report.topic as QuestionTopic | undefined;
  const inTopic = Boolean(topic && DEVOPS_TOPICS.includes(topic));
  const wsId = String(shift.workstation_id);
  // An explicit non-environment topic (design, requirements, code...) is never reclassified from its text.
  const problem =
    topic && !inTopic ? null : environmentProblemOf(`${report.text}\n${report.doing ?? ''}`, wsId);
  if (!inTopic && !problem) return undefined;
  const options: DeskOption[] = [{ id: ENV_OPTION_FIXED, label: 'It is fixed: re-run' }];
  // GWP-596: on the platform project DevOps is offered too, unless the question touches the platform guard.
  const guarded = await platformDevopsGuard(
    tx,
    { projectId: card.project_id },
    `${report.text}\n${report.doing ?? ''}`,
  );
  const devops = !guarded && (await devopsAgentOn(tx, wsId, card.org_id, { strict: true }));
  if (devops) options.push({ id: ENV_OPTION_DEVOPS, label: 'Let DevOps fix it' });
  const plan: EnvQuestionPlan = { problem, options, workstationId: wsId };
  if (!problem) return { plan };

  const gate = await environmentProblemGate(tx, card.org_id, problem.key, ctx.clock.now());
  if (gate?.state === 'open') {
    plan.duplicate = { id: gate.deskItemId, title: gate.title };
    return { plan };
  }
  if (gate?.state === 'answered') {
    const given = await one(
      tx,
      `SELECT 1 AS ok FROM thread_messages WHERE thread_id=$1 AND data->>'envAnswerOf' = $2 LIMIT 1`,
      [card.id, gate.deskItemId],
    );
    if (given) {
      plan.recurrenceOf = { id: gate.deskItemId, answer: gate.answer ?? '' };
      return { plan };
    }
    const events: AppendInput[] = [
      {
        streamId: streamId.desk(gate.deskItemId),
        event: {
          type: 'DeskItemRepeated',
          payload: { deskItemId: gate.deskItemId, count: (gate.repeatCount ?? 1) + 1 },
        },
        actor: agentActor(agent.id),
        scope: projectScope(card.org_id, card.project_id),
      },
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `${agent.name} asked about an environment problem the owner already answered: "${clip(gate.answer ?? '', 500)}". Nothing was asked again; ${card.ref} re-runs with that answer.`,
        { envAnswerOf: gate.deskItemId, deskItemId: gate.deskItemId },
      ),
    ];
    const message = `The owner already answered this problem${gate.answeredAt ? ` (${gate.answeredAt.toISOString()})` : ''}: "${clip(gate.answer ?? '', 1000)}". Nothing was asked again and no DevOps request was made. Re-run with that answer; if it still fails after the answer, ask again and the owner sees it as still failing.${report.blocking ? ' Finish now; do not make further changes.' : ''}`;
    if (report.blocking)
      await ctx.store.append(await releaseClaimEvents(tx, card, 'question', null, null, events), { tx });
    else await ctx.store.append(events, { tx });
    return { result: { accepted: true, message } };
  }
  return { plan };
}

/**
 * After an environment question is answered by a person. "Let DevOps fix it" files one request for the problem and parks
 * the cards the question held on it. Any other answer withdraws the queued requests for the same problem and tells the
 * running ones; the cards already return to the queue with the answer.
 */
export async function environmentQuestionAnswered(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  optionId: string | undefined,
  answer: string,
  by: { user: { id: string; displayName: string }; actor: Actor; agent?: { id: string; name: string } },
  unblockedCardIds: string[],
): Promise<void> {
  if (item.subkind !== DESK_SUBKIND.environmentProblem) return;
  // Ada's own answer files the request as hers (origin ceo); the owner's path is unchanged.
  const who = by.agent ? by.agent.name : 'The owner';
  const key = (item.subject_key as string | null) ?? undefined;
  const data = (item.data ?? {}) as { workstationId?: string; target?: string };
  if (optionId === ENV_OPTION_DEVOPS) {
    if (!data.workstationId) throw conflict('no_workstation', 'this question names no workstation');
    const summary =
      `${item.title}${item.doing ? `\nWhat it was doing: ${item.doing}` : ''}${(item.data as { postMerge?: unknown } | null)?.postMerge && item.body ? `\n${String(item.body).slice(0, 4000)}` : ''}\n${by.agent ? by.agent.name : 'Owner'}: ${answer}`.slice(
        0,
        19000,
      );
    // GWP-596: Ada's answer on a platform card is held to the platform guard; a person's answer is not.
    if (by.agent && item.card_id) {
      const card = await one(tx, 'SELECT project_id FROM cards WHERE id=$1', [item.card_id]);
      const guard = await platformDevopsGuard(tx, { projectId: card?.project_id }, summary);
      if (guard) throw conflict('platform_guard', guard.message);
    }
    let requestId: string;
    try {
      ({ requestId } = await createDevOpsRequestIn(ctx, tx, {
        workstationId: data.workstationId,
        orgId: item.org_id,
        strictOrg: true,
        summary,
        requestedBy: by.agent
          ? { kind: 'agent', id: by.agent.id, name: by.agent.name }
          : { kind: 'user', id: by.user.id, name: by.user.displayName },
        ...(by.agent ? { origin: 'ceo' as const } : {}),
        ...(item.card_id ? { cardId: item.card_id } : {}),
        context: { deskItemId: item.id },
        ...(key ? { problemKey: key } : {}),
      }));
    } catch (err) {
      if ((err as { code?: string }).code === 'no_devops_agent')
        throw conflict(
          'no_devops_agent',
          'this workstation has no DevOps engineer: answer with what you did instead',
        );
      throw err;
    }
    const problem = item.topic === 'sandbox' || item.topic === 'tooling' ? item.topic : 'app_not_deployed';
    const events: AppendInput[] = [];
    for (const cardId of unblockedCardIds) {
      const c = await one(tx, 'SELECT * FROM cards WHERE id=$1', [cardId]);
      if (!c) continue;
      events.push(
        {
          streamId: streamId.card(cardId),
          event: {
            type: 'TestEnvironmentParked',
            payload: { cardId, requestId, problem, detail: String(item.title).slice(0, 300) },
          },
          actor: SYSTEM_ACTOR,
          scope: projectScope(c.org_id, c.project_id),
        },
        cardMessage(
          c,
          { kind: 'system' },
          'system',
          `${who} sent the environment problem to DevOps; ${c.ref} is parked until the request completes.${await devopsQueueSentence(tx, requestId, { asWaited: true, now: ctx.clock.now(), runners: ctx.services.runners })}`,
          { requestId, problem },
        ),
      );
    }
    if (events.length) await ctx.store.append(events, { tx });
    return;
  }
  if (!key) return;
  const requests = await rows(
    tx,
    `SELECT * FROM devops_requests WHERE org_id=$1 AND problem_key=$2 AND status IN ('queued','needs_approval','running')`,
    [item.org_id, key],
  );
  if (!requests.length) return;
  const withdraw = requests.filter((r) => r.status !== 'running');
  const running = requests.filter((r) => r.status === 'running');
  const events: AppendInput[] = [
    ...failDevopsRequestEvents(
      withdraw,
      `Withdrawn: the owner answered the environment question ${String(item.id).slice(0, 8)}: "${clip(answer, 300)}"`,
      'The owner answered that the problem is fixed.',
      { keepSwitchItems: true },
    ),
    ...running.map((r) =>
      threadMessage(
        r.thread_id,
        r.org_id,
        { kind: 'system' },
        'system',
        `The owner answered this environment problem: "${clip(answer, 500)}". Check it still happens with the access you have; if it is already fixed, end with "Already fixed: ..." and do not ask for access.`,
        { deskItemId: item.id },
      ),
    ),
  ];
  await ctx.store.append(events, { tx });
  for (const r of withdraw)
    if ((r.approval as { blockedBy?: string } | null)?.blockedBy)
      await releaseSwitchItem(ctx, tx, r.id as string, { userId: by.user.id }, 'The request was withdrawn.');
}
