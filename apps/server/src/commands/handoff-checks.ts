import { randomUUID } from 'node:crypto';
import {
  CHECK_TIMEOUT_MAX_MIN,
  CHECKS_POLICY_CAPABILITY,
  type CheckEvidence,
  checkTimeLimitHint,
  DESK_SUBKIND,
  streamId,
} from '@aom/shared';
import { one, type Queryable, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';

/**
 * The body of the "Handoff check ... cannot run" desk alert. A timeout names the limits (in the summary) and where the
 * owner raises the check's own limit (GWP-454); any other result keeps the tool-or-command text.
 */
export function brokenCheckAlertBody(
  c: Pick<CheckEvidence, 'name' | 'status' | 'summary' | 'kind'>,
  wsName: string,
  cardRef: string,
): string {
  if (c.status === 'timeout')
    return `"${c.name}" timed out on ${wsName}: ${c.summary || c.status}. It refused handoffs twice in a row (last on ${cardRef}): every card that hands off stays put until it finishes in time. A run that times out at its own limit is already retried once with twice its limit (at most ${CHECK_TIMEOUT_MAX_MIN} min). If the workstation is busy, raise the check's time limit (${checkTimeLimitHint(c.kind ?? 'check')}) or the "Handoff budget cap (minutes)" in the same dialog; or unconfirm the check.`;
  return `"${c.name}" cannot run on ${wsName}: ${c.summary || c.status}. It refused handoffs twice in a row (last on ${cardRef}): every card that hands off stays put until it runs. Fix the tool or the command, or unconfirm the check (Environments > Test copies > Tests and settings).`;
}

/**
 * A handoff the runner's checks refused (docs/RUNNER.md "Handoff checks"): the runner sends a non-terminal comment that
 * carries the check results. The card thread gets the agent's comment with `data.handoffChecks` (stored in the event store,
 * no schema change), so the card shows what was refused and why. A check that produced no verdict (error or timeout) a
 * second time in a row on the project raises one non-blocking desk alert per project and check.
 */
export async function handoffRefusalEvents(
  tx: Tx,
  card: Row,
  agentId: string,
  workstationId: string,
  note: string,
  checks: readonly CheckEvidence[],
  headSha: string | undefined,
): Promise<AppendInput[]> {
  const out: AppendInput[] = [
    cardMessage(card, { kind: 'agent', agentId }, 'comment', note, {
      handoffChecks: { refused: true, headSha: headSha ?? null, checks },
    }),
  ];
  // A unit run that did not finish with no failures is not "cannot run": it has its own once-per-card rule.
  const broken = checks.filter((c) => (c.status === 'error' || c.status === 'timeout') && !c.unfinished);
  if (broken.length === 0) return out;
  // The project's last refusal before this one (the projection has not seen this one yet).
  const prev = await one<{ data: { handoffChecks?: { checks?: CheckEvidence[] } } }>(
    tx,
    `SELECT m.data FROM thread_messages m JOIN threads t ON t.id = m.thread_id
      WHERE t.project_id = $1 AND m.data ? 'handoffChecks'
      ORDER BY m.created_at DESC, m.event_seq DESC LIMIT 1`,
    [card.project_id],
  );
  const before = prev?.data?.handoffChecks?.checks ?? [];
  const ws = await one<{ name: string }>(tx, 'SELECT name FROM workstations WHERE id=$1', [workstationId]);
  for (const c of broken) {
    const again = before.some(
      (b) =>
        b.name === c.name &&
        (b.kind ?? 'check') === (c.kind ?? 'check') &&
        (b.status === 'error' || b.status === 'timeout') &&
        !b.unfinished,
    );
    if (!again) continue;
    const title = `Handoff check "${c.name}" cannot run`;
    const open = await one(
      tx,
      `SELECT 1 AS x FROM desk_items WHERE project_id=$1 AND subkind=$2 AND title=$3 AND status='open'`,
      [card.project_id, DESK_SUBKIND.handoffCheckBroken, title],
    );
    if (open) continue;
    const deskItemId = randomUUID();
    out.push({
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: DESK_SUBKIND.handoffCheckBroken,
          title,
          body: brokenCheckAlertBody(c, ws?.name ?? 'a workstation', card.ref),
          options: [],
          blocking: false,
          pinned: false,
          projectId: card.project_id,
          affectedCardIds: [card.id],
          askedBy: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    });
  }
  return out;
}

/**
 * How many times this card's handoff was refused because its unit runs did not finish with no failures (GWP-118): the card
 * thread messages the server wrote for it (`data.handoffChecks.unfinished`). Never reset: counted from the event store's
 * projection, so it survives runner restarts and new shifts. Only the server writes the flag, under the card's row lock.
 */
export async function unfinishedRefusals(db: Queryable, cardId: string): Promise<number> {
  const r = await one<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM thread_messages
      WHERE thread_id = $1 AND data->'handoffChecks'->>'unfinished' = 'true'`,
    [cardId],
  );
  return r?.n ?? 0;
}

/** The card message of the first unfinished refusal (the count above reads it). */
export function unfinishedRefusalEvent(
  card: Row,
  agentId: string,
  text: string,
  checks: readonly CheckEvidence[],
  headSha: string | undefined,
): AppendInput {
  return cardMessage(card, { kind: 'agent', agentId }, 'comment', text, {
    handoffChecks: { refused: true, unfinished: true, headSha: headSha ?? null, checks },
  });
}

/**
 * Does the workstation's runner judge the handoff checks by policy 2 and run a suite card's unit suites
 * (`CHECKS_POLICY_CAPABILITY`)? An older runner keeps today's behaviour for one release: no `regressionUnits` in its brief
 * and no unit-result gate on its suite cards.
 */
export async function runnerHasChecksPolicy(
  db: Queryable,
  workstationId: string | null | undefined,
): Promise<boolean> {
  if (!workstationId) return false;
  const caps = await one<{ capabilities: string[] }>(
    db,
    'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
    [workstationId],
  );
  return !!caps?.capabilities?.includes(CHECKS_POLICY_CAPABILITY);
}
