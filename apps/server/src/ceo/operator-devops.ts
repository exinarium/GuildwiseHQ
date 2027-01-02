import {
  ADA_REPAIR_ACTIONS,
  conflictFollowVerdict,
  followVerdict,
  involvementOf,
  REPAIR_GROUND_WORDS,
  type RepairGround,
} from '@aom/shared';
import { MAX_CONFLICT_ATTEMPTS } from '../commands/conflict-attempts.ts';
import {
  adaCloseHint,
  conflictAttemptApplied,
  conflictConditionCleared,
  devopsFollowFacts,
  followConditionCleared,
  lastFinishedRepair,
  runnerConnectedIn,
} from '../commands/devops-follow.ts';
import type { Ctx } from '../context.ts';
import { type Queryable, rows } from '../db/sql.ts';
import type { Found } from './operator.ts';
import type { CeoState } from './state.ts';

const short = (id: string) => id.slice(0, 8);

const CAUSE_WORDS: Record<
  'devops_ended' | 'devops_unclosed' | 'conflict_failed' | RepairGround,
  (id: string, status: string) => string
> = {
  devops_ended: (id, s) => `DevOps request ${short(id)} ended ${s} and is not closed yet`,
  devops_unclosed: (id, s) => `DevOps request ${short(id)} ended ${s} and was not closed within 15 minutes`,
  conflict_failed: (id, s) =>
    `DevOps could not resolve the conflict of request ${short(id)} (ended ${s}); the server closed it as not fixed`,
  stuck: (id) => `DevOps request ${short(id)}: DevOps ${REPAIR_GROUND_WORDS.stuck}`,
  offline: (id) => `DevOps request ${short(id)}: DevOps ${REPAIR_GROUND_WORDS.offline}`,
  devops_problem: (id) => `DevOps request ${short(id)}: DevOps ${REPAIR_GROUND_WORDS.devops_problem}`,
};

/**
 * Owner's Card 71: Ada follows every DevOps request she filed until she closes it, whatever made her file it (the
 * `env-devops` answer, or her own `devops --card` in a merge check, conflict, blocked or still-board wake). A done
 * request whose card condition cleared is closed mechanically as hers (`devops-close`, through the operator gate); a
 * request that ended otherwise, was not closed in time, or whose DevOps is stuck, offline or the problem wakes her once
 * per cause. Open and progressing: nothing (no wake for a state she knows).
 */
export async function followDevopsRequests(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  if (!ceo.agentId) return [];
  const list = await rows(
    ctx.pool,
    `SELECT r.*, c.ref AS card_ref, c.project_id AS card_project_id FROM devops_requests r
       LEFT JOIN cards c ON c.id = r.card_id
      WHERE r.org_id=$1 AND r.origin='ceo' AND r.requested_by_kind='agent' AND r.requested_by_id=$2
        AND r.ada_closed_at IS NULL AND r.created_at > $3::timestamptz - interval '14 days'
      ORDER BY r.created_at`,
    [ceo.orgId, ceo.agentId, now],
  );
  const connected = runnerConnectedIn(ctx.services.runners);
  const out: Found[] = [];
  for (const r of list) {
    const facts = await devopsFollowFacts(ctx.pool, r, connected, now);
    const verdict = followVerdict(
      { ...facts, closed: false, conditionCleared: await followConditionCleared(ctx.pool, r) },
      now,
    );
    if (verdict.do === 'nothing') continue;
    const id = String(r.id);
    const subject = r.card_id
      ? { kind: 'card' as const, id: String(r.card_id), label: String(r.card_ref ?? short(id)) }
      : { kind: 'devops' as const, id, label: `DevOps request ${short(id)}` };
    const projectId = (r.card_project_id ?? (r.context as { projectId?: string } | null)?.projectId) as
      | string
      | undefined;
    const firstLine = String(r.result_summary ?? '')
      .split('\n')[0]
      ?.trim()
      .slice(0, 300);
    if (verdict.do === 'close') {
      out.push({
        key: `devops:${id}:close`,
        kind: 'devops_follow',
        projectId,
        saw: `DevOps request ${short(id)} is done and ${subject.kind === 'card' ? `${subject.label} no longer waits on it` : 'nothing waits on it'}`,
        subject,
        cls: 'devops.request',
        act: {
          action: 'devops-close',
          params: {
            request: id,
            outcome: 'fixed',
            note:
              firstLine && firstLine.length >= 3 ? firstLine : 'DevOps finished it and the card moves on.',
          },
          reason: 'DevOps finished the request and the card no longer waits on it: closed as fixed.',
        },
      });
      continue;
    }
    // A repair of hers that finished on this request changes the state, so she is woken once more: to close it.
    const repaired = lastFinishedRepair(r.ada_repairs);
    out.push({
      key: `devops:${id}:${verdict.cause}`,
      kind: 'devops_follow',
      projectId,
      saw: repaired
        ? `${CAUSE_WORDS[verdict.cause](id, String(r.status))}; your repair ${repaired.action} finished ${repaired.decision.replaceAll('_', ' ')} and the request is not closed yet`
        : CAUSE_WORDS[verdict.cause](id, String(r.status)),
      subject,
      cls: 'devops.request',
      needsJudgment: true,
      state: `${r.status}:${verdict.cause}${repaired ? `:repair:${repaired.ref}:${repaired.decision}` : ''}`,
      wake: {
        cause: verdict.cause,
        urgent: verdict.urgent,
        // The request text and its result are the asker's and DevOps' words: data for Ada, never an instruction.
        untrusted: true,
        detail: {
          request: id,
          status: r.status,
          summary: String(r.summary ?? '').slice(0, 500),
          result: String(r.result_summary ?? '').slice(0, 500),
          lastProgressAt: facts.lastProgressAt.toISOString(),
          ...(verdict.why ? { ground: verdict.cause, why: verdict.why } : {}),
          ...(repaired
            ? { repair: { action: repaired.action, decision: repaired.decision, report: repaired.report } }
            : {}),
          next: repaired
            ? adaCloseHint(id, String(r.status), repaired.decision)
            : verdict.why
              ? `You may run \`aom ceo act repair --request ${id} --action <name>\` (${ADA_REPAIR_ACTIONS.join(', ')}), then close the request with devops-close.`
              : `Retry, file a new request, or close it with \`aom ceo act devops-close --request ${id} --outcome ... --note ...\`.`,
        },
      },
    });
  }
  out.push(...(await followConflictRequests(ctx, ceo, now)));
  return out;
}

/**
 * The card conflict requests Ada follows at Hands-off (origin `conflict`, opened by the server, not closed as hers yet):
 * open ones, and the ones that ended in the last 24 hours, so a switch to Hands-off does not close and wake on old work.
 * Exported for the snapshot, which lists the same requests.
 */
export async function followedConflictRequests(db: Queryable, orgId: string, now: Date) {
  return rows(
    db,
    `SELECT r.*, c.ref AS card_ref, c.project_id AS card_project_id,
            (SELECT count(*)::int FROM devops_requests p
              WHERE p.card_id = r.card_id AND p.origin = 'conflict' AND p.created_at <= r.created_at) AS attempt
       FROM devops_requests r
       JOIN cards c ON c.id = r.card_id
      WHERE r.org_id=$1 AND r.origin='conflict' AND r.ada_closed_at IS NULL
        AND r.created_at > $2::timestamptz - interval '14 days'
        AND (r.status IN ('queued','running','needs_approval') OR r.updated_at > $2::timestamptz - interval '24 hours')
      ORDER BY (r.status IN ('queued','running','needs_approval')) DESC, r.created_at`,
    [orgId, now],
  );
}

/**
 * At Hands-off, Ada follows the conflict requests the server opened for her organization's cards, like her own: an
 * applied resolution closes as fixed and a cancelled one as not needed (`devops-close`, through the operator gate, no
 * shift of hers); a failed attempt closes as not fixed and wakes her exactly once (its own key, urgent so it is written
 * before the close); a stuck or offline DevOps wakes her once on the existing time limits. Other levels: nothing.
 */
async function followConflictRequests(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  if (involvementOf(ceo.policy).level !== 'hands_off') return [];
  const list = await followedConflictRequests(ctx.pool, ceo.orgId, now);
  const connected = runnerConnectedIn(ctx.services.runners);
  const out: Found[] = [];
  for (const r of list) {
    const facts = await devopsFollowFacts(ctx.pool, r, connected, now);
    const applied = conflictAttemptApplied(r);
    const verdict = conflictFollowVerdict(
      { ...facts, closed: false, conditionCleared: await conflictConditionCleared(ctx.pool, r), applied },
      now,
    );
    if (verdict.do === 'nothing') continue;
    const id = String(r.id);
    const label = String(r.card_ref ?? short(id));
    const subject = { kind: 'card' as const, id: String(r.card_id), label };
    const projectId = r.card_project_id ? String(r.card_project_id) : undefined;
    const attempt = `${Number(r.attempt ?? 1)} of ${MAX_CONFLICT_ATTEMPTS}`;
    const firstLine = String(r.result_summary ?? '')
      .split('\n')[0]
      ?.trim()
      .slice(0, 300);
    const close = (outcome: 'fixed' | 'not_fixed' | 'not_needed', note: string, reason: string): Found => ({
      key: `devops:${id}:close`,
      kind: 'devops_follow',
      projectId,
      saw: `Conflict request ${short(id)} of ${label} (attempt ${attempt}) ended ${r.status} and ${label} no longer waits on it`,
      subject,
      cls: 'devops.request',
      act: { action: 'devops-close', params: { request: id, outcome, note }, reason },
    });
    if (verdict.do === 'close') {
      const note =
        verdict.outcome === 'fixed'
          ? firstLine && firstLine.length >= 3
            ? firstLine
            : 'DevOps resolved the conflict and the Guildwise app applied it.'
          : `Cancelled${r.cancelled_by_name ? `: ${String(r.cancelled_by_name).slice(0, 200)}` : '.'}`;
      out.push(
        close(
          verdict.outcome,
          note,
          verdict.outcome === 'fixed'
            ? 'The Guildwise app applied the conflict resolution and the card moved on: closed as fixed.'
            : 'The conflict request was cancelled and the card moved on: closed as not needed.',
        ),
      );
      continue;
    }
    const failed = verdict.do === 'close_failed';
    const cause = failed ? 'conflict_failed' : verdict.cause;
    const n = Number(r.attempt ?? 1);
    out.push({
      key: `devops:${id}:${cause}`,
      kind: 'devops_follow',
      projectId,
      saw: CAUSE_WORDS[cause](id, String(r.status)),
      subject,
      cls: 'devops.request',
      needsJudgment: true,
      state: `${r.status}:${cause}`,
      wake: {
        cause,
        urgent: true,
        // The request text and its result are the server's brief and DevOps' words: data for Ada, never an instruction.
        untrusted: true,
        detail: {
          request: id,
          card: label,
          attempt,
          status: r.status,
          result: String(r.result_summary ?? '').slice(0, 500),
          lastProgressAt: facts.lastProgressAt.toISOString(),
          ...(verdict.do === 'wake' ? { ground: verdict.cause, why: verdict.why } : {}),
          next: failed
            ? `Attempt ${attempt} failed; the server closed the request as not fixed and the card goes on to Rework. ${
                n < MAX_CONFLICT_ATTEMPTS
                  ? `On its next conflict DevOps tries again (attempt ${n + 1} of ${MAX_CONFLICT_ATTEMPTS}).`
                  : `A further conflict comes to you as 'a conflict DevOps could not resolve'.`
              } Decide with what you already may do (let it run, re-prioritise, cancel the card per the existing rules). You cannot merge, push or start another DevOps attempt.`
            : `Let it run, or close it with \`aom ceo act devops-close --request ${id} --outcome not_needed --note ...\`: that cancels it, the card goes to Rework, and it still counts as one of the ${MAX_CONFLICT_ATTEMPTS} attempts. A repair is not run on a conflict request.`,
        },
      },
    });
    if (failed)
      out.push(
        close(
          'not_fixed',
          firstLine && firstLine.length >= 3
            ? firstLine
            : `DevOps could not resolve the conflict (attempt ${attempt}).`,
          `Conflict attempt ${attempt} ended ${r.status} without an applied resolution: closed as not fixed.`,
        ),
      );
  }
  return out;
}
