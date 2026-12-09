import {
  getOutcome,
  getStage,
  streamId,
  type TestEvidence,
  testReworkNote,
  type WorkflowDefinition,
} from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { agentActor, cardMessage, projectScope } from './common.ts';
import { affinityEvent } from './question-flow.ts';
import { cardUsage, limitReached, stopLossBudget, stopLossEvents } from './stop-loss.ts';

/**
 * The stage a failed product test sends the card back to (GWP-214). The `fail` outcome of the card's own workflow when it
 * is a rework to another stage (code v8); every older version and project variant still carries the retired
 * `spawn_bug_child` outcome, so it goes to Build. `null` when the workflow has no Build stage.
 */
export function testReworkTarget(
  def: Pick<WorkflowDefinition, 'stages'>,
  stage: string,
  outcomeId = 'fail',
): string | null {
  const outcome = getOutcome(def, stage, outcomeId);
  if (outcome?.rework && outcome.to !== stage && getStage(def, outcome.to)) return outcome.to;
  return getStage(def, 'build') ? 'build' : null;
}

/** A suite of a tester shift that did not pass, for the rework note. */
async function failedSuitesOf(tx: Tx, shiftId: string | null) {
  if (!shiftId) return [];
  const res = await tx.query(
    `SELECT suite, kind, status, passed, failed, skipped, failures FROM test_suite_results
      WHERE shift_id=$1 AND status <> 'passed' ORDER BY created_at, event_seq`,
    [shiftId],
  );
  return (res.rows as Row[]).map((r) => ({
    suite: String(r.suite),
    kind: (r.kind as string | null) ?? null,
    status: String(r.status),
    passed: Number(r.passed),
    failed: Number(r.failed),
    skipped: Number(r.skipped),
    failures: Array.isArray(r.failures) ? (r.failures as unknown[]).map(String) : [],
  }));
}

/**
 * A failed product test sends the card itself back to Build as rework (`rework_round` + 1), with the failure as its
 * rework note. No child card. It counts as a review round for the stop-loss, like a review rejection: when the budget is
 * used up the card is parked through the stop-loss route; otherwise the last builder keeps affinity to the card.
 */
export async function testReworkEvents(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  agentId: string,
  note: string,
  evidence: TestEvidence,
  title: string,
  shift: { id: string; start_sha?: string | null } | null,
): Promise<AppendInput[]> {
  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  if (!wf) throw new Error(`workflow of ${card.ref} not found`);
  const target = testReworkTarget(wf.definition, card.stage);
  if (!target) throw new Error('this workflow has no build stage to send the failure back to');
  const suites = await failedSuitesOf(tx, shift?.id ?? null);
  const reworkNote = testReworkNote({
    ref: card.ref,
    title,
    note,
    evidence,
    testedSha: shift?.start_sha ?? card.head_sha ?? null,
    suites,
  });
  const round = Number(card.rework_round ?? 0) + 1;
  const events: AppendInput[] = [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'TestFailed',
        payload: {
          cardId: card.id,
          testerAgentId: agentId,
          evidence,
          summary: title,
          rework: true,
          toStage: target,
          reworkNote,
        },
      },
      actor: agentActor(agentId),
      scope: projectScope(card.org_id, card.project_id),
    },
    cardMessage(
      card,
      { kind: 'system' },
      'evidence',
      `Test failed: ${card.ref} goes back to ${getStage(wf.definition, target)?.label ?? target} as rework round ${round}. No bug card was created.\n\n${reworkNote}`,
      { failureScope: 'product' },
    ),
  ];
  // Stop-loss: the same check as a review rejection (one counter, one budget, one escalation).
  const usage = await cardUsage(tx, card.id);
  const budget = await stopLossBudget(tx, card);
  const limit = limitReached(usage, budget, { reviewRound: true });
  if (limit) {
    events.push(
      ...(await stopLossEvents(
        ctx,
        tx,
        card,
        limit,
        { ...usage, reviewRounds: usage.reviewRounds + 1 },
        budget,
      )),
    );
  } else {
    const builderId =
      (
        await one<{ agent_id: string }>(
          tx,
          `SELECT agent_id FROM card_handoffs WHERE card_id=$1 AND stage='build' AND agent_id IS NOT NULL
            ORDER BY created_at DESC, event_seq DESC LIMIT 1`,
          [card.id],
        )
      )?.agent_id ?? card.original_builder_agent_id;
    if (builderId) events.push(affinityEvent(ctx, card, builderId, 'review'));
  }
  return events;
}
