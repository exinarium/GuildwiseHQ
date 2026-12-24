import { ADA_REPAIR_ACTIONS, followVerdict, REPAIR_GROUND_WORDS, type RepairGround } from '@aom/shared';
import {
  adaCloseHint,
  devopsFollowFacts,
  followConditionCleared,
  lastFinishedRepair,
  runnerConnectedIn,
} from '../commands/devops-follow.ts';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import type { Found } from './operator.ts';
import type { CeoState } from './state.ts';

const short = (id: string) => id.slice(0, 8);

const CAUSE_WORDS: Record<
  'devops_ended' | 'devops_unclosed' | RepairGround,
  (id: string, status: string) => string
> = {
  devops_ended: (id, s) => `DevOps request ${short(id)} ended ${s} and is not closed yet`,
  devops_unclosed: (id, s) => `DevOps request ${short(id)} ended ${s} and was not closed within 15 minutes`,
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
  return out;
}
