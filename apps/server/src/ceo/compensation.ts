import { randomUUID } from 'node:crypto';
import {
  COMPENSATION_WORDS,
  type CompensationKind,
  type CompensationOffer,
  type CompensationResult,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { hireAgentIn, suggestNames } from '../commands/agents.ts';
import { createCardIn } from '../commands/cards.ts';
import { cardMessage, orgScope, userActor } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { requestRollback } from '../delivery/environments.ts';
import { HttpError } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';

/**
 * The way back for a decision that cannot be undone (GW2-07 4.3, docs/investigations/GWP-527). A landed merge offers a
 * revert card, a release that is still the current one offers the previous release again, a retirement offers hiring
 * again. Anything that can be undone, and every other kind, offers nothing. Accepting reuses the card, "go back to an
 * earlier version" and hire commands, so permissions, approvals and audit are those of doing it by hand; one row per
 * compensating thing (`ceo_compensations`, unique per organization and key) makes accepting twice a no-op.
 */

/** Matters of a merge decision (`design_approval` is not one: nothing merged). */
export const MERGE_MATTERS = new Set([
  'sensitive_code',
  'section3:large_merge',
  'section3:owner_approval',
  'section3:finalize_failed',
  'finish_without',
]);
const MERGE_QUESTION_SUBKINDS = new Set(['requirement_gap', 'large_merge']);

/** Which decision is corrected: any one of these. */
export interface DecisionRef {
  actionId?: string | undefined;
  involvementDecisionId?: string | undefined;
  deskItemId?: string | undefined;
}

interface ReleaseStep {
  target: string;
  decidedRunId: string;
  previousRunId: string;
  previousCommit: string;
  finishedAt: Date | null;
  production: boolean;
}

export type CompensationPlan =
  | { kind: 'revert_card'; key: string; card: Row; mergeCommit: string; projectKey: string }
  | {
      kind: 'previous_release';
      key: string;
      projectId: string;
      projectKey: string;
      env: string;
      steps: ReleaseStep[];
    }
  | {
      kind: 'hire_again';
      key: string;
      agent: Row;
      projectIds: string[] | null;
      workstation: Row | undefined;
      projectKeys: string[];
    };

interface Resolved {
  orgId: string;
  action: Row | undefined;
  decision: Row | undefined;
  desk: Row | undefined;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sha7 = (s: string): string => s.slice(0, 7);
const day = (d: Date | string | null): string =>
  d
    ? `${new Date(d).getUTCDate()} ${new Date(d).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`
    : '';

async function resolve(db: Queryable, orgId: string, ref: DecisionRef): Promise<Resolved> {
  const desk = ref.deskItemId
    ? await one(db, 'SELECT * FROM desk_items WHERE id=$1 AND org_id=$2', [ref.deskItemId, orgId])
    : undefined;
  const decisionRow = ref.involvementDecisionId
    ? await one(db, 'SELECT * FROM involvement_decisions WHERE id=$1 AND org_id=$2', [
        ref.involvementDecisionId,
        orgId,
      ])
    : undefined;
  const actionId =
    ref.actionId ??
    (decisionRow?.action_id as string | null | undefined) ??
    (desk?.data as { ceoDecision?: { actionId?: string | null } } | null)?.ceoDecision?.actionId ??
    undefined;
  const action = actionId
    ? await one(db, 'SELECT * FROM ceo_actions WHERE id=$1 AND org_id=$2', [actionId, orgId])
    : undefined;
  const decision =
    decisionRow ??
    (action
      ? await one(
          db,
          'SELECT * FROM involvement_decisions WHERE action_id=$1 AND org_id=$2 ORDER BY created_at DESC LIMIT 1',
          [action.id, orgId],
        )
      : undefined);
  return { orgId, action, decision, desk };
}

/** The merged card of a merge decision, when it is one (null otherwise). */
async function mergedCardOf(db: Queryable, r: Resolved): Promise<Row | undefined> {
  let cardId: string | undefined;
  const matter = r.decision?.matter as string | undefined;
  if (matter && MERGE_MATTERS.has(matter)) {
    cardId =
      (r.decision?.card_id as string | null) ?? (r.decision?.change as { cardId?: string } | null)?.cardId;
  } else if (r.desk) {
    const cd = (
      r.desk.data as { ceoDecision?: { class?: string | null; questionItemId?: string | null } } | null
    )?.ceoDecision;
    if (cd?.class === 'desk.answer_question' && cd.questionItemId) {
      const q = await one(db, 'SELECT subkind, card_id FROM desk_items WHERE id=$1 AND org_id=$2', [
        cd.questionItemId,
        r.orgId,
      ]);
      if (q && MERGE_QUESTION_SUBKINDS.has(q.subkind as string))
        cardId = (q.card_id as string | null) ?? (r.desk.card_id as string | null) ?? undefined;
    }
  }
  if (!cardId) return undefined;
  return one(db, 'SELECT * FROM cards WHERE id=$1 AND org_id=$2', [cardId, r.orgId]);
}

async function releasePlan(db: Queryable, r: Resolved): Promise<CompensationPlan | null> {
  const a = r.action;
  if (!a || a.class !== 'deploy.run' || a.status !== 'done') return null;
  const runs = ((a.result as { runs?: Array<{ runId?: string }> } | null)?.runs ?? []).filter((x) => x.runId);
  const steps: ReleaseStep[] = [];
  let project: Row | undefined;
  let env = '';
  for (const x of runs) {
    const run = await one(
      db,
      `SELECT r.*, COALESCE(t.production, false) AS production FROM deploy_runs r
         LEFT JOIN deploy_targets t ON t.id = r.target_id WHERE r.id=$1 AND r.org_id=$2`,
      [x.runId, r.orgId],
    );
    if (!run || run.status !== 'succeeded' || run.trial || run.dry_run) continue;
    // Still the release that is running: a newer one since means going back would undo someone else's release.
    const newest = await one(
      db,
      `SELECT id FROM deploy_runs WHERE project_id=$1 AND env=$2 AND target_name=$3 AND status='succeeded' AND NOT trial AND NOT dry_run
        ORDER BY finished_at DESC NULLS LAST LIMIT 1`,
      [run.project_id, run.env, run.target_name],
    );
    if (newest?.id !== run.id) continue;
    const prev = await one(
      db,
      `SELECT id, commit, deployed_commit FROM deploy_runs
        WHERE project_id=$1 AND env=$2 AND target_name=$3 AND status='succeeded' AND NOT trial AND NOT dry_run AND id<>$4
          AND COALESCE(deployed_commit, commit) IS NOT NULL AND finished_at < $5
        ORDER BY finished_at DESC LIMIT 1`,
      [run.project_id, run.env, run.target_name, run.id, run.finished_at],
    );
    if (!prev) continue;
    project ??= await one(db, 'SELECT id, key FROM projects WHERE id=$1', [run.project_id]);
    env = run.env as string;
    steps.push({
      target: run.target_name as string,
      decidedRunId: run.id as string,
      previousRunId: prev.id as string,
      previousCommit: (prev.deployed_commit ?? prev.commit) as string,
      finishedAt: run.finished_at as Date | null,
      production: run.production === true,
    });
  }
  const first = steps[0];
  if (!first || !project) return null;
  return {
    kind: 'previous_release',
    key: `rollback:${first.decidedRunId}`,
    projectId: project.id as string,
    projectKey: project.key as string,
    env,
    steps,
  };
}

async function hirePlan(db: Queryable, r: Resolved): Promise<CompensationPlan | null> {
  const a = r.action;
  if (!a || a.class !== 'agent.retire' || a.mode !== 'decided' || a.status !== 'done') return null;
  const res = a.result as { agentId?: string; agentIds?: string[] } | null;
  const agentId = res?.agentId ?? res?.agentIds?.[0];
  if (!agentId) return null;
  const agent = await one(db, `SELECT * FROM agents WHERE id=$1 AND org_id=$2 AND status='retired'`, [
    agentId,
    r.orgId,
  ]);
  if (!agent) return null;
  // Where it worked before it was benched: the newest allow-list that was not "nowhere".
  const sets = await rows(
    db,
    `SELECT type, payload->'projectIds' AS ids, payload->'allowedProjectIds' AS hired_ids FROM events
      WHERE type IN ('AgentAllowedSet','AgentHired') AND payload->>'agentId'=$1 ORDER BY seq DESC`,
    [agentId],
  );
  let list: string[] | null = null;
  for (const e of sets) {
    if (e.type === 'AgentHired') {
      list = (e.hired_ids as string[] | null | undefined) ?? null;
      break;
    }
    const ids = e.ids as string[] | null;
    if (ids === null || ids.length > 0) {
      list = ids;
      break;
    }
  }
  let projectKeys: string[] = [];
  if (list) {
    const live = await rows(
      db,
      `SELECT id, key FROM projects WHERE id = ANY($1::uuid[]) AND status='active'`,
      [list],
    );
    if (!live.length) return null;
    list = live.map((p) => p.id as string);
    projectKeys = live.map((p) => p.key as string);
  }
  const workstation = agent.workstation_id
    ? await one(db, `SELECT id, name FROM workstations WHERE id=$1 AND status='active'`, [
        agent.workstation_id,
      ])
    : undefined;
  return { kind: 'hire_again', key: `rehire:${agentId}`, agent, projectIds: list, workstation, projectKeys };
}

/** What the decision's way back is, or null (undoable, or no way back for this kind). Never trusts the client. */
export async function compensationPlan(
  db: Queryable,
  orgId: string,
  ref: DecisionRef,
): Promise<CompensationPlan | null> {
  const r = await resolve(db, orgId, ref);
  if (!r.action && !r.decision && !r.desk) return null;
  // A landed merge first: an answer's inverse cannot take a landed merge back (GW2-07 4.3).
  const card = await mergedCardOf(db, r);
  if (card) {
    const mergeCommit = (card.finalize_result as { mergeCommit?: string } | null)?.mergeCommit;
    if (!mergeCommit) return null;
    const project = await one(db, 'SELECT key FROM projects WHERE id=$1', [card.project_id]);
    return {
      kind: 'revert_card',
      key: `revert:${card.id}:${mergeCommit}`,
      card,
      mergeCommit,
      projectKey: (project?.key as string | undefined) ?? '',
    };
  }
  // What can be undone keeps today's flow.
  if (r.action && r.action.inverse && r.action.status === 'done') return null;
  if (r.decision?.reversible === true) return null;
  return (await hirePlan(db, r)) ?? (await releasePlan(db, r));
}

const takenOf = (row: Row): CompensationResult => ({
  ...(row.result as Partial<CompensationResult>),
  kind: row.kind as CompensationKind,
  status: 'already',
  message: String(row.message ?? ''),
});

async function takenRow(db: Queryable, orgId: string, key: string): Promise<Row | undefined> {
  return one(
    db,
    `SELECT * FROM ceo_compensations WHERE org_id=$1 AND key=$2 AND status IN ('pending','done')`,
    [orgId, key],
  );
}

function detailOf(p: CompensationPlan): { label: string; detail: string } {
  switch (p.kind) {
    case 'revert_card':
      return {
        label: COMPENSATION_WORDS.revert_card,
        detail: `A revert card in ${p.projectKey} for ${p.card.ref} (merge ${sha7(p.mergeCommit)}).`,
      };
    case 'previous_release': {
      const s = p.steps[0] as ReleaseStep;
      return {
        label: s.production ? COMPENSATION_WORDS.previous_release : COMPENSATION_WORDS.previous_release_test,
        detail: p.steps
          .map((x) => `${p.projectKey} ${p.env} on ${x.target}: back to ${sha7(x.previousCommit)}`)
          .join('; ')
          .concat('.'),
      };
    }
    case 'hire_again':
      return {
        label: COMPENSATION_WORDS.hire_again,
        detail: `A new ${p.agent.seniority} ${p.agent.role_key}${p.workstation ? ` on ${p.workstation.name}` : ''}${
          p.projectKeys.length ? ` for ${p.projectKeys.join(', ')}` : ''
        }, same model. The name ${p.agent.name} stays with the history, so the new agent gets a new name.`,
      };
  }
}

/** The offer to show when the correction dialog opens (null: nothing to offer). */
export async function correctionOffer(
  db: Queryable,
  orgId: string,
  ref: DecisionRef,
): Promise<CompensationOffer | null> {
  const plan = await compensationPlan(db, orgId, ref);
  if (!plan) return null;
  const taken = await takenRow(db, orgId, plan.key);
  return { kind: plan.kind, ...detailOf(plan), taken: taken ? takenOf(taken) : null };
}

/** What the row keeps of a result (its status is the row's own). */
const storedOf = (r: CompensationResult): Record<string, unknown> => {
  const { status: _status, ...rest } = r;
  return rest;
};

const refuse = (kind: CompensationKind, err: unknown): CompensationResult => {
  const e = err as Error;
  const status = err instanceof HttpError ? err.status : 500;
  return {
    kind,
    status: 'refused',
    message: status < 500 ? `Not done: ${e.message}` : `Could not do it now: ${e.message}`,
  };
};

interface Links {
  correctionId?: string | undefined;
  reviewId?: string | undefined;
}

const takenEvent = (
  ctxOrg: string,
  user: AuthSession['user'],
  plan: { kind: CompensationKind; key: string },
  ref: DecisionRef,
  links: Links,
  r: Resolved,
  status: 'pending' | 'done',
  result: Record<string, unknown>,
  message: string,
  compensationId: string = randomUUID(),
): AppendInput => ({
  streamId: streamId.ceo(ctxOrg),
  event: {
    type: 'CeoCompensationTaken',
    payload: {
      compensationId,
      orgId: ctxOrg,
      key: plan.key,
      kind: plan.kind,
      status,
      by: user.id,
      ...((ref.actionId ?? r.action?.id) ? { actionId: (ref.actionId ?? r.action?.id) as string } : {}),
      ...((ref.involvementDecisionId ?? r.decision?.id)
        ? { involvementDecisionId: (ref.involvementDecisionId ?? r.decision?.id) as string }
        : {}),
      ...(ref.deskItemId ? { deskItemId: ref.deskItemId } : {}),
      ...(links.correctionId ? { correctionId: links.correctionId } : {}),
      ...(links.reviewId ? { reviewId: links.reviewId } : {}),
      result,
      message,
    },
  },
  actor: userActor(user.id),
  scope: orgScope(ctxOrg),
});

async function acceptRevert(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  ref: DecisionRef,
  links: Links,
  plan: Extract<CompensationPlan, { kind: 'revert_card' }>,
  r: Resolved,
  why: string,
): Promise<CompensationResult> {
  const card = plan.card;
  const fields = (card.fields ?? {}) as Record<string, unknown>;
  const branch = (card.base_branch as string | null) ?? 'the working branch';
  const changeRef = `${card.ref} (merge ${sha7(plan.mergeCommit)})`;
  return withAppendTx(ctx.pool, async (tx: Tx) => {
    const done = await takenRow(tx, orgId, plan.key);
    if (done) return takenOf(done);
    const made = await createCardIn(ctx, tx, user, {
      projectId: card.project_id as string,
      title: clip(`Revert ${card.ref}: ${card.title}`, 300),
      cardType: 'bug',
      ...(card.repo_id ? { repoId: card.repo_id as string } : {}),
      ...(card.completion_action === 'merge' || card.completion_action === 'pr'
        ? { completionAction: card.completion_action as 'merge' | 'pr' }
        : {}),
      specify: true,
      fields: {
        context: `${card.ref} "${card.title}" was merged into ${branch} (merge commit ${plan.mergeCommit}). The owner corrected the decision "${why}" and asked the team to revert it.`,
        requirements: `Revert merge commit ${plan.mergeCommit} of ${card.ref} on ${branch} (git revert -m 1 for a merge commit, the plain revert for a squash or fast-forward). Resolve conflicts with later changes by keeping them; say in the handoff what could not be reverted cleanly.`,
        acceptanceCriteria: [
          `The change of ${changeRef} is no longer in ${branch}`,
          'Later changes on the branch still build and their tests pass',
          'The handoff names any part that could not be reverted and why',
        ],
        affectedAreas: typeof fields.affectedAreas === 'string' ? fields.affectedAreas : '',
        constraints: `Revert only the change of ${card.ref}; do not rewrite history or force-push.`,
        testPlan: `Run the unit suites of the repository and check the reverted behaviour is back to what it was before ${card.ref}.`,
      },
    });
    const message = `Revert card ${made.ref} created for ${changeRef}${made.missing?.length ? ' (saved as a draft: it still needs some fields)' : ''}.`;
    const result: CompensationResult = {
      kind: 'revert_card',
      status: 'created',
      message,
      card: { id: made.cardId, ref: made.ref },
    };
    await ctx.store.append(
      [
        takenEvent(orgId, user, plan, ref, links, r, 'done', storedOf(result), message),
        cardMessage(
          card,
          { kind: 'user', userId: user.id },
          'comment',
          `The owner asked the team to revert this change: ${made.ref} (correction of the CEO's decision "${clip(why, 200)}").`,
          { compensation: 'revert_card', revertCardId: made.cardId },
        ),
      ],
      { tx },
    );
    return result;
  });
}

async function acceptHire(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  ref: DecisionRef,
  links: Links,
  plan: Extract<CompensationPlan, { kind: 'hire_again' }>,
  r: Resolved,
): Promise<CompensationResult> {
  const a = plan.agent;
  if (!plan.workstation)
    return {
      kind: 'hire_again',
      status: 'refused',
      message: `Not done: the computer ${a.name} worked on is not available any more. Hire again on the Team page.`,
    };
  const [name] = await suggestNames(ctx, orgId, undefined, 1);
  const agentId = randomUUID();
  return withAppendTx(ctx.pool, async (tx: Tx) => {
    const done = await takenRow(tx, orgId, plan.key);
    if (done) return takenOf(done);
    const hired = await hireAgentIn(
      ctx,
      tx,
      user,
      { id: orgId },
      {
        name: name as string,
        roleKey: a.role_key as string,
        seniority: a.seniority as 'junior' | 'senior',
        workstationId: a.workstation_id as string,
        allowedProjectIds: plan.projectIds,
        runtime: a.runtime as string,
        model: a.model as string,
        ...(a.effort ? { effort: a.effort as string } : {}),
        capacity: Number(a.capacity ?? 1),
      },
      {},
      agentId,
    );
    const message = `${hired.name} was hired in place of ${a.name}: a ${a.seniority} ${a.role_key}${
      plan.projectKeys.length ? ` for ${plan.projectKeys.join(', ')}` : ''
    }.`;
    const result: CompensationResult = {
      kind: 'hire_again',
      status: 'created',
      message,
      agent: { id: agentId, name: hired.name },
    };
    await ctx.store.append(
      [takenEvent(orgId, user, plan, ref, links, r, 'done', storedOf(result), message)],
      { tx },
    );
    return result;
  });
}

async function acceptRelease(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  ref: DecisionRef,
  links: Links,
  plan: Extract<CompensationPlan, { kind: 'previous_release' }>,
  r: Resolved,
): Promise<CompensationResult> {
  // 1. Claim: the rollback cannot share a transaction, so a pending row per step stops a second accept.
  const ids = new Map<string, string>();
  const claimed = await withAppendTx(ctx.pool, async (tx: Tx) => {
    for (const s of plan.steps) {
      const done = await takenRow(tx, orgId, `rollback:${s.decidedRunId}`);
      if (done) return takenOf(done);
    }
    const events = plan.steps.map((s) => {
      const id = randomUUID();
      ids.set(s.decidedRunId, id);
      return takenEvent(
        orgId,
        user,
        { kind: 'previous_release', key: `rollback:${s.decidedRunId}` },
        ref,
        links,
        r,
        'pending',
        { kind: 'previous_release', target: s.target },
        'Going back to the previous release has been asked for.',
        id,
      );
    });
    await ctx.store.append(events, { tx });
    return null;
  });
  if (claimed) return claimed;
  // 2. Ask for the rollback as the owner, exactly like "Go back to an earlier version".
  const runs: NonNullable<CompensationResult['runs']> = [];
  const refusals: string[] = [];
  for (const s of plan.steps) {
    const id = ids.get(s.decidedRunId) as string;
    let stepRuns: NonNullable<CompensationResult['runs']> = [];
    let failure: string | null = null;
    try {
      const out = await requestRollback(ctx, user, plan.projectId, {
        env: plan.env,
        runId: s.previousRunId,
        targets: [s.target],
      });
      stepRuns = out.runs.map((x) => ({ runId: x.runId, target: x.target, status: x.status }));
      if (!stepRuns.length || stepRuns.every((x) => x.status === 'refused'))
        failure = out.runs.find((x) => x.refusal)?.detail ?? out.message;
    } catch (err) {
      failure = refuse('previous_release', err).message;
    }
    runs.push(...stepRuns);
    if (failure) refusals.push(failure);
    const message =
      failure ??
      `${plan.projectKey} ${plan.env} on ${s.target}: back to ${sha7(s.previousCommit)} has been asked for.`;
    await ctx.store.append([
      {
        streamId: streamId.ceo(orgId),
        event: {
          type: 'CeoCompensationSettled',
          payload: {
            compensationId: id,
            orgId,
            status: failure ? 'failed' : 'done',
            result: { kind: 'previous_release', target: s.target, runs: stepRuns },
            message,
          },
        },
        actor: userActor(user.id),
        scope: orgScope(orgId),
      },
    ]);
  }
  if (refusals.length === plan.steps.length)
    return {
      kind: 'previous_release',
      status: 'refused',
      message: refusals.join(' '),
      runs,
      projectKey: plan.projectKey,
      env: plan.env,
    };
  return {
    kind: 'previous_release',
    status: 'created',
    message: `${plan.steps.map((s) => `${plan.projectKey} ${plan.env} on ${s.target}: back to ${sha7(s.previousCommit)}`).join('; ')} has been asked for${refusals.length ? ` (${refusals.join(' ')})` : ''}.`,
    runs,
    projectKey: plan.projectKey,
    env: plan.env,
  };
}

/**
 * Takes the way back on offer, after the correction is on record. Returns null when there is nothing to take; a command
 * that refuses becomes a `refused` result and never throws (the correction stands).
 */
export async function acceptCompensation(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  ref: DecisionRef,
  links: Links = {},
): Promise<CompensationResult | null> {
  const plan = await compensationPlan(ctx.pool, orgId, ref);
  if (!plan) return null;
  const r = await resolve(ctx.pool, orgId, ref);
  try {
    switch (plan.kind) {
      case 'revert_card':
        return await acceptRevert(
          ctx,
          user,
          orgId,
          ref,
          links,
          plan,
          r,
          String(
            r.decision?.what ?? (r.desk?.title as string | undefined) ?? r.action?.subject_label ?? 'a merge',
          ),
        );
      case 'hire_again':
        return await acceptHire(ctx, user, orgId, ref, links, plan, r);
      case 'previous_release':
        return await acceptRelease(ctx, user, orgId, ref, links, plan, r);
    }
  } catch (err) {
    return refuse(plan.kind, err);
  }
}

/** The way back taken for these decisions (for the history chips): rows keyed by any of the decision's ids. */
export async function compensationsFor(
  db: Queryable,
  orgId: string,
  ids: { actionIds?: string[]; decisionIds?: string[]; deskItemIds?: string[] },
): Promise<{
  byAction: Map<string, CompensationResult>;
  byDecision: Map<string, CompensationResult>;
  byDesk: Map<string, CompensationResult>;
}> {
  const out = {
    byAction: new Map<string, CompensationResult>(),
    byDecision: new Map<string, CompensationResult>(),
    byDesk: new Map<string, CompensationResult>(),
  };
  const a = ids.actionIds?.filter(Boolean) ?? [];
  const d = ids.decisionIds?.filter(Boolean) ?? [];
  const k = ids.deskItemIds?.filter(Boolean) ?? [];
  if (!a.length && !d.length && !k.length) return out;
  const list = await rows(
    db,
    `SELECT * FROM ceo_compensations WHERE org_id=$1 AND status IN ('pending','done')
        AND (action_id = ANY($2::uuid[]) OR involvement_decision_id = ANY($3::uuid[]) OR desk_item_id = ANY($4::uuid[]))
      ORDER BY created_at DESC`,
    [orgId, a, d, k],
  );
  for (const row of list) {
    const r = { ...takenOf(row), status: 'created' as const };
    if (row.action_id && !out.byAction.has(row.action_id as string))
      out.byAction.set(row.action_id as string, r);
    if (row.involvement_decision_id && !out.byDecision.has(row.involvement_decision_id as string))
      out.byDecision.set(row.involvement_decision_id as string, r);
    if (row.desk_item_id && !out.byDesk.has(row.desk_item_id as string))
      out.byDesk.set(row.desk_item_id as string, r);
  }
  return out;
}
