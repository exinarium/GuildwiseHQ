import { randomUUID } from 'node:crypto';
import {
  actingRoleFor,
  cardBranchName,
  getStage,
  isClassicVerdictWorkflow,
  MAIN_ACCOUNT,
  MENTION_WORK_HOLD_MS,
  SAME_REVIEWER_NOTE,
  streamId,
} from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { e2eRetestEvents } from '../commands/e2e-changes.ts';
import {
  cardUsage,
  limitReached,
  personGrantSinceLastBuild,
  REVIEW_ROUND_STAGES,
  stopLossBudget,
  stopLossEvents,
} from '../commands/stop-loss.ts';
import { POST_REVIEW_STAGES } from '../commands/verdict-binding.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { agentCapBlocked } from '../provider-keys/caps.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import { type AgentView, agentView, groupHoldSql, isCandidate, lastPreReviewerSql } from './candidates.ts';
import { dependencyStates, orderRecheckDueSql } from './dependencies.ts';
import { passedReviewSql, stackTopSql } from './stack.ts';

/**
 * How long a group's builder keeps the rest of it after its last build claim (hard clause, renewed on every claim; it only
 * holds while that builder is free or building in the group: candidates.ts groupHoldSql).
 */
export const GROUP_BUILDER_HOURS = 24;

export interface WorktreeClaim {
  repoId: string;
  remoteUrlNormalized: string;
  baseBranch: string;
  branchName: string;
  worktreePath: string;
  homeWorkstationId: string;
  created: boolean;
  /** No card branch yet (the dependencies have not landed): a read-only checkout of the working branch for the design. */
  readOnly?: boolean;
  /** The repository's main branch, when the owner named one (a missing working branch is created from it). */
  mainBranch?: string;
  /**
   * Build ahead: the card is (or is now cut as) a branch of its base card at `baseSha`. `mergeOnto`: this is the build
   * that resolves a conflicted update: the base card's commit to merge, or 'working' (its landing: origin's working tip).
   */
  stack?: {
    baseCardId: string;
    baseCardRef: string;
    baseBranch: string;
    baseSha: string;
    mergeOnto?: string;
  };
}

export interface ClaimResult {
  cardId: string;
  agentId: string;
  workstationId: string;
  shiftId: string;
  claimId: string;
  stage: string;
  overflow: boolean;
  worktree: WorktreeClaim | null;
  rebase: boolean;
  /** Merge the latest main branch first (before the worktree is created): see `ShiftStart.prepare.syncMain`. */
  syncMain?: { mainBranch?: string; workingBranch: string };
  /**
   * Bring the card branch up to date with origin's working branch before a build shift (a merge, by the runner, outside
   * the box): see `ShiftStart.prepare.updateBranch`. Absent: the branch is not moved.
   */
  updateBranch?: { workingBranch: string };
  /**
   * `aom git update-branch` during the shift: see `ShiftStart.prepare.updateBranchCommand`. `refused`: the command is
   * refused with that reason. Absent (a read-only checkout, no worktree): the command is not offered.
   */
  updateBranchCommand?: { workingBranch: string; refused?: 'stacked' | 'reviewed' | 'stage' };
  maxShiftMinutes: number;
  /** The Claude account the shift runs on; absent = main (docs/design/claude-accounts.md). */
  accountKey?: string;
}

export interface ClaimArgs {
  cardId: string;
  agentId: string;
  expectedStage: string;
  overflow?: boolean;
  /** The Claude account chosen for this shift (`main` or absent: the workstation's main account). */
  accountKey?: string;
}

/**
 * `name`, or `name-2`, `name-3`, ... : the first that no other card of the project uses as its branch (case-insensitive,
 * any status: finished branches can stay in the clone). The runner reuses an existing branch silently, so two cards from
 * the same ticket must never get the same name.
 */
export async function uniqueCardBranch(
  db: Queryable,
  projectId: string,
  cardId: string,
  name: string,
): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    const taken = await one(
      db,
      'SELECT 1 FROM cards WHERE project_id=$1 AND id<>$2 AND lower(branch_name)=lower($3) LIMIT 1',
      [projectId, cardId, candidate],
    );
    if (!taken) return candidate;
  }
}

/**
 * The branch of a card that has none yet: named by its work reference (cardBranchName), a ticket name made unique among
 * the project's cards. `fallbackReason`: the card's ticket could not be used, the name uses the internal ref.
 */
export async function newCardBranch(
  db: Queryable,
  prefix: string,
  card: { id: string; project_id: string; ref: string; title: string; fields?: unknown },
): Promise<{ name: string; fallbackReason?: string }> {
  const b = cardBranchName(prefix ?? '', card);
  if (!b.fromTicket)
    return b.fallbackReason ? { name: b.name, fallbackReason: b.fallbackReason } : { name: b.name };
  return { name: await uniqueCardBranch(db, card.project_id, card.id, b.name) };
}

/**
 * Exclusive claim (docs/ARCHITECTURE.md section 8.1). Runs under the global append lock; the conditional UPDATE is
 * the atomicity guarantee and does not depend on the lock. Returns null when the card was taken, moved or is not
 * (any longer) claimable by this agent. The caller sends `shift.start` after the transaction committed.
 */
export async function claim(ctx: Ctx, args: ClaimArgs): Promise<ClaimResult | null> {
  const overflow = args.overflow ?? false;
  const accountKey = args.accountKey && args.accountKey !== MAIN_ACCOUNT ? args.accountKey : undefined;
  return withAppendTx(ctx.pool, async (tx): Promise<ClaimResult | null> => {
    const own = await one(
      tx,
      `SELECT a.*, ws.runtimes, ws.connected, ws.model_override AS ws_model_override FROM agents a JOIN workstations ws ON ws.id = a.workstation_id
                 JOIN users wu ON wu.id = ws.user_id AND wu.status = 'active'
        WHERE a.id=$1 AND a.status='active' AND ws.status='active' AND ${wsServesOrgSql('ws', 'a.org_id')}`,
      [args.agentId],
    );
    if (!own) return null;
    // The workstation's switch decides the runtime the claim is checked against (GWP-462); the agent row is not written.
    const a = effectiveAgentRow(own as Row & { runtime: string; model: string });
    const runtime = (a.runtimes as Array<{ id: string; capabilities: string[] }>).find(
      (r) => r.id === a.runtime,
    );
    const view: AgentView = agentView(a, runtime?.capabilities ?? []);
    // The last guard (the overflow and preferred paths do not come through the dispatcher's agent list): no claim for an agent
    // whose model would spend the organization's key of a provider whose monthly cap is reached.
    if (await agentCapBlocked(tx, a as never, ctx.clock.now(), undefined, accountKey)) return null;
    if (!overflow) {
      const active = await one(
        tx,
        'SELECT count(*)::int AS n FROM cards WHERE claimed_by_agent_id=$1 AND claim_id IS NOT NULL',
        [a.id],
      );
      if (Number(active?.n) >= a.capacity) return null;
    }
    if (!(await isCandidate(tx, view, args.cardId, ctx.clock.now()))) return null;
    // An agent is working in this card's folder from a comment (@mention): the card waits for the next pass.
    if (
      await one(
        tx,
        `SELECT 1 FROM card_mentions WHERE card_id=$1 AND work AND status='running' AND created_at > $2 LIMIT 1`,
        [args.cardId, new Date(ctx.clock.now().getTime() - MENTION_WORK_HOLD_MS)],
      )
    )
      return null;
    // Stop-loss on shifts: a card that used its shift budget is parked for its architect instead of going round again.
    {
      const row = await one(tx, 'SELECT * FROM cards WHERE id=$1', [args.cardId]);
      if (row?.status === 'queued') {
        const usage = await cardUsage(tx, row.id);
        const budget = await stopLossBudget(tx, row);
        const isBuild = row.stage === 'build';
        const isReview = REVIEW_ROUND_STAGES.includes(row.stage);
        const granted = (isBuild || isReview) && (await personGrantSinceLastBuild(tx, row.id, row.stage));
        const limit = limitReached(usage, budget, {
          // A pass caused only by a real rebase conflict does not use a build pass, so the cap does not hold it back.
          buildPass: isBuild && !granted && !usage.pendingBuildPassFree,
          reviewStart: isReview && !granted,
        });
        if (limit) {
          const parked = await stopLossEvents(ctx, tx, row, limit, usage, budget);
          if (parked.length > 0) await ctx.store.append(parked, { tx });
          return null;
        }
      }
    }

    const now = ctx.clock.now();
    const claimId = randomUUID();
    const shiftId = randomUUID();
    const upd = await tx.query(
      `UPDATE cards SET claim_id=$5, claimed_by_agent_id=$2, claim_workstation_id=$3, claim_shift_id=$4,
              claimed_at=$6, lease_expires_at=$7, claim_overflow=$8, status='claimed', updated_at=$6
        WHERE id=$1 AND status='queued' AND claim_id IS NULL AND stage=$9
        RETURNING id`,
      [
        args.cardId,
        a.id,
        a.workstation_id,
        shiftId,
        claimId,
        now,
        new Date(now.getTime() + 3600_000),
        overflow,
        args.expectedStage,
      ],
    );
    if (upd.rowCount === 0) return null;

    const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [args.cardId])) as Record<string, any>;
    const wf = await loadWorkflowById(tx, card.workflow_version_id);
    const stage = wf ? getStage(wf.definition, card.stage) : undefined;
    const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Record<
      string,
      any
    >;

    let worktree: WorktreeClaim | null = null;
    let syncMain: ClaimResult['syncMain'];
    let branchFallback: { reason: string; name: string; ref: string } | undefined;
    // Planning (lean team) has no worktree of its own but reads the code: a read-only checkout of the working branch.
    if (stage && (stage.worktree !== 'none' || stage.id === 'planning') && card.repo_id) {
      const wcard = card.worktree_card_id
        ? ((await one(tx, 'SELECT * FROM cards WHERE id=$1', [card.worktree_card_id])) as Record<string, any>)
        : card;
      const repo = (await one(tx, 'SELECT * FROM project_repos WHERE id=$1', [card.repo_id])) as Record<
        string,
        any
      >;
      const path: string | null = wcard.worktree_path ?? null;
      // A card that already has a branch keeps it (in-flight cards are never renamed).
      const fresh = wcard.branch_name
        ? null
        : await newCardBranch(tx, project.branch_prefix, wcard as Parameters<typeof newCardBranch>[2]);
      branchFallback = fresh?.fallbackReason
        ? { reason: fresh.fallbackReason, name: fresh.name, ref: wcard.ref as string }
        : undefined;
      worktree = {
        repoId: repo.id,
        remoteUrlNormalized: repo.remote_url_normalized,
        // Suite cards run on the branch the completion action produced (pushed card branch), else the working branch.
        baseBranch:
          (path === null && typeof card.fields?.suiteBranch === 'string' && card.fields.suiteBranch) ||
          repo.working_branch ||
          project.working_branch,
        branchName: wcard.branch_name ?? (fresh?.name as string),
        worktreePath: path ?? '',
        homeWorkstationId: wcard.home_workstation_id ?? a.workstation_id,
        created: path === null,
        ...(repo.main_branch ? { mainBranch: repo.main_branch } : {}),
      };
      // The architect designing before the dependencies landed (backlog #80): no card branch, only a read-only checkout.
      if (
        path === null &&
        !card.worktree_card_id &&
        !card.investigation_only &&
        String(card.stage).startsWith('investigate') &&
        (await dependencyStates(tx, card.id)).some((d) => !d.landed && d.actsAs === 'code')
      )
        worktree.readOnly = true;
      if (stage.id === 'planning' && path === null && !card.worktree_card_id) worktree.readOnly = true;
      // Build ahead (stack.ts): a stacked card carries its base; a first build whose dependency passed review is cut from
      // that card's reviewed head, on that card's workstation (the candidate query proved it; read again here).
      if (!worktree.readOnly && !card.worktree_card_id) {
        const stack = await claimStack(tx, card, stage.id, worktree.created, a.workstation_id);
        if (stack) {
          worktree.stack = stack.spec;
          worktree.homeWorkstationId = stack.home;
        }
      }
      // Merge the latest main first: only when the card's worktree is created now (never on reuse), never for a card that
      // works in another card's worktree (bug children), and not when the main branch is the working branch.
      const mergeMain = card.merge_main_first ?? project.merge_main_first ?? true;
      if (
        stage.syncMainBefore &&
        mergeMain &&
        worktree.created &&
        !worktree.stack &&
        !worktree.readOnly &&
        !card.worktree_card_id &&
        repo.main_branch !== worktree.baseBranch
      )
        syncMain = {
          ...(repo.main_branch ? { mainBranch: repo.main_branch as string } : {}),
          workingBranch: worktree.baseBranch,
        };
    }

    // A build claim of a group card makes the claimer the group's builder (the first claim, a renewal, or a hand-over when
    // the holder was busy outside the group, paused or expired), except when the reservation still holds for another
    // builder: then the claim came through card affinity (a rework back to its builder) and the group stays put, so it
    // never alternates between builders while its holder is available.
    const groupBuild = !!card.group_id && stage?.claimRole === 'builder' && a.role_key === 'builder';
    // A stand-in (nobody of the stage's role is on the project: the reviewer tests, the BA plans) works the shift as the
    // stage role. Declared fallbacks keep their own role, as before.
    const actingRole = stage
      ? actingRoleFor(stage, a.role_key as string, card.investigation?.testsOnly === true)
      : null;
    // One reviewer on the team: the pre-reviewer also does the final review (preReviewGuard lets them). Say so on the card.
    const samePreReviewer =
      stage?.claimRole === 'reviewer' &&
      !!(await one(
        tx,
        `SELECT 1 AS same FROM cards c WHERE c.id = $1 AND ${lastPreReviewerSql('c')} = $2::uuid`,
        [card.id, a.id],
      ));
    const keepsHolder =
      groupBuild &&
      !!(await one(
        tx,
        `SELECT 1 AS held FROM cards c
           JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
          WHERE c.id = $1 AND EXISTS (SELECT 1 FROM ${groupHoldSql('$2::timestamptz')} AND g.builder_agent_id <> $3)`,
        [card.id, now, a.id],
      ));

    await ctx.store.append(
      [
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'CardClaimed',
            payload: {
              cardId: card.id,
              claimId,
              agentId: a.id,
              workstationId: a.workstation_id,
              shiftId,
              stage: card.stage,
              overflow,
              ...(accountKey ? { accountKey } : {}),
              ...(actingRole ? { actingRole } : {}),
              worktree:
                worktree && !worktree.readOnly
                  ? {
                      repoId: worktree.repoId,
                      baseBranch: worktree.baseBranch,
                      branchName: worktree.branchName,
                      worktreePath: worktree.worktreePath,
                      homeWorkstationId: worktree.homeWorkstationId,
                      created: worktree.created,
                    }
                  : null,
            },
          },
          actor: SYSTEM_ACTOR,
          scope: projectScope(card.org_id, card.project_id),
        },
        // lean team: the group's builder keeps the rest of the group (each build claim of a group card renews it, see
        // keepsHolder). A tester working a tests-only card's build stage (`aom design --tests-only`) never becomes it.
        ...(groupBuild && !keepsHolder
          ? [
              {
                streamId: streamId.project(card.project_id),
                event: {
                  type: 'GroupBuilderAssigned' as const,
                  payload: {
                    projectId: card.project_id,
                    groupId: card.group_id,
                    agentId: a.id,
                    cardId: card.id,
                    until: new Date(now.getTime() + GROUP_BUILDER_HOURS * 3600_000).toISOString(),
                  },
                },
                actor: SYSTEM_ACTOR,
                scope: projectScope(card.org_id, card.project_id),
              },
            ]
          : []),
        // The card's ticket could not name the branch: say so once, when the branch is created.
        ...(branchFallback && worktree?.created && !worktree.readOnly
          ? [
              cardMessage(
                card,
                { kind: 'system' },
                'system',
                `${branchFallback.reason}; the branch uses ${branchFallback.ref} instead: ${branchFallback.name}.`,
              ),
            ]
          : []),
        // A retest: entries an earlier tester reported as not made are open again for this tester.
        ...(card.stage === 'test' && (actingRole ?? a.role_key) === 'tester'
          ? e2eRetestEvents(card, shiftId)
          : []),
        ...(samePreReviewer ? [cardMessage(card, { kind: 'system' }, 'system', SAME_REVIEWER_NOTE)] : []),
        // Say who stands in, on the card.
        ...(actingRole
          ? [
              cardMessage(
                card,
                { kind: 'system' },
                'system',
                `${a.name} (${a.role_key}) works the ${card.stage} step as the ${actingRole}: nobody on this team is one.`,
              ),
            ]
          : []),
      ],
      { tx },
    );
    // A build sent back because an 'only the order' dependency landed after the card was verified starts on the working
    // branch with that code, so the build's handoff checks run on it (the rule holds until the next build handoff). Once
    // that rebase conflicted (a RebaseConflict after the latest re-check), the builder merges the working branch by hand
    // as in any conflict: rebasing again would only hit the same conflict on every claim.
    const recheckRebase =
      card.stage === 'build' &&
      worktree !== null &&
      !worktree.created &&
      !worktree.readOnly &&
      !card.worktree_card_id &&
      !!(await one(
        tx,
        `SELECT 1 AS due FROM cards c WHERE c.id = $1 AND ${orderRecheckDueSql('c')}
            AND NOT EXISTS (SELECT 1 FROM events rc WHERE rc.stream_id = $2 AND rc.type = 'RebaseConflict'
                              AND rc.seq > COALESCE((SELECT max(rd.seq) FROM events rd
                                                      WHERE rd.stream_id = $2 AND rd.type = 'DependencyRecheckDue'), 0))`,
        [card.id, streamId.card(card.id)],
      ));
    // A classic card with a review verdict is not rebased before the stages after the review: the reviewed commit is
    // the one that is tested and landed (the landing itself rebases), as in the lean team flow.
    const keepsReviewed = !!(
      wf &&
      isClassicVerdictWorkflow(wf.definition) &&
      card.reviewed_sha &&
      POST_REVIEW_STAGES.has(card.stage)
    );
    // A card built on another card's branch is never rebased onto the working branch: that would copy the base card's
    // commits onto it (its own update moves it: stack.ts). This wins over the order re-check and the stage's rule.
    const rebase = !worktree?.stack && (recheckRebase || ((stage?.rebaseBefore ?? false) && !keepsReviewed));
    // A build on a card branch cut earlier (a design made before the dependencies landed, a rework, a branch left in the
    // clone) is brought up to date with origin's working branch by the runner before the session, by a merge. Never for
    // a stacked card, one in another card's worktree or a read-only checkout, never when the pre-shift rebase already
    // runs, never on a classic card whose reviewed commit must stay. The runner skips it when nothing is to merge.
    const updateBranch: ClaimResult['updateBranch'] =
      card.stage === 'build' &&
      worktree !== null &&
      !worktree.readOnly &&
      !worktree.stack &&
      !card.worktree_card_id &&
      !rebase &&
      !keepsReviewed
        ? { workingBranch: worktree.baseBranch }
        : undefined;
    // The builder's in-shift `aom git update-branch`: the same rules as the update above, except the pre-shift rebase
    // (a build whose rebase ran may still update during the shift). A refusal travels with its reason.
    const updateBranchCommand: ClaimResult['updateBranchCommand'] =
      worktree !== null && !worktree.readOnly
        ? {
            workingBranch: worktree.baseBranch,
            ...(worktree.stack || card.worktree_card_id
              ? { refused: 'stacked' as const }
              : keepsReviewed
                ? { refused: 'reviewed' as const }
                : card.stage !== 'build'
                  ? { refused: 'stage' as const }
                  : {}),
          }
        : undefined;
    return {
      cardId: card.id,
      agentId: a.id,
      workstationId: a.workstation_id,
      shiftId,
      claimId,
      stage: card.stage,
      overflow,
      worktree,
      rebase,
      ...(syncMain ? { syncMain } : {}),
      ...(updateBranch ? { updateBranch } : {}),
      ...(updateBranchCommand ? { updateBranchCommand } : {}),
      maxShiftMinutes: stage?.maxShiftMinutes ?? 60,
      ...(accountKey ? { accountKey } : {}),
    };
  });
}

/**
 * The stack of a claim (build ahead on 'needs the code'): a stacked card's recorded base (or, for its conflict build,
 * the target of the conflicted move); or, for a first build with no card branch, the stack top that passed review and
 * lives on this workstation. Null: not stacked.
 */
export async function claimStack(
  tx: Queryable,
  card: Record<string, any>,
  stageId: string,
  created: boolean,
  workstationId: string,
): Promise<{ spec: NonNullable<WorktreeClaim['stack']>; home: string } | null> {
  if (card.stack_base_card_id) {
    const base = await one<Record<string, any>>(
      tx,
      'SELECT id, ref, branch_name, home_workstation_id FROM cards WHERE id=$1',
      [card.stack_base_card_id],
    );
    if (!base) return null;
    const onto = stageId === 'build' ? (card.stack_conflict_onto as string | null) : null;
    return {
      spec: {
        baseCardId: base.id,
        baseCardRef: base.ref,
        baseBranch: base.branch_name,
        // The conflict build starts on the base the branch contains; the brief names the target to merge. Its update
        // after the handoff then finds the target in the branch (up to date) and records it as the new base.
        baseSha: card.stack_base_sha as string,
        ...(onto ? { mergeOnto: onto } : {}),
      },
      home: card.home_workstation_id ?? base.home_workstation_id ?? workstationId,
    };
  }
  if (stageId !== 'build' || !created) return null;
  const top = await one<Record<string, any>>(
    tx,
    `SELECT t.id, t.ref, t.branch_name, t.head_sha, t.home_workstation_id FROM cards c JOIN cards t ON t.id = ${stackTopSql('c')}
      WHERE c.id = $1 AND ${passedReviewSql('t')} AND t.repo_id = c.repo_id AND t.branch_name IS NOT NULL
        AND t.home_workstation_id = $2`,
    [card.id, workstationId],
  );
  if (!top) return null;
  return {
    spec: { baseCardId: top.id, baseCardRef: top.ref, baseBranch: top.branch_name, baseSha: top.head_sha },
    home: top.home_workstation_id,
  };
}
