import { randomUUID } from 'node:crypto';
import {
  DESK_SUBKIND,
  type DeskOption,
  formatLedgerMatches,
  getStage,
  type LedgerMatch,
  optionId,
  ownerOnlyOfQuestion,
  type ShiftReport,
  streamId,
} from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { reportingOf } from '../ceo/prefs.ts';
import { startColleagueStep } from '../consultations/chain.ts';
import type { Ctx } from '../context.ts';
import { type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { QUESTION_CHOICES_REQUIRED } from '../desk/choices-guard.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { dedupMatches } from '../queries/ledger.ts';
import { agentActor, cardMessage, projectScope } from './common.ts';
import { environmentQuestion } from './env-questions.ts';
import {
  DUPLICATE_SIMILARITY,
  findOpenDuplicate,
  mergeEvents,
  nextRoute,
  questionSimilarity,
  routedMessage,
} from './escalation.ts';
import { questionLoopEvents } from './loop-breaker.ts';
import { convertWaitingQuestion, devopsTopicQuestion, repeatGuard } from './question-flow.ts';
import { releaseClaimEvents } from './shifts.ts';
import { cardMissing, missingText } from './spec-card.ts';
import { returnToSpecIn } from './spec-return.ts';

type QuestionReport = Extract<ShiftReport, { kind: 'question' }>;

export interface QuestionResult {
  accepted: boolean;
  error?: string;
  message?: string;
  matches?: LedgerMatch[];
  /** Accepted, but not terminal: the runner keeps the shift going. */
  continueShift?: boolean;
}

/**
 * Reads `--recommend <n>` against the question's options (BLOCKERS.md "Smaller friction seen"). Options count from 0; an
 * agent that counts from 1 writes the number of the last option, which is one past the end: that one value is read as
 * 1-based (`n - 1`). Any other value outside 0..count-1 is refused with the valid values listed.
 */
export function recommendIndex(
  n: number,
  labels: readonly string[],
): { index: number; oneBased: boolean } | { error: string } {
  const count = labels.length;
  if (count === 0)
    return { error: `--recommend ${n} needs an --option to recommend: add the options, or drop --recommend` };
  if (Number.isInteger(n) && n >= 0 && n < count) return { index: n, oneBased: false };
  if (n === count) return { index: count - 1, oneBased: true };
  return {
    error: `--recommend ${n} does not match an --option: options count from 0: ${labels.map((l, i) => `${i} = ${l}`).join(', ')}`,
  };
}

/** The card plus the open cards that depend on it: what a blocking question holds up. */
async function affectedCards(tx: Tx, card: Row): Promise<string[]> {
  const dependents = await rows<{ id: string }>(
    tx,
    `SELECT c.id FROM card_dependencies d JOIN cards c ON c.id = d.card_id
      WHERE d.depends_on_card_id = $1 AND c.status NOT IN ('done','cancelled')`,
    [card.id],
  );
  return [card.id, ...dependents.map((d) => d.id)];
}

/**
 * An agent raises a question on its card (`aom question`). Ledger duplicate check first (top 3 matches are stored on
 * the desk item and returned to the agent); then `QuestionRaised`. Blocking questions park the card in Blocked and
 * release the claim in the same append, so the builder can take its next card (docs/ARCHITECTURE.md section 15).
 * M7: the question starts in the escalation chain (a senior of the same role or the previous holder, then the BA)
 * and reaches the manager's desk only when nobody up the chain can answer (`commands/escalation.ts`).
 */
async function plannerMissingFields(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  agent: Row,
  report: QuestionReport,
): Promise<QuestionResult | null> {
  if (card.claimed_by_agent_id !== agent.id) return null;
  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  const stage = wf ? getStage(wf.definition, card.stage) : undefined;
  if (stage?.claimRole !== 'planner') return null;
  const missing = await cardMissing(tx, card);
  if (!missing.length) return null;
  if (!report.blocking)
    return {
      accepted: false,
      error: `${card.ref} lacks ${missingText(missing)}: do not ask. Hand in your planning note with \`aom plan --note "..."\`; the server sends the card to the BA to write the fields.`,
    };
  const r = await returnToSpecIn(ctx, tx, card, agent, { missing, question: report.text });
  return { accepted: true, message: r.message };
}

export async function raiseQuestion(
  ctx: Ctx,
  tx: Tx,
  shift: Row,
  card: Row,
  agent: Row,
  report: QuestionReport,
): Promise<QuestionResult> {
  // A waiting question that ran out of time becomes a blocking one (no new item).
  if (report.converts)
    return convertWaitingQuestion(ctx, tx, shift, card, agent, {
      reason: report.convertReason,
      waitedMinutes: report.waitedMinutes,
    });
  // The planner asks about missing card fields: only the BA's specify step can write them, so no question shift.
  const planner = await plannerMissingFields(ctx, tx, card, agent, report);
  if (planner) return planner;
  const matches = await dedupMatches(tx, card.org_id, card.project_id, report.text);
  // Every question gets the ledger duplicate check. A non-blocking one is refused on any match (--force overrides); a
  // blocking or waiting one only when an entry is practically the same question, so a stuck agent is not sent round.
  const nearDuplicate = matches.some((m) => questionSimilarity(report.text, m.title) >= DUPLICATE_SIMILARITY);
  if (matches.length > 0 && !report.force && (nearDuplicate || (!report.blocking && !report.wait))) {
    return {
      accepted: false,
      error: `The ledger already has similar entries (below). If they do not answer your question, run the command again with --force.\n${formatLedgerMatches(matches)}`,
      matches,
    };
  }
  let recommend: number | undefined;
  let recommendNote = '';
  if (report.recommend !== undefined) {
    const r = recommendIndex(report.recommend, report.options);
    if ('error' in r) return { accepted: false, error: r.error };
    recommend = r.index;
    // always echoed, so an agent that counts from 1 sees which option it actually recommended
    recommendNote = `\n--recommend ${report.recommend} was read as option ${r.index} ("${report.options[r.index]}"): options count from 0.`;
  }
  const repeated = await repeatGuard(ctx, tx, card, agent, report);
  if (repeated) return repeated;
  // The builder test-gap path keeps its DevOps request; any other environment question is one Desk question per problem.
  const viaDevops = await devopsTopicQuestion(ctx, tx, shift, card, agent, report);
  if (viaDevops) return viaDevops;
  const env = await environmentQuestion(ctx, tx, shift, card, agent, report);
  if (env && 'result' in env) return env.result;
  const envPlan = env?.plan;
  // The owner answers without typing: an agent's own question has two options and one recommended (the guard refuses
  // it otherwise; this says what to add). An environment question gets its options from the plan.
  if (!envPlan && (report.options.length < 2 || recommend === undefined))
    return { accepted: false, error: QUESTION_CHOICES_REQUIRED };
  const options: DeskOption[] = [
    ...report.options.map((label, i) => ({ id: optionId(i), label })),
    ...(envPlan?.options ?? []),
  ];
  const deskItemId = randomUUID();
  const affected = report.blocking ? await affectedCards(tx, card) : [card.id];
  // Part B: with BA routing on, a non-blocking question starts at the BA, which answers it, merges it or passes it on.
  // A blocking one walks the whole chain (senior peer, then the BA from the ledger, then the manager) with a short
  // time limit at each step (`QUESTION_STALL_MS`), exactly as with routing off; only approvals and pinned items go
  // straight to the manager (owner decision, 2026-10-06).
  const viaBa = (await reportingOf(tx, card.org_id)).routeViaBa && !report.blocking;
  // GWP-615: a decision only the owner may take goes straight to the owner's Desk; no agent answers it.
  const ownerOnly = envPlan
    ? null
    : ownerOnlyOfQuestion({ topic: report.topic ?? null, text: report.text, options: report.options });
  const route = await nextRoute(ctx, tx, {
    ...(ownerOnly ? { ownerOnly: true } : {}),
    orgId: card.org_id,
    projectId: card.project_id,
    cardId: card.id,
    askerAgentId: agent.id,
    askerRole: agent.role_key,
    from: 'raise',
    tried: [],
    topic: report.topic ?? null,
    ...(envPlan ? { environment: true } : {}),
    ...(viaBa ? { via: 'ba' as const } : {}),
  });
  const scope = projectScope(card.org_id, card.project_id);
  // The same question is already open (whatever step it would start at): attach to it instead of a second item.
  const duplicate =
    envPlan?.duplicate ??
    (await findOpenDuplicate(tx, {
      orgId: card.org_id,
      projectId: card.project_id,
      text: report.text,
    }));
  const questionText = envPlan?.recurrenceOf
    ? `Still failing after "${envPlan.recurrenceOf.answer.replace(/\s+/g, ' ').slice(0, 200)}": ${report.text}`
    : report.text;
  const raised: AppendInput = {
    streamId: streamId.desk(deskItemId),
    event: {
      type: 'QuestionRaised',
      payload: {
        deskItemId,
        cardId: card.id,
        projectId: card.project_id,
        shiftId: shift.id,
        askedBy: { kind: 'agent', agentId: agent.id, role: agent.role_key },
        doing: report.doing,
        question: questionText,
        options,
        ...(recommend !== undefined ? { recommendation: optionId(recommend) } : {}),
        ...(recommend !== undefined && report.recommendWhy?.trim()
          ? { recommendationReason: report.recommendWhy.trim().slice(0, 200) }
          : {}),
        blocking: report.blocking,
        routedTo: route.routedTo,
        ...(route.routedAgentId ? { routedAgentId: route.routedAgentId } : {}),
        chainLevel: route.level,
        ...(report.topic ? { topic: report.topic } : {}),
        dedupLedgerIds: matches.map((m) => m.id),
        affectedCardIds: affected,
        pinned: report.blocking,
        ...(envPlan
          ? {
              subkind: DESK_SUBKIND.environmentProblem,
              ...(envPlan.problem ? { subjectKey: envPlan.problem.key } : {}),
              data: {
                ...(envPlan.problem
                  ? {
                      problemKey: envPlan.problem.key,
                      target: envPlan.problem.target,
                      signature: envPlan.problem.signature,
                    }
                  : {}),
                workstationId: envPlan.workstationId,
                ...(envPlan.recurrenceOf ? { recurrenceOf: envPlan.recurrenceOf.id } : {}),
              },
            }
          : ownerOnly
            ? { data: { ownerOnly: { category: ownerOnly } } }
            : {}),
      },
    },
    actor: agentActor(agent.id),
    scope,
  };
  const thread = cardMessage(
    card,
    { kind: 'agent', agentId: agent.id },
    'question',
    options.length ? `${report.text}\n\nOptions: ${options.map((o) => o.label).join(' / ')}` : report.text,
    { deskItemId },
  );

  const merged = duplicate
    ? mergeEvents(
        { id: deskItemId, org_id: card.org_id, project_id: card.project_id },
        undefined,
        duplicate,
        agent.id,
      )
    : [];

  // Question shifts count for the loop breaker too (whatever the wording): a card going round gets a back-off.
  const loop = await questionLoopEvents(ctx, tx, card);
  if (report.blocking) {
    await ctx.store.append(
      await releaseClaimEvents(
        tx,
        card,
        'question',
        route.routedTo === 'manager'
          ? 'Raised a question for the manager; the card is Blocked until it is answered.'
          : `Raised a question for ${route.agentName} (${route.agentRole}); the card is Blocked until it is answered.`,
        null,
        [raised, thread, ...merged, ...loop],
      ),
      { tx },
    );
  } else {
    await ctx.store.append([raised, thread, ...merged, ...loop], { tx });
  }
  // GWP-615: a question for a colleague is asked as a read-only consultation linked to the item; when it cannot be one,
  // today's question shift carries the step. The consultation's end answers the item or sends it on to Ada / the owner.
  if (!duplicate && !envPlan && route.level === 'peer' && route.routedTo === 'agent' && route.routedAgentId)
    await startColleagueStep(ctx, tx, {
      orgId: card.org_id,
      projectId: card.project_id,
      cardId: card.id,
      deskItemId,
      askerAgentId: agent.id,
      colleagueAgentId: route.routedAgentId,
      question: questionText,
      options: options.map((o) => o.label),
      routing: route.reason ?? null,
    });
  const seen = matches.length
    ? `\nThe ledger has similar entries; the manager sees them next to your question:\n${formatLedgerMatches(matches)}`
    : '';
  if (duplicate)
    return {
      accepted: true,
      message: `Recorded. The same question is already open ("${duplicate.title}"), so yours was attached to it.${report.blocking ? ' The card is Blocked until it is answered. Finish now; do not make further changes.' : ' Carry on with your best assumption.'}${recommendNote}${seen}`,
      matches,
    };
  return {
    accepted: true,
    message: routedMessage(route, report.blocking, `${recommendNote}${seen}`),
    matches,
  };
}
