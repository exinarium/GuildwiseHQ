import { randomUUID } from 'node:crypto';
import {
  CHECK_TIMEOUT_MAX_MIN,
  CHECKS_POLICY_CAPABILITY,
  type CheckEvidence,
  checkTimeLimitHint,
  DESK_SUBKIND,
  finalLoad,
  loadAtTimeoutText,
  maskSecrets,
  overloadedText,
  overloadedTimeout,
  streamId,
} from '@aom/shared';
import { one, type Queryable, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';

const EXCERPT_LINES = 10;
const EXCERPT_MAX = 1500;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences (the runner's stripAnsi pattern)
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters left after the ANSI sequences
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * The first lines of a check's output for the desk alert (GWP-879): `head` when the runner sent it (the output was longer
 * than the tail), else `tail` (then the whole output). At most 10 lines and 1500 characters, ANSI codes and control
 * characters removed, secrets masked. '' when the check sent no output.
 */
export function outputExcerpt(c: Pick<CheckEvidence, 'head' | 'tail'>): string {
  const lines = (c.head?.length ? c.head : (c.tail ?? []))
    .slice(0, EXCERPT_LINES)
    .map((l) => maskSecrets(String(l).replace(ANSI, '').replace(CONTROL, '')).trimEnd())
    .filter((l) => l.trim());
  if (!lines.length) return '';
  const text = lines.map((l) => `  ${l}`).join('\n');
  return text.length <= EXCERPT_MAX ? text : `${text.slice(0, EXCERPT_MAX - 6)} [cut]`;
}

/**
 * The body of the "Handoff check ... cannot run" desk alert. A timeout names the limits (in the summary) and where the
 * owner raises the check's own limit (GWP-454); any other result keeps the tool-or-command text. When the check produced
 * output, its first lines follow (GWP-879); without output the body is as before.
 */
export function brokenCheckAlertBody(
  c: Pick<CheckEvidence, 'name' | 'status' | 'summary' | 'kind' | 'load' | 'head' | 'tail'>,
  wsName: string,
  cardRef: string,
): string {
  const excerpt = outputExcerpt(c);
  const output = excerpt ? `\nFirst lines of its output:\n${excerpt}` : '';
  if (c.status === 'timeout') {
    // GWP-744: the machine load and the busiest shifts at the timeout, when the runner sent them
    const m = finalLoad(c);
    return `"${c.name}" timed out on ${wsName}: ${c.summary || c.status}. It refused handoffs twice in a row (last on ${cardRef}): every card that hands off stays put until it finishes in time. A run that times out at its own limit is already retried once with twice its limit (at most ${CHECK_TIMEOUT_MAX_MIN} min). If the computer is busy, raise the check's time limit (${checkTimeLimitHint(c.kind ?? 'check')}) or the "Handoff budget cap (minutes)" in the same dialog; or unconfirm the check.${m ? ` ${loadAtTimeoutText(m)}` : ''}${output}`;
  }
  return `"${c.name}" cannot run on ${wsName}: ${c.summary || c.status}. It refused handoffs twice in a row (last on ${cardRef}): every card that hands off stays put until it runs. Fix the tool or the command, or unconfirm the check (Environments > Test copies > Tests and settings).${output}`;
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
  const ws0 = { name: undefined as string | undefined, loaded: false };
  const wsName = async () => {
    if (!ws0.loaded) {
      ws0.name = (
        await one<{ name: string }>(tx, 'SELECT name FROM workstations WHERE id=$1', [workstationId])
      )?.name;
      ws0.loaded = true;
    }
    return ws0.name ?? 'a computer';
  };
  // GWP-744: a timeout on an overloaded machine is an environment problem of the workstation, not a broken check: one
  // open notice per workstation (the card's "environment problem" label), never the "cannot run" alert
  const overloaded = checks.find((c) => overloadedTimeout(c));
  if (overloaded) out.push(...(await overloadedAlert(tx, card, workstationId, await wsName(), overloaded)));
  // A unit run that did not finish with no failures is not "cannot run": it has its own once-per-card rule.
  const broken = checks.filter(
    (c) => (c.status === 'error' || c.status === 'timeout') && !c.unfinished && !overloadedTimeout(c),
  );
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
  for (const c of broken) {
    const again = before.some(
      (b) =>
        b.name === c.name &&
        (b.kind ?? 'check') === (c.kind ?? 'check') &&
        (b.status === 'error' || b.status === 'timeout') &&
        !b.unfinished &&
        !overloadedTimeout(b),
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
          body: brokenCheckAlertBody(c, await wsName(), card.ref),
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

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The title of the workstation's "overloaded during handoff checks" notice (one open item per workstation). */
export const overloadedAlertTitle = (wsName: string): string =>
  `Computer "${wsName}" was overloaded during handoff checks`;

/** The body of that notice: the load, the busiest shifts and what happened to the check. */
export function overloadedAlertBody(c: CheckEvidence, cardRef: string): string {
  const m = finalLoad(c);
  const waited = c.load?.waitedMs
    ? ` after waiting ${plural(Math.max(1, Math.round(c.load.waitedMs / 60_000)), 'minute')} for the load to drop`
    : '';
  const retried = c.timeoutRetry?.retryLimitMin ? ` It was retried once${waited} and timed out again.` : '';
  return `${m ? `${overloadedText(m)} ` : ''}The handoff of ${cardRef} was refused because "${c.name}" timed out.${retried} This is an environment problem on the computer, not a failing check. Stop or slow down the busiest shift if it should not use the whole machine.`;
}

async function overloadedAlert(
  tx: Tx,
  card: Row,
  workstationId: string,
  wsName: string,
  c: CheckEvidence,
): Promise<AppendInput[]> {
  const title = overloadedAlertTitle(wsName);
  const open = await one(
    tx,
    `SELECT 1 AS x FROM desk_items WHERE org_id=$1 AND subkind=$2 AND title=$3 AND status='open'`,
    [card.org_id, DESK_SUBKIND.machineOverloaded, title],
  );
  if (open) return [];
  const deskItemId = randomUUID();
  return [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: DESK_SUBKIND.machineOverloaded,
          title,
          body: overloadedAlertBody(c, card.ref),
          options: [],
          blocking: false,
          pinned: false,
          projectId: card.project_id,
          affectedCardIds: [card.id],
          askedBy: { kind: 'system' },
          data: { workstationId },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
  ];
}

/**
 * The system card note of an accepted handoff whose check timed out at first because the machine was overloaded and
 * passed on its retry (GWP-744); null when no row did.
 */
export function passedAfterOverloadNote(checks: readonly CheckEvidence[]): string | null {
  const lines = checks
    .filter((c) => c.status === 'passed' && c.load?.first.overloaded)
    .map((c) => {
      const m = c.load?.first;
      return `The handoff check "${c.name}" timed out at first because the machine was overloaded: ${m ? overloadedText(m).replace(/^The machine was overloaded: /, '') : ''} It passed when run once more after the load dropped.`;
    });
  return lines.length ? lines.join('\n').slice(0, 4000) : null;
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
