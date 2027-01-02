import {
  type BudgetDto,
  ComponentRulesSchema,
  DEFAULT_MAX_RUN_ENVIRONMENTS,
  DEFAULT_STOP_LOSS,
  DISK_GUARD_CAPABILITY,
  detectForgeKind,
  effectiveSignOff,
  isOrgManager,
  isOrgOperational,
  knownFailuresOf,
  LEGACY_CODE_V6_KEY,
  LocalTestServicesSchema,
  McpServerInfoSchema,
  type ProjectDetailResponse,
  type ProjectDto,
  parseWorkstationOverride,
  type RepoSyncReason,
  type RoleCatalogueEntrySchema,
  RUNNER_UPDATE_CHECK_CAPABILITY,
  RunnerUpdateCheckResultSchema,
  regressionScopeOf,
  repoTagUrl,
  reviewSettingsStatus,
  SHIFT_LIMIT_CAPABILITY,
  SizeUnitSchema,
  StopLossSettingsSchema,
  StoredRiskMapSchema,
  tagVersion,
  UNLIMITED_SHIFTS,
  type WorkstationDto,
} from '@aom/shared';
import type { z } from 'zod';
import { orgRoleOf, orgSuspended } from '../auth/org-context.ts';
import { pendingConversionOf } from '../commands/convert.ts';
import { hygieneDtos } from '../commands/hygiene.ts';
import { mcpServerCandidates } from '../commands/mcp-servers.ts';
import { loadPrReviewStatus } from '../commands/pr-only.ts';
import { sizeStatusDtoOf } from '../commands/pr-size-status.ts';
import { UPDATE_CHECK_MIN_INTERVAL_MS, UPDATE_CHECK_TIMEOUT_MS } from '../commands/update-check.ts';
import { heldCountsFor } from '../commands/workstation-holds.ts';
import { RUNNER_NOT_STARTED } from '../commands/workstation-setup.ts';
import type { Ctx } from '../context.ts';
import { budgetDto, canEditBudget, monthSpendByProject, orgCostCtx, seesAmounts } from '../costs/index.ts';
import { iso, one, type Row, rows } from '../db/sql.ts';
import { conflict, notFound } from '../errors.ts';
import { type EffectivePin, effectivePin } from '../platform-team/pins.ts';
import { releaseDocsPrepViewFor } from '../release/docs-prep.ts';
import { parseStoredPrReviewSettings } from '../review/repo-settings.ts';
import { reviewerTokenStates } from '../review/reviewer-gate.ts';
import { referenceRepoCandidates, referenceRepoDtos } from '../runner-gateway/read-repos.ts';
import {
  effectiveShiftLimit,
  platformShiftCap,
  SLOT_KINDS_SQL,
  shiftLimitSettingOf,
  shiftLimitSourceFor,
  shiftLimitSync,
  takesSlotSql,
} from '../runner-gateway/shift-limit.ts';
import {
  referenceWorkstationRepoDtos,
  type StoredWorkstationRepo,
  workstationRepoCandidates,
} from '../runner-gateway/workstation-repos.ts';
import { latestRecordedReplay } from './pr-replays.ts';
import { regressionCatalogsOf } from './regression-catalogs.ts';
import { usageLimitsFor } from './usage-limit.ts';

/** The department of a project's workflow (its type): the owner's own workflow first, else the built-in. */
export const PROJECT_DEPARTMENT_SQL = `(SELECT w.department FROM workflow_versions w
    WHERE w.key = p.workflow_key AND w.status = 'active' AND (w.org_id = p.org_id OR w.org_id IS NULL)
    ORDER BY (w.org_id IS NULL), w.version DESC LIMIT 1) AS department`;

/**
 * Do new cards of the project run the lean team flow? The newest active version of the project's workflow key (the
 * legacy key resolves as `code`) says so (`leanTeam`), the same version `resolveWorkflow` gives a new card.
 */
const LEAN_TEAM_SQL = `(SELECT COALESCE((w.definition->>'leanTeam')::boolean, false) FROM workflow_versions w
    WHERE w.key = (CASE WHEN p.workflow_key = '${LEGACY_CODE_V6_KEY}' THEN 'code' ELSE p.workflow_key END)
      AND w.status = 'active' AND w.project_id IS NULL AND (w.org_id = p.org_id OR w.org_id IS NULL)
    ORDER BY (w.org_id IS NULL), w.version DESC LIMIT 1) AS lean_team`;

/** Display name of whoever last changed the large-merge setting. */
const MERGE_CHANGED_BY_SQL = `(SELECT u.display_name FROM users u WHERE u.id = p.regression_scope_changed_by) AS regression_scope_changed_by_name,
  (SELECT u.display_name FROM users u WHERE u.id = p.merge_large_changed_by) AS merge_large_changed_by_name,
  (SELECT u.display_name FROM users u WHERE u.id = p.owner_approval_high_risk_changed_by) AS owner_approval_high_risk_changed_by_name`;

/** Display name of whoever paused the project by hand. */
const PAUSED_BY_SQL = `(SELECT u.display_name FROM users u WHERE u.id = p.paused_by) AS paused_by_name`;

const HAS_VAULT_SQL = `EXISTS (SELECT 1 FROM vaults v WHERE v.project_id = p.id
  OR (v.org_id = p.org_id AND v.kind = 'org' AND v.project_id IS NULL)) AS has_vault`;

/** Published research notes of the project (the Research tab shows when there are some). */
const PUBLISHED_NOTES_SQL = `(SELECT count(*)::int FROM research_publications rp WHERE rp.project_id = p.id AND rp.superseded_at IS NULL) AS published_notes`;

/** The project's account per provider or runtime other than Claude Code (S-A): `{ scope: { key, fallbackToMain } }`. */
const PROVIDER_ACCOUNTS_SQL = `(SELECT jsonb_object_agg(pa.scope, jsonb_build_object('key', pa.account_key, 'fallbackToMain', pa.fallback_to_main))
    FROM project_provider_accounts pa WHERE pa.project_id = p.id) AS provider_accounts`;

/** The project's review settings as stored: unset stays null (no defaults), with what the dependent checks miss. */
export function reviewSettingsOf(p: Row): NonNullable<ProjectDto['reviewSettings']> {
  const budget = Number.isInteger(p.size_budget) && p.size_budget >= 1 ? (p.size_budget as number) : null;
  const map = StoredRiskMapSchema.safeParse(p.risk_map).data ?? null;
  const review = {
    sizeBudget: budget,
    sizeUnit: SizeUnitSchema.safeParse(p.size_unit).data ?? null,
    riskMap: map && map.length > 0 ? map : null,
  };
  return { ...review, status: reviewSettingsStatus(review) };
}

export function toProjectDto(p: Row, myRole: 'owner' | 'manager'): ProjectDto {
  return {
    id: p.id,
    orgId: p.org_id,
    orgName: p.org_name ?? '',
    key: p.key,
    name: p.name,
    workflowKey: p.workflow_key,
    leanTeam: p.lean_team === true,
    department: p.department ?? null,
    rank: p.rank ?? null,
    branchPrefix: p.branch_prefix,
    workingBranch: p.working_branch,
    defaultCompletion: p.default_completion ?? 'merge',
    removeFinishedBranches: p.remove_finished_branches ?? true,
    prBranchPrefix: p.pr_branch_prefix ?? '',
    subCategories: p.sub_categories,
    vaultFolder: p.vault_folder,
    hasVault: p.has_vault ?? false,
    architecturalGlobs: p.architectural_globs,
    e2eGlobs: p.e2e_globs,
    status: p.status,
    mergeLargeWithoutApproval: p.merge_large_without_approval ?? false,
    ownerApprovalHighRisk: p.owner_approval_high_risk !== false,
    ownerApprovalHighRiskChanged: p.owner_approval_high_risk_changed_at
      ? {
          byName: p.owner_approval_high_risk_changed_by_name ?? 'unknown',
          at: iso(p.owner_approval_high_risk_changed_at) as string,
        }
      : null,
    mergeLargeChanged: p.merge_large_changed_at
      ? { byName: p.merge_large_changed_by_name ?? 'unknown', at: iso(p.merge_large_changed_at) as string }
      : null,
    maxConcurrentShifts: p.max_concurrent_shifts ?? null,
    prReviewDailyCap: (p.pr_review_daily_cap as number | undefined) ?? 20,
    stopLoss: StopLossSettingsSchema.safeParse(p.stop_loss).data ?? DEFAULT_STOP_LOSS,
    reviewSettings: reviewSettingsOf(p),
    fullSuiteAfterFinalize: p.full_suite_after_finalize ?? true,
    postMergeUnits: p.post_merge_units ?? true,
    mergeCheck: p.merge_check_enabled !== false,
    postMergeKnownFailures: knownFailuresOf(p.post_merge_known_failures),
    regressionLoop: p.regression_loop ?? false,
    regressionScope: regressionScopeOf(p.regression_scope),
    regressionScopeChanged: p.regression_scope_changed_at
      ? {
          byName: p.regression_scope_changed_by_name ?? 'unknown',
          at: iso(p.regression_scope_changed_at) as string,
        }
      : null,
    reviewTargets: {
      precisionTarget: p.review_precision_target == null ? null : Number(p.review_precision_target),
      effortTargetHoursPerWeek:
        p.review_effort_target_hours == null ? null : Number(p.review_effort_target_hours),
      replayId: p.review_targets_replay_id ?? null,
      setAt: iso(p.review_targets_set_at),
    },
    claudeAccount: { key: p.claude_account_key ?? null, fallbackToMain: p.claude_account_fallback ?? false },
    ...(p.provider_accounts && typeof p.provider_accounts === 'object'
      ? { providerAccounts: p.provider_accounts as NonNullable<ProjectDto['providerAccounts']> }
      : {}),
    ownerApprovalPolicy: p.owner_approval_policy ?? 'large_or_high_risk',
    designGate: p.design_gate === true,
    e2eAreas: p.e2e_areas ?? null,
    decisionsProjectOnly: p.decisions_project_only ?? false,
    testWithoutEnvironment: p.test_without_environment ?? false,
    manualQa: p.manual_qa ?? true,
    testServices: LocalTestServicesSchema.safeParse(p.test_services).data ?? [],
    designStep: p.design_step ?? false,
    mergeMainFirst: p.merge_main_first ?? true,
    investigationPath: p.investigation_path ?? 'docs/investigations',
    investigationLocation: p.investigation_location ?? 'repo',
    paused: p.paused_at
      ? {
          at: iso(p.paused_at) as string,
          byUserId: p.paused_by ?? null,
          byName: p.paused_by_name ?? 'an administrator',
          reason: p.pause_reason ?? null,
        }
      : null,
    createdAt: iso(p.created_at) as string,
    startedAs: p.started_as ?? p.workflow_key,
    convertedAt: iso(p.converted_at),
    publishedNotes: p.published_notes ?? 0,
    myRole,
  };
}

export async function listProjects(
  ctx: Ctx,
  userId: string,
  department?: string,
  status: 'active' | 'archived' | 'all' = 'active',
): Promise<ProjectDto[]> {
  const r = (
    await rows(
      ctx.pool,
      `SELECT p.*, pm.role AS my_role, o.name AS org_name, ${PROJECT_DEPARTMENT_SQL}, ${LEAN_TEAM_SQL}, ${MERGE_CHANGED_BY_SQL}, ${PAUSED_BY_SQL}, ${PUBLISHED_NOTES_SQL}, ${HAS_VAULT_SQL}, ${PROVIDER_ACCOUNTS_SQL}
         FROM projects p JOIN project_members pm
         ON pm.project_id = p.id AND pm.user_id = $1 AND pm.status = 'active'
         LEFT JOIN organizations o ON o.id = p.org_id
        WHERE ($2 = 'all' OR p.status = $2) AND p.kind = 'project'
          AND (o.id IS NULL OR o.status IN ('trial','active') OR o.owner_user_id = $1)
        ORDER BY p.org_id, p.rank NULLS LAST, p.created_at`,
      [userId, status],
    )
  ).filter((p) => !department || p.department === department);
  const budgets = await budgetsFor(ctx, userId, r);
  const limits = await usageLimitsFor(ctx, r);
  const counts = new Map(
    (
      await rows(
        ctx.pool,
        `SELECT project_id,
                count(*) FILTER (WHERE status NOT IN ('done','cancelled'))::int AS open,
                count(*) FILTER (WHERE status = 'blocked')::int AS blocked
           FROM cards WHERE project_id = ANY($1::uuid[]) GROUP BY project_id`,
        [r.map((p) => p.id)],
      )
    ).map((c) => [c.project_id as string, { open: c.open as number, blocked: c.blocked as number }]),
  );
  const setups = await setupsFor(ctx, userId, r);
  return r.map((p) => ({
    ...toProjectDto(p, p.my_role),
    budget: budgets.get(p.id) as BudgetDto,
    cardCounts: counts.get(p.id) ?? { open: 0, blocked: 0 },
    ...(limits.has(p.id) ? { usageLimit: limits.get(p.id) } : {}),
    ...(setups.has(p.id) ? { setup: setups.get(p.id) } : {}),
  }));
}

/**
 * The setup job of each project row that is not done, in one query. The job id and whether it needs the person only for
 * whoever may continue it (the rule of the bootstrap routes: its starter, or the organization's Owner and Admins);
 * everyone else learns only that the project is being set up.
 */
export async function setupsFor(
  ctx: Ctx,
  userId: string,
  projects: Row[],
): Promise<Map<string, NonNullable<ProjectDto['setup']>>> {
  const out = new Map<string, NonNullable<ProjectDto['setup']>>();
  if (!projects.length) return out;
  const jobs = await rows(
    ctx.pool,
    `SELECT j.id, j.project_id, j.org_id, j.started_by, j.state,
            EXISTS (SELECT 1 FROM bootstrap_steps s
                     WHERE s.job_id = j.id AND s.state = 'running' AND COALESCE(s.waiting_on_desk, 0) > 0) AS desk_wait
       FROM bootstrap_jobs j
      WHERE j.project_id = ANY($1::uuid[]) AND j.state <> 'done'`,
    [projects.map((p) => p.id)],
  );
  const manager = new Map<string, boolean>();
  for (const j of jobs) {
    const orgId = j.org_id as string;
    if (!manager.has(orgId))
      manager.set(orgId, isOrgManager({ orgRole: await orgRoleOf(ctx.pool, userId, orgId) }));
    const may = j.started_by === userId || manager.get(orgId) === true;
    out.set(
      j.project_id as string,
      may ? { jobId: j.id as string, needsYou: j.state === 'failed' || j.desk_wait === true } : {},
    );
  }
  return out;
}

/** The budget block (state, amounts for org members, the reset time) of each project row, one query per organization. */
export async function budgetsFor(ctx: Ctx, userId: string, projects: Row[]): Promise<Map<string, BudgetDto>> {
  const out = new Map<string, BudgetDto>();
  const now = ctx.clock.now();
  for (const orgId of new Set(projects.map((p) => p.org_id as string))) {
    const role = await orgRoleOf(ctx.pool, userId, orgId);
    const c = await orgCostCtx(ctx.pool, orgId);
    const mine = projects.filter((p) => p.org_id === orgId);
    // Always load the month's spend: the board shows it for projects without a budget too (#56).
    const spend = await monthSpendByProject(
      ctx.pool,
      c,
      now,
      mine.map((p) => p.id),
    );
    for (const p of mine)
      out.set(
        p.id,
        budgetDto(p, spend.get(p.id) ?? 0, c, now, {
          canEdit: canEditBudget(role),
          showAmounts: seesAmounts(role),
        }),
      );
  }
  return out;
}

/** The last "pull request from the working branch to the main branch" asked for a repository, as the settings show it. */
/** The newest release: published through Guildwise, else the newest release tag the last read saw. */
function lastReleaseOf(
  r: Record<string, any>,
  ships: Record<string, any>[],
  facts: Record<string, any> | undefined,
) {
  const sh = ships
    .filter((s) => s.repo_id === r.id && s.status === 'published')
    .sort((a, b) => (b.published_at?.getTime?.() ?? 0) - (a.published_at?.getTime?.() ?? 0))[0];
  if (sh)
    return {
      version: sh.version as string,
      tag: (sh.tag_name ?? `v${sh.version}`) as string,
      tagUrl: (sh.tag_url ?? null) as string | null,
      releaseUrl: (sh.release_url ?? null) as string | null,
      releasePage: sh.release_state ? sh.release_state !== 'none' : null,
      at: iso(sh.published_at) as string,
      source: 'guildwise' as const,
    };
  const tag = facts?.last_tag as string | undefined;
  const version = tag ? tagVersion(tag) : null;
  if (!tag || !version) return null;
  return {
    version,
    tag,
    tagUrl: repoTagUrl(r.remote_url, tag, r.forge_kind ?? null),
    releaseUrl: null,
    releasePage: null,
    at: iso(facts?.updated_at) as string,
    source: 'tag' as const,
  };
}

function releasePrOf(r: Record<string, any> | undefined) {
  if (!r) return null;
  return {
    state: r.state as 'pending' | 'opened' | 'nothing' | 'failed',
    url: (r.url as string | null) ?? null,
    message: (r.message as string | null) ?? null,
    at: iso(r.updated_at) as string,
  };
}

/** The second-reviewer switch and the replay that allows it (precision per reviewer, no longer blind once the replay is finished). */
async function secondReviewerDto(ctx: Ctx, p: Row): Promise<NonNullable<ProjectDto['secondReviewer']>> {
  const replay = await latestRecordedReplay(ctx.pool, p.id as string);
  const precisionOf = (who: 'first' | 'second') =>
    replay?.result.reviewers.find((r) => r.reviewer === who)?.precision ?? null;
  return {
    enabled: p.pr_review_second_reviewer === true,
    replayId: replay?.id ?? null,
    replayRecordedAt: replay?.finishedAt ?? null,
    precision: replay ? { first: precisionOf('first'), second: precisionOf('second') } : null,
  };
}

export async function getProjectDetail(
  ctx: Ctx,
  userId: string,
  projectId: string,
): Promise<ProjectDetailResponse> {
  const p = await one(
    ctx.pool,
    `SELECT p.*, pm.role AS my_role, o.name AS org_name, o.status AS org_status, o.owner_user_id AS org_owner,
            ${PROJECT_DEPARTMENT_SQL}, ${LEAN_TEAM_SQL}, ${MERGE_CHANGED_BY_SQL}, ${PAUSED_BY_SQL}, ${PUBLISHED_NOTES_SQL}, ${HAS_VAULT_SQL}, ${PROVIDER_ACCOUNTS_SQL} FROM projects p JOIN project_members pm
       ON pm.project_id = p.id AND pm.user_id = $1 AND pm.status = 'active'
       LEFT JOIN organizations o ON o.id = p.org_id WHERE p.id = $2`,
    [userId, projectId],
  );
  if (!p) throw notFound('project not found');
  if (p.kind === 'interest')
    throw conflict('managed_by_interest', 'this is an interest: manage it on the Interests page');
  if (p.org_status && !isOrgOperational(p.org_status) && p.org_owner !== userId)
    throw orgSuspended({ name: p.org_name ?? 'The organization', status: p.org_status });
  const orgOwner = p.org_owner === userId;
  const repos = await rows(
    ctx.pool,
    'SELECT * FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY name',
    [projectId],
  );
  const questions = await rows(
    ctx.pool,
    `SELECT id, data->>'repoId' AS repo_id FROM desk_items
      WHERE project_id=$1 AND subkind='working_branch' AND status='open' AND triage <> 'pending' ORDER BY created_at`,
    [projectId],
  );
  const prRequests = await rows(
    ctx.pool,
    `SELECT DISTINCT ON (repo_id) * FROM repo_pr_requests WHERE project_id=$1 ORDER BY repo_id, created_at DESC`,
    [projectId],
  );
  const liveProposals = await rows(
    ctx.pool,
    `SELECT id, project_id, repo_id, state, desk_item_id, version, last_tag FROM release_proposals WHERE project_id=$1 AND state IN ('proposed','approved')`,
    [projectId],
  );
  // Release prep (docs and videos): the gate view per live proposal; absent (undefined) when the switch is off.
  const docsPrepViews = new Map<string, Awaited<ReturnType<typeof releaseDocsPrepViewFor>>>();
  for (const lp of liveProposals) docsPrepViews.set(lp.id, await releaseDocsPrepViewFor(ctx.pool, lp));
  const ships = await rows(
    ctx.pool,
    `SELECT id, repo_id, version, status, step, commit_sha, error, payload, updated_at, land_mode, pr_url, step_message,
            tag_name, tag_url, release_url, release_state, published_at, alert_desk_item_id
       FROM release_ships WHERE project_id=$1`,
    [projectId],
  );
  const releaseFacts = await rows(
    ctx.pool,
    `SELECT f.project_repo_id, f.facts->'lastTag'->>'name' AS last_tag, f.updated_at
       FROM repo_release_facts f JOIN project_repos pr ON pr.id = f.project_repo_id WHERE pr.project_id=$1 AND f.state='ready'`,
    [projectId],
  );
  const clones = await rows(
    ctx.pool,
    `SELECT rc.*, w.name AS workstation_name FROM repo_clones rc JOIN workstations w ON w.id = rc.workstation_id
      WHERE rc.project_id=$1 AND w.status='active' ORDER BY w.name`,
    [projectId],
  );
  const syncRows = await rows(
    ctx.pool,
    `SELECT s.*, w.name AS workstation_name, (w.user_id = $2) AS mine
       FROM repo_sync_status s JOIN workstations w ON w.id = s.workstation_id
       JOIN project_repos pr ON pr.id = s.project_repo_id
      WHERE pr.project_id=$1 AND w.status='active' ORDER BY w.name`,
    [projectId, userId],
  );
  const envs = await rows(
    ctx.pool,
    `SELECT pe.*, w.name AS workstation_name FROM project_environments pe JOIN workstations w ON w.id = pe.workstation_id
      WHERE pe.project_id=$1 AND w.status='active' ORDER BY w.name`,
    [projectId],
  );
  const members = await rows(
    ctx.pool,
    `SELECT pm.*, u.display_name, u.email FROM project_members pm JOIN users u ON u.id = pm.user_id
      WHERE pm.project_id=$1 AND pm.status <> 'removed' ORDER BY pm.role DESC, u.display_name`,
    [projectId],
  );
  const history = await rows(
    ctx.pool,
    `SELECT e.payload, e.created_at, u.display_name AS by_name FROM events e
       LEFT JOIN users u ON u.id = (e.payload->>'changedBy')::uuid
      WHERE e.type = 'ProjectMergePolicyChanged' AND e.project_id = $1 ORDER BY e.seq DESC LIMIT 20`,
    [projectId],
  );
  const approvalHistory = await rows(
    ctx.pool,
    `SELECT e.type, e.payload, e.created_at, u.display_name AS by_name FROM events e
       LEFT JOIN users u ON u.id = (e.payload->>'changedBy')::uuid
      WHERE e.type IN ('ProjectHighRiskApprovalChanged', 'ProjectMergePolicyChanged') AND e.project_id = $1
      ORDER BY e.seq DESC LIMIT 20`,
    [projectId],
  );
  const limit = (await usageLimitsFor(ctx, [p])).get(p.id);
  const prReviewStatus = await loadPrReviewStatus(ctx.pool, projectId);
  const reviewerTokens = await reviewerTokenStates(
    ctx.pool,
    repos.filter((r) => r.pr_only).map((r) => r.id as string),
  );
  const localNames = new Map<string, string>(
    (
      await rows(ctx.pool, 'SELECT id, name FROM workstations WHERE id = ANY($1::uuid[])', [
        repos.map((r) => r.local_workstation_id).filter(Boolean),
      ])
    ).map((w) => [w.id as string, w.name as string]),
  );
  const moves = new Map<string, Row>();
  for (const r of repos) {
    const m = await one(
      ctx.pool,
      'SELECT id, status, error, target_name, updated_at FROM repo_moves WHERE project_repo_id=$1 ORDER BY created_at DESC LIMIT 1',
      [r.id],
    );
    if (m) moves.set(r.id as string, m);
  }
  const regressionCatalogs = await regressionCatalogsOf(ctx.pool, projectId);
  return {
    regressionCatalogs,
    project: {
      ...toProjectDto(p, p.my_role),
      secondReviewer: await secondReviewerDto(ctx, p),
      sizeStatus: await sizeStatusDtoOf(ctx.pool, p.id),
      pendingConversion: await pendingConversionOf(ctx.pool, p),
      budget: (await budgetsFor(ctx, userId, [p])).get(p.id) as BudgetDto,
      ...(limit ? { usageLimit: limit } : {}),
    },
    repos: repos.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      name: r.name,
      remoteUrl: r.remote_url,
      remoteUrlNormalized: r.remote_url_normalized,
      workingBranch: r.working_branch,
      removedAt: iso(r.removed_at),
      projectPath: r.project_path ?? null,
      accessMethod: r.access_method ?? null,
      prOnly: r.pr_only ?? false,
      local: r.local_workstation_id
        ? {
            workstationId: r.local_workstation_id,
            workstationName: localNames.get(r.local_workstation_id) ?? '',
          }
        : null,
      move: moves.get(r.id)
        ? {
            id: moves.get(r.id)?.id,
            status: moves.get(r.id)?.status,
            error: moves.get(r.id)?.error ?? null,
            targetName: moves.get(r.id)?.target_name ?? null,
            at: iso(moves.get(r.id)?.updated_at) ?? '',
          }
        : null,
      signOff: r.sign_off ?? null,
      signOffEffective: effectiveSignOff(!!p.sign_off, r.sign_off),
      prReview: r.pr_only
        ? (prReviewStatus.get(r.id) ?? { waiting: 0, checkedAt: null, problem: null })
        : null,
      reviewerToken: r.pr_only ? (reviewerTokens.get(r.id) ?? 'missing') : null,
      mainBranch: r.main_branch ?? null,
      prReviewSettings: parseStoredPrReviewSettings(r.pr_review_settings),
      componentRules: ComponentRulesSchema.catch([]).parse(r.component_rules ?? []),
      workingBranchCreated: r.working_branch_created_at
        ? {
            at: iso(r.working_branch_created_at) as string,
            from: r.working_branch_created_from ?? '',
            pushed: r.working_branch_created_pushed ?? false,
          }
        : null,
      releasePr: releasePrOf(prRequests.find((q) => q.repo_id === r.id)),
      releaseProposal: (() => {
        const lp = liveProposals.find((q) => q.repo_id === r.id);
        if (!lp) return null;
        const sh = ships.find((q) => q.id === lp.id);
        return {
          state: lp.state,
          deskItemId: lp.desk_item_id,
          version: lp.version ?? null,
          ...(docsPrepViews.get(lp.id) ? { docsPrep: docsPrepViews.get(lp.id) } : {}),
          ship: sh
            ? {
                version: sh.version,
                status: sh.status,
                step: sh.step ?? null,
                commit: sh.commit_sha ?? null,
                error: sh.error ?? null,
                branch: (sh.payload as { workingBranch?: string } | null)?.workingBranch ?? null,
                updatedAt: iso(sh.updated_at) as string,
                landMode: sh.land_mode ?? null,
                prUrl: sh.pr_url ?? null,
                message: sh.step_message ?? null,
                tag: sh.tag_name ?? null,
                tagUrl: sh.tag_url ?? null,
                alertDeskItemId: sh.status === 'failed' ? (sh.alert_desk_item_id ?? null) : null,
              }
            : null,
        };
      })(),
      lastRelease: lastReleaseOf(
        r,
        ships,
        releaseFacts.find((f) => f.project_repo_id === r.id),
      ),
      releaseName: r.release_name ?? null,
      forge: r.forge_kind ?? detectForgeKind(r.remote_url),
      forgeOverride: r.forge_kind ?? null,
      knownBranches: r.known_branches ?? [],
      knownBranchesAt: iso(r.known_branches_at),
      workingBranchSetAt: iso(r.working_branch_set_at),
      branchQuestionId: questions.find((q) => q.repo_id === r.id)?.id ?? null,
      syncs: syncRows
        .filter((x) => x.project_repo_id === r.id)
        .map((x) => ({
          ...(syncDto(x) as NonNullable<ReturnType<typeof syncDto>>),
          workstationId: x.workstation_id,
          workstationName: x.workstation_name,
          canSync: !!x.mine,
        })),
      setup: clones
        .filter((c) => c.project_repo_id === r.id)
        .map((c) => ({
          workstationId: c.workstation_id,
          workstationName: c.workstation_name,
          state: c.state,
          detail: c.detail ?? null,
          localPath: c.local_path ?? null,
          updatedAt: iso(c.updated_at) as string,
        })),
    })),
    environments: envs.map((e) => ({
      workstationId: e.workstation_id,
      workstationName: e.workstation_name,
      state: e.state,
      summary: e.summary ?? null,
      report: e.report ?? null,
      updatedAt: iso(e.updated_at) as string,
    })),
    members: members.map((m) => ({
      userId: m.user_id,
      displayName: m.display_name,
      email: m.email,
      role: m.role,
      status: m.status,
    })),
    referenceRepos: await referenceRepoDtos(ctx.pool, projectId),
    referenceRepoCandidates:
      p.my_role === 'owner' ? await referenceRepoCandidates(ctx.pool, userId, p.org_id, projectId) : [],
    referenceWorkstationRepos: await referenceWorkstationRepoDtos(
      ctx.pool,
      (p.reference_workstation_repos ?? []) as StoredWorkstationRepo[],
    ),
    workstationRepoCandidates:
      p.my_role === 'owner' ? await workstationRepoCandidates(ctx.pool, userId, p.org_id) : [],
    mcpServers: (p.mcp_servers ?? []) as string[],
    canGrantMcpServers: orgOwner,
    mcpServerCandidates: orgOwner ? await mcpServerCandidates(ctx.pool, userId, p.org_id) : [],
    mergePolicyHistory: history.map((h) => ({
      enabled: h.payload.mergeLargeWithoutApproval === true,
      byName: h.by_name ?? 'unknown',
      at: iso(h.created_at) as string,
    })),
    ownerApprovalHistory: approvalHistory.map((h) => ownerApprovalHistoryEntry(h)),
  };
}

/**
 * One change of an owner-approval switch as the history shows it. The large switch is the inverse of "merge large
 * changes without my approval"; older merge-policy events carry no previous value, so it is taken as the opposite.
 */
export function ownerApprovalHistoryEntry(h: Row) {
  const byName = (h.by_name as string | null) ?? 'unknown';
  const at = iso(h.created_at) as string;
  if (h.type === 'ProjectHighRiskApprovalChanged')
    return {
      setting: 'high_risk' as const,
      from: h.payload.previous === true,
      to: h.payload.required === true,
      byName,
      at,
    };
  const to = h.payload.mergeLargeWithoutApproval !== true;
  const from = typeof h.payload.previous === 'boolean' ? !h.payload.previous : !to;
  return { setting: 'large' as const, from, to, byName, at };
}

/** The stored check of a working branch as the API shows it (null: never checked). */
export function syncDto(r: Row | undefined) {
  if (!r) return null;
  return {
    workingBranch: r.working_branch as string,
    state: r.state,
    ahead: Number(r.ahead),
    behind: Number(r.behind),
    dirty: !!r.dirty,
    onBranch: !!r.on_branch,
    checkedOutBranch: (r.checked_out_branch as string | null) ?? null,
    ...(r.detail ? { detail: r.detail as string } : {}),
    ...(r.reason ? { reason: r.reason as RepoSyncReason } : {}),
    ...(r.reason_message ? { reasonMessage: r.reason_message as string } : {}),
    checkedAt: iso(r.checked_at) as string,
  };
}

/**
 * Shifts running now and the limit in force (backlog #76): the owner's setting, else the runner's own value, under the
 * platform ceiling. Offline, only an explicit setting is known.
 */
type ShiftHolderDto = NonNullable<WorkstationDto['shifts']>['holders'][number];

export function shiftsDto(
  ctx: Ctx,
  w: Row,
  running: number,
  caps: Row | undefined,
  extra: { otherRunning?: number; holders?: ShiftHolderDto[] } = {},
): NonNullable<WorkstationDto['shifts']> {
  const conn = ctx.services.runners.isOnline(w.id) ? ctx.services.runners.get(w.id) : undefined;
  const setting = shiftLimitSettingOf(w);
  const effective = conn
    ? conn.maxShifts
    : setting !== null
      ? effectiveShiftLimit(ctx, setting, undefined)
      : null;
  const unlimited = effective !== null && effective >= UNLIMITED_SHIFTS;
  const source = conn
    ? (conn.limitSource ?? shiftLimitSourceFor(ctx, setting))
    : setting !== null
      ? shiftLimitSourceFor(ctx, setting)
      : null;
  const sync = shiftLimitSync(conn);
  const enforced =
    conn?.reportsShiftLimit && conn.enforcedMaxShifts !== undefined && conn.enforcedAt
      ? {
          limit: conn.enforcedMaxShifts >= UNLIMITED_SHIFTS ? null : conn.enforcedMaxShifts,
          source: conn.enforcedSource ?? ('local_fallback' as const),
        }
      : null;
  return {
    running,
    limit: effective === null || unlimited ? null : effective,
    setting,
    unlimited,
    platformCap: platformShiftCap(ctx),
    runnerLimit: conn?.reportedMaxShifts ?? null,
    supported: caps ? ((caps.capabilities ?? []) as string[]).includes(SHIFT_LIMIT_CAPABILITY) : null,
    source,
    enforced,
    sync,
    otherRunning: extra.otherRunning ?? 0,
    holders: extra.holders ?? [],
  };
}

/** Low disk state from the runner's last `disk.status` (offline or no report: unknown, never low). */
export function diskDto(ctx: Ctx, w: Row, caps: Row | undefined): NonNullable<WorkstationDto['disk']> {
  const conn = ctx.services.runners.isOnline(w.id) ? ctx.services.runners.get(w.id) : undefined;
  const d = conn?.disk;
  const state = !d
    ? 'unknown'
    : d.hold
      ? 'paused'
      : d.level === 'warning' || d.level === 'stop'
        ? 'warning'
        : d.level;
  return {
    state,
    freeBytes: d?.freeBytes ?? null,
    warnBytes: d?.warnBytes ?? null,
    stopBytes: d?.stopBytes ?? null,
    resumeBytes: d?.resumeBytes ?? null,
    measuredAt: d?.measuredAt ?? null,
    readingFailed: !!d?.readingError,
    setting: {
      warnGb: w.disk_warn_gb == null ? null : Number(w.disk_warn_gb),
      stopGb: w.disk_stop_gb == null ? null : Number(w.disk_stop_gb),
    },
    supported: caps ? ((caps.capabilities ?? []) as string[]).includes(DISK_GUARD_CAPABILITY) : null,
  };
}

function updateCheckDto(
  stored: { requestedAt?: string; result?: { at?: string } & Record<string, unknown> } | null,
  supported: boolean | null,
  now: Date,
): NonNullable<WorkstationDto['updateCheck']> {
  const requestedAt = stored?.requestedAt ?? null;
  const parsed = stored?.result ? RunnerUpdateCheckResultSchema.safeParse(stored.result) : null;
  const at = typeof stored?.result?.at === 'string' ? stored.result.at : null;
  const result = parsed?.success && at ? { ...parsed.data, at } : null;
  const answered = !!result && !!requestedAt && result.at >= requestedAt;
  const age = requestedAt ? now.getTime() - Date.parse(requestedAt) : 0;
  return {
    supported,
    state: !requestedAt || answered ? 'idle' : age > UPDATE_CHECK_TIMEOUT_MS ? 'timed_out' : 'checking',
    requestedAt,
    nextAllowedAt: requestedAt
      ? new Date(Date.parse(requestedAt) + UPDATE_CHECK_MIN_INTERVAL_MS).toISOString()
      : null,
    result,
  };
}

/**
 * 1.10.0 (R18-S): the runner's own decisions as it reports them (live from the connection; the start-up refusal from the
 * row, since the runner exits after reporting it).
 */
export function localAuthorityDto(ctx: Ctx, w: Row): NonNullable<WorkstationDto['localAuthority']> {
  const conn = ctx.services.runners.isOnline(w.id) ? ctx.services.runners.get(w.id) : undefined;
  return {
    localPolicy: conn ? (conn.localPolicy ?? false) : null,
    setupPending: conn?.setupPending ?? false,
    startupRefused: conn ? (conn.startupRefused ?? null) : ((w.startup_refused as string | null) ?? null),
    held: conn?.heldItems ?? [],
    // easy-runner-setup: the copy-paste commands and the approvals page on the workstation
    steps: conn?.localSteps ?? [],
    cli: conn?.local?.cli ?? null,
    // offline: the short command it reported when it last connected (runnerCliPrefix validates it again)
    shortCli: conn ? (conn.local?.shortCli ?? null) : ((w.runner_short_cli as string | null) ?? null),
    windowPort: conn?.local && !conn.local.windowError ? (conn.local.windowPort ?? null) : null,
    windowError: conn?.local?.windowError ?? null,
  };
}

export async function workstationDtos(
  ctx: Ctx,
  where: string,
  params: unknown[],
): Promise<Array<WorkstationDto & { ownerEmail: string }>> {
  const list = await rows(
    ctx.pool,
    `SELECT w.*, u.email AS owner_email,
            (SELECT a.id FROM agents a WHERE a.workstation_id = w.id AND a.is_devops AND a.status = 'active' LIMIT 1) AS devops_agent_id
       FROM workstations w JOIN users u ON u.id = w.user_id WHERE ${where} ORDER BY w.paired_at`,
    params,
  );
  const pins = new Map<string, EffectivePin | null>();
  for (const w of list) pins.set(w.id, await effectivePin(ctx.pool, w.id));
  const paused = new Map(
    (
      await rows(
        ctx.pool,
        `SELECT w.id, count(*)::int AS n FROM workstations w JOIN platform_pauses pp ON pp.resumed_at IS NULL AND pp.workstation_id = w.id
          WHERE w.id = ANY($1::uuid[]) GROUP BY w.id`,
        [list.map((x) => x.id)],
      )
    ).map((r) => [r.id as string, Number(r.n)]),
  );
  const endpointSettings = await rows<{
    workstation_id: string;
    endpoint: string;
    max_shifts: number;
    context_tokens: number | null;
  }>(
    ctx.pool,
    `SELECT workstation_id, endpoint, max_shifts, context_tokens FROM workstation_endpoint_settings
      WHERE workstation_id = ANY($1::uuid[]) ORDER BY endpoint`,
    [list.map((x) => x.id)],
  );
  const repos = await rows(
    ctx.pool,
    `SELECT workstation_id, project_repo_id, local_path, reported_at FROM workstation_repos WHERE workstation_id = ANY($1::uuid[])`,
    [list.map((w) => w.id)],
  );
  const syncs = await rows(
    ctx.pool,
    `SELECT * FROM repo_sync_status WHERE workstation_id = ANY($1::uuid[])`,
    [list.map((w) => w.id)],
  );
  // One rule for what takes a slot (`takesShiftSlot`), as on the runner and in the dispatcher: chat and CEO turns are
  // counted apart.
  const running = await rows(
    ctx.pool,
    `SELECT workstation_id, count(*) FILTER (WHERE ${takesSlotSql()})::int AS n,
            count(*) FILTER (WHERE NOT (${SLOT_KINDS_SQL()}))::int AS other FROM shifts
      WHERE workstation_id = ANY($1::uuid[]) AND status <> 'ended' GROUP BY workstation_id`,
    [list.map((w) => w.id)],
  );
  const holderRows = await rows(
    ctx.pool,
    `SELECT s.workstation_id, s.id AS shift_id, s.kind, c.ref AS card_ref, a.name AS agent_name
       FROM shifts s LEFT JOIN cards c ON c.id = s.card_id LEFT JOIN agents a ON a.id = s.agent_id
      WHERE s.workstation_id = ANY($1::uuid[]) AND s.status <> 'ended' AND ${takesSlotSql('s')}
      ORDER BY s.started_at NULLS LAST, s.id`,
    [list.map((w) => w.id)],
  );
  const holdersOf = (id: string): ShiftHolderDto[] =>
    holderRows
      .filter((r) => r.workstation_id === id)
      .slice(0, 50)
      .map((r) => ({
        shiftId: r.shift_id,
        kind: r.kind,
        cardRef: r.kind === 'card' ? (r.card_ref ?? null) : null,
        agentName: r.agent_name ?? null,
      }));
  const hygiene = await hygieneDtos(ctx.pool, list as never);
  const caps = new Map<string, Row>(
    (
      await rows(
        ctx.pool,
        'SELECT workstation_id, capabilities, max_run_environments FROM workstation_capabilities WHERE workstation_id = ANY($1::uuid[])',
        [list.map((w) => w.id)],
      )
    ).map((c) => [c.workstation_id as string, c]),
  );
  const keys = new Map<string, string>(
    (
      await rows(
        ctx.pool,
        'SELECT workstation_id, key_id FROM workstation_keys WHERE workstation_id = ANY($1::uuid[])',
        [list.map((w) => w.id)],
      )
    ).map((k) => [k.workstation_id as string, k.key_id as string]),
  );
  const rightsCmds = new Map<string, Row>(
    (
      await rows(
        ctx.pool,
        `SELECT DISTINCT ON (workstation_id) workstation_id, status, last_error, created_at FROM runner_commands
          WHERE type='rights.verify' AND workstation_id = ANY($1::uuid[])
          ORDER BY workstation_id, created_at DESC, id DESC`,
        [list.map((w) => w.id)],
      )
    ).map((c) => [c.workstation_id as string, c]),
  );
  const nowMs = ctx.clock.now().getTime();
  const rightsCheck = (w: Row) => {
    const c = rightsCmds.get(w.id);
    const requestedAt = c ? iso(c.created_at) : null;
    if (!keys.has(w.id))
      return {
        state: 'unsupported' as const,
        // A runner announces its key when it connects: one that never connected has not started yet (UAT R25 F6).
        message: w.last_seen_at
          ? `This Guildwise app${w.runner_version ? ` (${w.runner_version})` : ''} is too old to check rights. Update the Guildwise app on the machine, then press Verify now.`
          : RUNNER_NOT_STARTED,
        requestedAt,
      };
    if (!c || c.status === 'done') return { state: 'idle' as const, message: null, requestedAt };
    if (c.status === 'failed')
      return {
        state: 'failed' as const,
        message: c.last_error ?? 'The Guildwise app could not check the rights.',
        requestedAt,
      };
    if (nowMs - +c.created_at > RIGHTS_CHECK_TIMEOUT_MS)
      return {
        state: 'timed_out' as const,
        message:
          'The Guildwise app did not answer. It may be offline, busy, or too old to know this check; update it if the problem stays.',
        requestedAt,
      };
    return { state: 'checking' as const, message: null, requestedAt };
  };
  const heldCounts = await heldCountsFor(
    ctx.pool,
    list.map((x) => x.id as string),
    ctx.clock.now(),
  );
  return list.map((w) => ({
    id: w.id,
    heldCount: heldCounts.get(w.id) ?? 0,
    userId: w.user_id,
    name: w.name,
    platform: w.platform,
    hostname: w.hostname,
    runnerVersion: w.runner_version,
    runnerBuild: w.runner_build ?? null,
    runnerBuiltAt: w.runner_build_stamp ? new Date(Number(w.runner_build_stamp)).toISOString() : null,
    runnerUpdate: w.runner_update ?? null,
    mode: w.mode === 'office' ? ('office' as const) : ('full' as const),
    officeReason: w.mode === 'office' ? (w.office_reason ?? null) : null,
    updateCheck: updateCheckDto(
      w.runner_update_check,
      caps.get(w.id)
        ? ((caps.get(w.id)?.capabilities ?? []) as string[]).includes(RUNNER_UPDATE_CHECK_CAPABILITY)
        : null,
      ctx.clock.now(),
    ),
    runnerPin: pins.get(w.id) ?? null,
    platformPauses: paused.get(w.id) ?? 0,
    modelOverride: parseWorkstationOverride(w.model_override),
    localEndpointSettings: endpointSettings
      .filter((s) => s.workstation_id === w.id)
      .map((s) => ({
        endpoint: s.endpoint,
        maxShifts: Number(s.max_shifts),
        contextTokens: s.context_tokens == null ? null : Number(s.context_tokens),
      })),
    status: w.status,
    connected: w.connected && w.status === 'active',
    lastSeenAt: iso(w.last_seen_at),
    runtimes: w.runtimes,
    repos: repos
      .filter((r) => r.workstation_id === w.id)
      .map((r) => ({
        projectRepoId: r.project_repo_id,
        localPath: r.local_path,
        reportedAt: iso(r.reported_at) as string,
        sync: syncDto(
          syncs.find((x) => x.workstation_id === r.workstation_id && x.project_repo_id === r.project_repo_id),
        ),
      })),
    pairedAt: iso(w.paired_at) as string,
    localAuthority: localAuthorityDto(ctx, w),
    devopsAccess: w.devops_access,
    devopsAgentId: w.devops_agent_id ?? null,
    hygiene: hygiene.get(w.id),
    keepsCode: ((caps.get(w.id)?.capabilities ?? []) as string[]).includes('local-repo:1'),
    runs: {
      capable: ((caps.get(w.id)?.capabilities ?? []) as string[]).includes('runs:1'),
      maxEnvironments:
        (caps.get(w.id)?.max_run_environments as number | null) ?? DEFAULT_MAX_RUN_ENVIRONMENTS,
    },
    rights: w.devops_rights ? { ...w.devops_rights, stale: !!w.devops_rights_stale } : null,
    rightsCheck: rightsCheck(w),
    disk: diskDto(ctx, w, caps.get(w.id)),
    shifts: shiftsDto(ctx, w, running.find((r) => r.workstation_id === w.id)?.n ?? 0, caps.get(w.id), {
      otherRunning: running.find((r) => r.workstation_id === w.id)?.other ?? 0,
      holders: holdersOf(w.id),
    }),
    git: { connections: w.git_connections ?? [], checkedAt: iso(w.git_checked_at) },
    jira: { status: w.jira_status ?? null, checkedAt: iso(w.jira_checked_at) },
    mcpServers: ((w.mcp_servers ?? []) as Array<Record<string, unknown>>).flatMap((s) => {
      const p = McpServerInfoSchema.safeParse(s);
      return p.success
        ? [
            {
              name: p.data.name,
              plugin: p.data.plugin,
              server: p.data.server,
              ...(p.data.authState ? { authState: p.data.authState } : {}),
            },
          ]
        : [];
    }),
    orgFolders: {
      folders: w.org_folders ?? [],
      errors: w.org_folder_errors ?? {},
      candidates: w.org_folder_candidates ?? [],
      checkedAt: iso(w.org_folders_checked_at),
    },
    toolchains: { items: w.toolchains ?? [], checkedAt: iso(w.toolchains_checked_at) },
    ownerEmail: w.owner_email,
  }));
}

/** How long a rights check may wait for the runner before the page calls it unanswered. */
const RIGHTS_CHECK_TIMEOUT_MS = 60_000;

export type RoleEntry = z.infer<typeof RoleCatalogueEntrySchema>;
