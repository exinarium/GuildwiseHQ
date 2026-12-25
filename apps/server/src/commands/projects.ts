import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  type AccountScope,
  AccountScopeSchema,
  type AddRepoRequest,
  type CreateProjectRequest,
  canCreateProject,
  isKeyScope,
  isOrgManager,
  isResearchStage,
  type KnownEnvFailure,
  KnownEnvFailuresSchema,
  knownFailuresOf,
  LocalTestServicesSchema,
  longAreaNameProblems,
  normalizeProjectPath,
  normalizeRegressionScope,
  normalizeRemoteUrl,
  ORG_ACCOUNT,
  type OrgRole,
  type PatchProjectRequest,
  type ProjectImpact,
  ProviderAccountKeySchema,
  type RegressionScope,
  type ReviewSettings,
  regressionScopeOf,
  type StopLossSettings,
  sameRegressionScope,
  sameRiskMap,
  streamId,
  validateRegressionScope,
  workflowUsesRepos,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { requireStepUp } from '../auth/step-up.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import { ensureBusinessWorkflows } from '../catalogue/business-workflows.ts';
import { resolveWorkflow } from '../catalogue/loader.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { assertWithinLimit } from '../orgs/limits.ts';
import { specifyStuckBugCards } from '../platform-team/intake.ts';
import { regressionCatalogsOf } from '../queries/regression-catalogs.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { eligibleProjectRepos } from '../runner-gateway/read-repos.ts';
import { type StoredWorkstationRepo, validateWorkstationRepos } from '../runner-gateway/workstation-repos.ts';
import { createLocalOrigin } from '../simulation/repos.ts';
import { releaseEvents } from './cards.ts';
import { queueAccountEnsure, resyncAccountNotices } from './claude-accounts.ts';
import { assertRemoteUrl, cardMessage, orgScope, projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { cancelConversionEvents } from './convert.ts';
import { addLocalRepoIn, assertNotLocalProject } from './local-repo.ts';
import { releaseMergeCheckQueue } from './merge-check-queue.ts';
import { cancelPhasesEvents } from './phases.ts';
import { refreshSizeStatuses } from './pr-size-status.ts';
import { ensureProjectVaultIn } from './vaults.ts';
import {
  assertRepoWorkstations,
  deliver,
  existingRepoCloneEvents,
  projectWorkstations,
  queueInitialCommit,
  recheckProjectEnvironment,
  repoSetupEvents,
  retryRepoSetup,
} from './workstation-setup.ts';

/** Only the organization's Owner and Admins create projects (owner decision 4). */
export async function createProject(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  input: CreateProjectRequest,
): Promise<string> {
  if (!canCreateProject({ orgRole: org.role }))
    throw forbidden('only the organization Owner and Admins can create projects');
  const projectId = randomUUID();
  let holder: string | undefined;
  await withAppendTx(ctx.pool, async (tx) => {
    holder = await createProjectIn(ctx, tx, user, org.id, input, projectId);
  });
  if (holder) deliver(ctx, [holder]);
  return projectId;
}

/**
 * The body of `createProject`, in the caller's transaction and with the project id chosen by the caller (the bootstrap
 * job reserves it at the start, so a re-run finds the project instead of making a second one). Returns the computer to
 * deliver to when a local repository was queued.
 */
export async function createProjectIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  orgId: string,
  input: CreateProjectRequest,
  projectId: string,
): Promise<string | undefined> {
  let holder: string | undefined;
  await assertWithinLimit(ctx, tx, orgId, 'projects');
  const workflowKey = input.workflowKey ?? ctx.config.defaultWorkflow;
  if (!(await resolveWorkflow(tx, orgId, workflowKey))) {
    throw badRequest('unknown_workflow', `workflow '${workflowKey}' does not exist`);
  }
  if (await one(tx, 'SELECT 1 FROM projects WHERE org_id=$1 AND key=$2', [orgId, input.key])) {
    throw conflict('project_key_taken', `project key ${input.key} is already in use`);
  }
  // "Commit as" asked up front (uat-runner-fixes-3 finding 6) is its own event, as when it is set in the settings.
  const { commitAs, code, ...created } = input;
  const wfDef = code ? await resolveWorkflow(tx, orgId, workflowKey) : undefined;
  if (code && wfDef && !workflowUsesRepos(wfDef.definition))
    throw badRequest('no_repositories', 'this workflow has no code to keep on a computer');
  await ctx.store.append(
    [
      {
        streamId: streamId.project(projectId),
        event: {
          type: 'ProjectCreated',
          payload: { projectId, orgId, createdByUserId: user.id, ...created, workflowKey },
        },
        actor: userActor(user.id),
        scope: projectScope(orgId, projectId),
      },
      ...(commitAs
        ? [
            {
              streamId: streamId.project(projectId),
              event: {
                type: 'ProjectCommitAsSet' as const,
                payload: { projectId, commitAs, setBy: user.id },
              },
              actor: userActor(user.id),
              scope: projectScope(orgId, projectId),
            },
          ]
        : []),
    ],
    { tx },
  );
  // Every project always has a vault (docs/design/project-graphs.md section 3): a local one if the owner gave none.
  await ensureProjectVaultIn(ctx, tx, projectId, 'created');
  // Every project offers the business card types from the start, whatever the organization's view.
  await ensureBusinessWorkflows(ctx, tx, orgId);
  // "Keep it on {computer} for now": the runner makes the local repository (no git host, no terminal).
  if (code) {
    const proj = await one(tx, 'SELECT id, org_id, key, name, working_branch FROM projects WHERE id=$1', [
      projectId,
    ]);
    if (proj) holder = await addLocalRepoIn(ctx, tx, proj as never, code.workstationId, user);
  }
  return holder;
}

/**
 * The Owner or an Admin orders the organization's active projects (drag and drop on the Projects page). `projectIds`
 * must name every active project of the organization exactly once; a list that is out of date (a project was added,
 * archived or deleted meanwhile) is refused with 409 so the page reloads. Archived projects keep their relative order
 * below the active ones. Appends one `ProjectsRanked` (nothing when the order did not change).
 */
export async function rankProjects(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectIds: string[],
): Promise<void> {
  if (!isOrgManager({ orgRole: org.role }))
    throw forbidden('only the organization Owner and Admins can rank the projects');
  await withAppendTx(ctx.pool, async (tx) => {
    // Serialize concurrent reorders of one organization: the rows are read under lock.
    const all = await rows<{ id: string; status: string; rank: number | null }>(
      tx,
      `SELECT id, status, rank FROM projects WHERE org_id=$1 AND kind='project'
        ORDER BY rank NULLS LAST, created_at, id FOR UPDATE`,
      [org.id],
    );
    const active = all.filter((p) => p.status === 'active');
    const given = new Set(projectIds);
    if (
      given.size !== projectIds.length ||
      projectIds.length !== active.length ||
      !active.every((p) => given.has(p.id))
    )
      throw conflict(
        'ranking_stale',
        'the projects changed since you loaded the page: reload it and order them again',
      );
    const order = [...projectIds, ...all.filter((p) => p.status !== 'active').map((p) => p.id)];
    if (order.every((id, i) => all[i]?.id === id)) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.org(org.id),
          event: {
            type: 'ProjectsRanked',
            payload: { orgId: org.id, projectIds: order, rankedBy: user.id, reason: 'manual' },
          },
          actor: userActor(user.id),
          scope: orgScope(org.id),
        },
      ],
      { tx },
    );
  });
}

async function ownedProject(tx: Parameters<typeof loadVisibleProject>[0], userId: string, projectId: string) {
  const p = await loadVisibleProject(tx, userId, projectId);
  if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
  return p;
}

export async function updateProject(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  changes: PatchProjectRequest,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    if (changes.workflowKey && changes.workflowKey !== p.workflow_key)
      throw badRequest(
        'use_convert',
        'change a project to another workflow with "Convert project" (it handles the open cards and the repositories)',
      );
    if (changes.workflowKey && !(await resolveWorkflow(tx, p.org_id, changes.workflowKey))) {
      throw badRequest('unknown_workflow', `workflow '${changes.workflowKey}' does not exist`);
    }
    if (changes.defaultCompletion === 'pr') await assertNotLocalProject(tx, projectId);
    if (Object.keys(changes).length === 0) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectUpdated', payload: { projectId, changes } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * "Merge large changes without my approval" (owner only; additional managers cannot): recorded as an event with who
 * and when. It does not touch approvals already waiting on the desk (they show a hint and can still be approved).
 */
export async function setMergePolicy(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  mergeLargeWithoutApproval: boolean,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    const previous = Boolean(p.merge_large_without_approval);
    if (previous === mergeLargeWithoutApproval) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectMergePolicyChanged',
            payload: { projectId, mergeLargeWithoutApproval, changedBy: user.id, previous },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * Owner approval for high-risk cards (project owner only, on by default). Turning it off needs a fresh step-up, asked
 * only after the owner check; turning it back on does not. Every change is an event with the old and new value.
 */
export async function setHighRiskApproval(
  ctx: Ctx,
  session: AuthSession,
  projectId: string,
  required: boolean,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, session.user.id, projectId);
    const previous = p.owner_approval_high_risk !== false;
    if (previous === required) return;
    if (!required) requireStepUp(ctx, session);
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectHighRiskApprovalChanged',
            payload: {
              projectId,
              required,
              previous,
              changedBy: session.user.id,
              ...(!required && session.secondFactorAt
                ? { stepUpAt: session.secondFactorAt.toISOString() }
                : {}),
            },
          },
          actor: userActor(session.user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * The project's review settings (size budget, unit, path-to-risk map): project owner only, whole-value replace, no
 * defaults. An empty map is stored as not set. Nothing is appended when the value is unchanged.
 */
export async function setReviewSettings(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  settings: ReviewSettings,
) {
  const sizeBudget = settings.sizeBudget ?? null;
  const sizeUnit = settings.sizeUnit ?? null;
  const riskMap =
    settings.riskMap && settings.riskMap.length > 0
      ? settings.riskMap.map((e) => ({ pattern: e.pattern, risk: e.risk }))
      : null;
  const changed = await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    const unchanged =
      (p.size_budget ?? null) === sizeBudget &&
      (p.size_unit ?? null) === sizeUnit &&
      // compared entry by entry: the stored jsonb does not keep the key order
      sameRiskMap(p.risk_map, riskMap);
    if (unchanged) return false;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectReviewSettingsSet',
            payload: { projectId, sizeBudget, sizeUnit, riskMap, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    return true;
  });
  // the hard size check follows the new budget and unit: ask for the open pull requests again and re-evaluate the stored ones
  if (changed) {
    await refreshSizeStatuses(ctx, { projectId, poll: true });
  }
}

/**
 * Project policy flags (Lean Team v3): decisions stay at project scope, test without an environment. The project's Owner
 * or an organization Owner/Admin may change them.
 */
export async function setProjectPolicy(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  req: { decisionsProjectOnly?: boolean | undefined; testWithoutEnvironment?: boolean | undefined },
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    const decisions =
      req.decisionsProjectOnly !== undefined &&
      req.decisionsProjectOnly !== (p.decisions_project_only ?? false)
        ? req.decisionsProjectOnly
        : undefined;
    const test =
      req.testWithoutEnvironment !== undefined &&
      req.testWithoutEnvironment !== (p.test_without_environment ?? false)
        ? req.testWithoutEnvironment
        : undefined;
    if (decisions === undefined && test === undefined) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectPolicySet',
            payload: {
              projectId,
              ...(decisions !== undefined ? { decisionsProjectOnly: decisions } : {}),
              ...(test !== undefined ? { testWithoutEnvironment: test } : {}),
              by: user.id,
            },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * "Rerun regression until it passes": the project's Owner or an organization Owner/Admin turns the regression loop on
 * or off (default off). With it on, a failed regression run is redeployed by DevOps and run again once its bugs merged.
 */
export async function setRegressionLoop(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  enabled: boolean,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    if ((p.regression_loop ?? false) === enabled) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectRegressionLoopSet', payload: { projectId, enabled, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * "Run the full unit suites after each merge": the project's Owner or an organization Owner/Admin turns the post-merge
 * unit run off or on (default on). Separate from the full E2E suite setting.
 */
export async function setPostMergeUnits(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  enabled: boolean,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    if ((p.post_merge_units ?? true) === enabled) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectPostMergeUnitsSet', payload: { projectId, enabled, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * "Test before the merge" (the merge check): on by default. Only the project owner switches it off or on; off, cards
 * land untested and failures are found only after the merge. Switching it off lands the cards waiting in the check.
 */
export async function setMergeCheck(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  enabled: boolean,
) {
  const sent = await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    if ((p.merge_check_enabled ?? true) === enabled) return [];
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectMergeCheckSet', payload: { projectId, enabled, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    // switched off: the cards waiting in the merge check land as today, with the run after the merge
    return enabled ? [] : await releaseMergeCheckQueue(ctx, tx, projectId);
  });
  for (const ws of new Set(sent))
    void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
}

/**
 * The known environment-only failures of the project (tests that always fail in a given environment): shown as known
 * after a merge, never a bug card. The project's Owner or an organization Owner/Admin edits the list.
 */
export async function setPostMergeKnownFailures(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  entries: Array<Omit<KnownEnvFailure, 'id'> & { id?: string | undefined }>,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    const parsed = KnownEnvFailuresSchema.safeParse(entries.map((e) => ({ ...e, id: e.id ?? randomUUID() })));
    if (!parsed.success)
      throw badRequest('invalid_known_failures', parsed.error.issues[0]?.message ?? 'invalid list');
    const list = parsed.data;
    const keys = new Set<string>();
    for (const e of list) {
      const k = `${e.repoId ?? '*'}|${e.suite.toLowerCase()}|${e.file}|${e.test}`;
      if (keys.has(k))
        throw badRequest('duplicate_known_failure', `"${e.file}" is listed twice for ${e.suite}`);
      keys.add(k);
    }
    const repoIds = [...new Set(list.flatMap((e) => (e.repoId ? [e.repoId] : [])))];
    if (repoIds.length > 0) {
      const found = await rows(
        tx,
        'SELECT id FROM project_repos WHERE project_id=$1 AND id = ANY($2::uuid[]) AND removed_at IS NULL',
        [projectId, repoIds],
      );
      if (found.length !== repoIds.length)
        throw badRequest('unknown_repo', 'a repository is not part of this project');
    }
    const row = await one(tx, 'SELECT post_merge_known_failures FROM projects WHERE id=$1', [projectId]);
    if (JSON.stringify(knownFailuresOf(row?.post_merge_known_failures)) === JSON.stringify(list)) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectPostMergeKnownFailuresSet',
            payload: { projectId, entries: list, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * "Run the full end-to-end test suite after each finished card": the project's Owner or an organization Owner/Admin
 * turns the automatic regression card spawned by finalize off or on (default on).
 */
export async function setFullSuite(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  enabled: boolean,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    if ((p.full_suite_after_finalize ?? true) === enabled) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectFullSuiteSet', payload: { projectId, enabled, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * "What the regression runs" (GWP-384): the project's Owner or an organization Owner/Admin chooses the parts (end-to-end
 * areas, Docker journeys, hosted build, unit suites, desktop app) a regression or full-suite run executes. A newly
 * switched-off area must be in the repository's listed areas. The change is recorded with who made it and when.
 */
export async function setRegressionScope(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  scope: RegressionScope,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    const next = normalizeRegressionScope(scope);
    const stored = regressionScopeOf(p.regression_scope);
    const catalogs = await regressionCatalogsOf(tx, projectId);
    const tooLong = longAreaNameProblems(next, stored, catalogs);
    if (tooLong.length) throw unprocessable('area_name_too_long', tooLong.join('; '));
    const problems = validateRegressionScope(next, stored, catalogs);
    if (problems.length) throw unprocessable('unknown_area', problems.join('; '));
    if (sameRegressionScope(next, stored)) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectRegressionScopeSet', payload: { projectId, scope: next, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * Names the Claude account the project's tickets run on (docs/design/claude-accounts.md): a key such as `work`, or null
 * for each workstation's main account, plus the switch "use the main account when this one is out" (off by default).
 * Only the project's Owner or an organization Owner/Admin. The key is queued for provisioning on the workstations
 * that serve the project (setting the same key again asks again: the owner's way to retry).
 */
export async function setClaudeAccount(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  setting: { accountKey: string | null; fallbackToMain: boolean },
) {
  const asked = await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    // A project on the main account has nothing to fall back from: the switch is stored off.
    const fallbackToMain = setting.accountKey ? setting.fallbackToMain : false;
    const same =
      (p.claude_account_key ?? null) === setting.accountKey &&
      (p.claude_account_fallback ?? false) === fallbackToMain;
    if (!same)
      await ctx.store.append(
        [
          {
            streamId: streamId.project(projectId),
            event: {
              type: 'ProjectClaudeAccountSet',
              payload: { projectId, accountKey: setting.accountKey, fallbackToMain, changedBy: user.id },
            },
            actor: userActor(user.id),
            scope: projectScope(p.org_id, projectId),
          },
        ],
        { tx },
      );
    const ids = setting.accountKey
      ? await queueAccountEnsure(tx, { id: p.id, org_id: p.org_id }, setting.accountKey)
      : [];
    return { ids, orgId: p.org_id as string };
  });
  await resyncAccountNotices(ctx, asked.orgId);
  for (const id of asked.ids)
    void Promise.resolve(ctx.services.gateway.deliverPending(id)).catch(() => undefined);
}

/**
 * Names the account the project's tickets run on for one provider or runtime (S-A, docs/design/discovery-boardroom-registry.md):
 * Codex or the Gemini CLI (a named login account), or a provider key (a named key account, or `org`, the organization's key,
 * whose monthly cap still applies). Null is the main account. Claude Code's choice is `setClaudeAccount`: the scope
 * `claude-code` goes there. Same authorisation as that one. Accounts are created on the workstation (Integrations > AI
 * runtime), so nothing is queued for the runners here. The fallback switch is stored off when there is no account.
 */
export async function setProviderAccount(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  scopeRaw: string,
  setting: { accountKey: string | null; fallbackToMain: boolean },
) {
  const parsed = AccountScopeSchema.safeParse(scopeRaw);
  if (!parsed.success) throw unprocessable('unknown_scope', `unknown provider or runtime: ${scopeRaw}`);
  const scope: AccountScope = parsed.data;
  if (scope === 'claude-code') {
    if (setting.accountKey === ORG_ACCOUNT)
      throw unprocessable('bad_account', 'Claude Code has no organization key account');
    return setClaudeAccount(ctx, user, org, projectId, setting);
  }
  const key = setting.accountKey;
  if (key !== null) {
    const named = ProviderAccountKeySchema.safeParse(key).success;
    if (!named && !(key === ORG_ACCOUNT && isKeyScope(scope)))
      throw unprocessable(
        'bad_account',
        key === ORG_ACCOUNT
          ? 'only a provider key can use the organization’s key'
          : 'an account name is lowercase letters, digits and dashes, starts with a letter, and is not "main"',
      );
  }
  const orgId = await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    const fallbackToMain = key ? setting.fallbackToMain : false;
    const cur = await one<{ account_key: string; fallback_to_main: boolean }>(
      tx,
      'SELECT account_key, fallback_to_main FROM project_provider_accounts WHERE project_id=$1 AND scope=$2',
      [projectId, scope],
    );
    const same =
      (cur?.account_key ?? null) === key && (cur ? cur.fallback_to_main : false) === fallbackToMain;
    if (!same)
      await ctx.store.append(
        [
          {
            streamId: streamId.project(projectId),
            event: {
              type: 'ProjectProviderAccountSet',
              payload: { projectId, scope, accountKey: key, fallbackToMain, changedBy: user.id },
            },
            actor: userActor(user.id),
            scope: projectScope(p.org_id, projectId),
          },
        ],
        { tx },
      );
    return p.org_id as string;
  });
  await resyncAccountNotices(ctx, orgId);
}

/**
 * Manual QA after Finalize (docs/design/manual-qa.md): the project's Owner or an organization Owner/Admin turns it off or on
 * (default on). Only cards that have not yet left Finalize are affected.
 */
export async function setManualQa(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  enabled: boolean,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    if ((p.manual_qa ?? true) === enabled) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectManualQaSet', payload: { projectId, enabled, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * The project's local test services (GWP-41): the loopback host:port pairs that build, review and test shifts may reach
 * from their sandbox. The project's Owner or an organization Owner/Admin sets the whole list; it takes effect from the
 * next shift. The list is validated again here, and an unchanged list appends nothing.
 */
export async function setTestServices(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string; role: OrgRole | null },
  projectId: string,
  services: unknown,
) {
  const parsed = LocalTestServicesSchema.safeParse(services);
  if (!parsed.success)
    throw badRequest('invalid_test_service', parsed.error.issues[0]?.message ?? 'invalid test service', {
      issues: parsed.error.issues,
    });
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    const orgAdmin = isOrgManager({ orgRole: org.role }) && org.id === p.org_id;
    if (p.my_role !== 'owner' && !orgAdmin)
      throw forbidden('only the project Owner or an organization Owner or Admin can do this');
    const current = LocalTestServicesSchema.safeParse(p.test_services).data ?? [];
    // compared field by field: the stored jsonb does not keep the key order
    const flat = (l: typeof current) => JSON.stringify(l.map((s) => [s.name, s.host, s.port]));
    if (flat(current) === flat(parsed.data)) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectTestServicesSet',
            payload: { projectId, services: parsed.data, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * Sets (or clears, with null) the cap on shifts running at once on the project, whatever the number of agents. Any
 * project member may change it (docs/design/restructure.md decision 11). Off by default.
 */
export async function setConcurrencyCap(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  cap: number | null,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if ((p.max_concurrent_shifts ?? null) === cap) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectConcurrencyCapSet', payload: { projectId, cap, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/** Sets (or clears, with null: the defaults) the project's stop-loss budget by card size. Any project member may change it. */
export async function setStopLoss(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  settings: StopLossSettings | null,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectStopLossSet', payload: { projectId, settings, by: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * The project owner picks the reference repositories: other repositories of the organization's active projects (that
 * the owner is a member of) whose code this project's agents may read, read-only, in card work and chats. The whole
 * list is replaced; an empty list clears it. Owner only.
 */
export async function setReferenceRepos(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoIds: string[],
  workstationRepos?: Array<{ workstationId: string; localKey: string }>,
): Promise<void> {
  const wanted = [...new Set(repoIds)];
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    if (wanted.length > 0) {
      // the same rule as the picker: org owners and admins any project of the organization, others their own projects
      const ok = await eligibleProjectRepos(tx, {
        userId: user.id,
        orgId: p.org_id,
        projectId,
        onlyIds: wanted,
      });
      const good = new Set(ok.map((r) => r.repoId));
      const bad = wanted.filter((id) => !good.has(id));
      if (bad.length > 0)
        throw badRequest(
          'invalid_reference_repo',
          'a reference repository must be a repository of another active project of this organization that you can see',
          { repoIds: bad },
        );
    }
    // Clones on workstations: omitted keeps what the project has.
    const storedWs = (p.reference_workstation_repos ?? []) as StoredWorkstationRepo[];
    let wsRepos = storedWs;
    if (workstationRepos) {
      const v = await validateWorkstationRepos(tx, {
        userId: user.id,
        orgId: p.org_id,
        wanted: workstationRepos,
        current: storedWs,
      });
      if (v.bad.length > 0)
        throw badRequest(
          'invalid_reference_repo',
          'a reference repository on a workstation must be a clone reported by one of your own workstations',
          { workstationRepos: v.bad },
        );
      wsRepos = v.ok;
    }
    const current = [...((p.reference_repo_ids ?? []) as string[])].sort();
    const key = (l: StoredWorkstationRepo[]) =>
      JSON.stringify(l.map((r) => `${r.workstationId}|${r.localKey}`).sort());
    if (JSON.stringify(current) === JSON.stringify([...wanted].sort()) && key(storedWs) === key(wsRepos))
      return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectReferenceReposSet',
            payload: { projectId, repoIds: wanted, workstationRepos: wsRepos, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

async function isSimulationOrg(db: Queryable, orgId: string): Promise<boolean> {
  return (await one(db, 'SELECT 1 FROM organizations WHERE id=$1 AND simulation', [orgId])) !== undefined;
}

export async function addRepo(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  input: AddRepoRequest,
): Promise<string> {
  let stations: string[] = [];
  const id = await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    if (isResearchStage(p.workflow_key))
      throw conflict(
        'research_stage_no_repos',
        'This project is still in the research stage: convert it to a delivery project first, then add repositories.',
      );
    await assertRepoWorkstations(tx, projectId);
    const repoId = await addRepoIn(ctx, tx, p, input, userActor(user.id));
    // The DevOps engineers put the repository on the project's workstations (clone it, or create it first).
    const repo = (await one(tx, 'SELECT * FROM project_repos WHERE id=$1', [repoId])) as Row;
    // A simulation organization's repository is a local throwaway one that already exists: nothing to create.
    const sim = await isSimulationOrg(tx, p.org_id);
    const events = await repoSetupEvents(tx, p, repo, {
      create: sim ? undefined : input.create,
      requestedBy: user.id,
    });
    if (events.length) await ctx.store.append(events, { tx });
    stations = (await projectWorkstations(tx, projectId)).map((w) => w.id);
    return repoId;
  });
  deliver(ctx, stations);
  return id;
}

/**
 * The `ProjectRepoAdded` for a repository, after the checks every way of adding one shares (a safe URL, not already
 * on the project). A removed repository with the same remote comes back under its old id.
 */
export async function repoAddedEvent(
  ctx: Ctx,
  tx: Tx,
  project: Row,
  input: AddRepoRequest,
  actor: Parameters<typeof ctx.store.append>[0][number]['actor'],
  /** Only the runner-made local repository path: the public API keeps refusing local paths. */
  opts: { localWorkstationId?: string } = {},
): Promise<{ repoId: string; event: AppendInput }> {
  // In a simulation organization the repository is a local throwaway origin on the server, whatever URL was typed:
  // nothing ever contacts GitHub or another host.
  if (await isSimulationOrg(tx, project.org_id)) {
    const origins = join(ctx.config.simulationDir, project.org_id, 'origin');
    input = { ...input, remoteUrl: await createLocalOrigin(origins, input.name) };
  } else if (!opts.localWorkstationId) assertRemoteUrl(ctx, input.remoteUrl);
  const normalized = normalizeRemoteUrl(input.remoteUrl);
  if (!normalized.includes('/'))
    throw badRequest('invalid_remote_url', 'remote URL must include a host and a path');
  const existing = await one(
    tx,
    'SELECT id, removed_at FROM project_repos WHERE project_id=$1 AND remote_url_normalized=$2',
    [project.id, normalized],
  );
  if (existing && !existing.removed_at)
    throw conflict('repo_exists', 'this repository is already added to the project');
  const repoId = (existing?.id ?? randomUUID()) as string;
  const projectPath = normalizeProjectPath(input.projectPath);
  return {
    repoId,
    event: {
      streamId: streamId.project(project.id),
      event: {
        type: 'ProjectRepoAdded',
        payload: {
          projectId: project.id,
          repoId,
          name: input.name,
          remoteUrl: input.remoteUrl,
          remoteUrlNormalized: normalized,
          workingBranch: input.workingBranch,
          ...(input.forge ? { forge: input.forge } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(input.accessMethod ? { accessMethod: input.accessMethod } : {}),
          ...(input.mainBranch ? { mainBranch: input.mainBranch } : {}),
          ...(opts.localWorkstationId ? { localWorkstationId: opts.localWorkstationId } : {}),
        },
      },
      actor,
      scope: projectScope(project.org_id, project.id),
    },
  };
}

/** Adds a repository to a project (the owner in settings, or an approved repository setup): one `ProjectRepoAdded`. */
export async function addRepoIn(
  ctx: Ctx,
  tx: Tx,
  project: Row,
  input: AddRepoRequest,
  actor: Parameters<typeof ctx.store.append>[0][number]['actor'],
  opts: { localWorkstationId?: string } = {},
): Promise<string> {
  const { repoId, event } = await repoAddedEvent(ctx, tx, project, input, actor, opts);
  await ctx.store.append([event], { tx });
  // Platform bug cards that stayed drafts for want of a repository are specified now.
  await specifyStuckBugCards(ctx, tx, project.id);
  return repoId;
}

export async function removeRepo(ctx: Ctx, user: AuthSession['user'], projectId: string, repoId: string) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    const r = await one(tx, 'SELECT removed_at FROM project_repos WHERE id=$1 AND project_id=$2', [
      repoId,
      projectId,
    ]);
    if (!r || r.removed_at) throw notFound('repository not found');
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectRepoRemoved', payload: { projectId, repoId } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

// --------------------------------------------------------------------------- archive, restore, delete

/** What archiving stops: shown in the confirmation dialog (any member may ask). */
export async function projectImpact(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
): Promise<ProjectImpact> {
  await loadVisibleProject(ctx.pool, user.id, projectId);
  const n = async (sql: string) => Number((await one(ctx.pool, sql, [projectId]))?.n ?? 0);
  return {
    activeShifts: await n(
      `SELECT count(*) AS n FROM shifts s JOIN cards c ON c.id = s.card_id
        WHERE c.project_id=$1 AND s.status <> 'ended'`,
    ),
    openCards: await n(
      `SELECT count(*) AS n FROM cards WHERE project_id=$1 AND status NOT IN ('done','cancelled')`,
    ),
    schedules: await n(`SELECT count(*) AS n FROM schedules WHERE project_id=$1 AND enabled`),
    openDeskItems: await n(`SELECT count(*) AS n FROM desk_items WHERE project_id=$1 AND status='open'`),
  };
}

/**
 * Archives a project (any active member). One append: `ProjectArchived`, then for each open card a claim release (the
 * runner gateway stops the shift on it) and `CardCancelled{cause:'project_archived'}`, `ScheduleUpdated{enabled:false}`
 * for each enabled schedule and `DeskItemResolved{dismissed}` for each open desk item. The cards' worktrees are removed
 * with `worktree.remove` (the branches are kept). Agents are not touched: the dispatcher simply finds no work for them.
 */
export async function archiveProject(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  /** The interest whose backing project this is: archiving it is the interest's own command. */
  opts: { interestId?: string } = {},
): Promise<void> {
  const workstations = new Set<string>();
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId, { allowInterest: !!opts.interestId });
    if (p.status === 'archived') throw conflict('already_archived', 'this project is already archived');
    const scope = projectScope(p.org_id, projectId);
    const actor = userActor(user.id);
    const events: AppendInput[] = [
      ...(opts.interestId
        ? [
            {
              streamId: streamId.interest(opts.interestId),
              event: { type: 'InterestArchived', payload: { interestId: opts.interestId, by: user.id } },
              actor,
              scope,
            } as AppendInput,
          ]
        : []),
      {
        streamId: streamId.project(projectId),
        event: { type: 'ProjectArchived', payload: { projectId, archivedBy: user.id } },
        actor,
        scope,
      },
    ];
    const cards = await rows(
      tx,
      `SELECT * FROM cards WHERE project_id=$1 AND status NOT IN ('done','cancelled') ORDER BY number FOR UPDATE`,
      [projectId],
    );
    const removed = new Set<string>();
    for (const card of cards) {
      events.push(
        ...releaseEvents(card, user.id, 'manual'),
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'CardCancelled',
            payload: { cardId: card.id, reason: 'Project archived', cause: 'project_archived' },
          },
          actor,
          scope,
        },
        cardMessage(card, { kind: 'system' }, 'system', `Closed: ${user.displayName} archived the project.`),
      );
      if (card.worktree_path && card.home_workstation_id) {
        const key = `${card.home_workstation_id}:${card.worktree_path}`;
        if (!removed.has(key)) {
          removed.add(key);
          workstations.add(card.home_workstation_id);
          await enqueueRunnerCommand(tx, card.home_workstation_id, 'worktree.remove', {
            repoId: card.repo_id ?? undefined,
            path: card.worktree_path,
            branchName: card.branch_name ?? undefined,
            deleteBranch: false,
          });
        }
      }
    }
    for (const s of await rows(tx, 'SELECT * FROM schedules WHERE project_id=$1 AND enabled FOR UPDATE', [
      projectId,
    ])) {
      events.push({
        streamId: streamId.schedule(s.id),
        event: {
          type: 'ScheduleUpdated',
          payload: {
            scheduleId: s.id,
            projectId,
            name: s.name,
            kind: s.kind,
            cron: s.cron,
            timezone: s.timezone,
            ...(s.card_template ? { cardTemplate: s.card_template } : {}),
            ...(s.trigger ? { trigger: s.trigger } : {}),
            ...(s.action ? { action: s.action } : {}),
            ...(s.owner_user_id ? { ownerUserId: s.owner_user_id } : {}),
            enabled: false,
            nextFireAt: null,
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      });
    }
    for (const d of await rows(tx, `SELECT id FROM desk_items WHERE project_id=$1 AND status='open'`, [
      projectId,
    ])) {
      events.push({
        streamId: streamId.desk(d.id),
        event: {
          type: 'DeskItemResolved',
          payload: {
            deskItemId: d.id,
            resolution: 'dismissed',
            note: 'The project was archived.',
            by: { kind: 'user', userId: user.id },
          },
        },
        actor,
        scope,
      });
    }
    // A conversion that waits for its repositories ends with the project.
    events.push(...(await cancelConversionEvents(tx, p, user.id, 'The project was archived.', false)));
    // Phases: pending follow-ups and BA tasks are cancelled (a running DevOps request is left to finish).
    events.push(...(await cancelPhasesEvents(tx, projectId, 'Project archived')));
    await ctx.store.append(events, { tx });
  });
  for (const ws of workstations) await ctx.services.gateway.deliverPending(ws);
}

/** Restores an archived project (any active member). Closed cards stay closed; schedules stay disabled. */
export async function restoreProject(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  opts: { interestId?: string } = {},
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId, { allowInterest: !!opts.interestId });
    if (p.status !== 'archived') throw conflict('not_archived', 'this project is not archived');
    if (!opts.interestId) await assertWithinLimit(ctx, tx, p.org_id, 'projects');
    await ctx.store.append(
      [
        ...(opts.interestId
          ? [
              {
                streamId: streamId.interest(opts.interestId),
                event: { type: 'InterestRestored', payload: { interestId: opts.interestId, by: user.id } },
                actor: userActor(user.id),
                scope: projectScope(p.org_id, projectId),
              } as AppendInput,
            ]
          : []),
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectRestored', payload: { projectId, restoredBy: user.id } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/**
 * Deletes an archived project permanently (owner only; the caller types the project key). Appends `ProjectDeleted`;
 * its projector removes every row of the project. Agents belong to the organization: one that was allowed on
 * this project only is kept but benched (empty allow-list), and one org-level desk notice names it. The vault folder is never touched.
 */
export async function deleteProject(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  confirmKey: string,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    if (p.status !== 'archived')
      throw conflict('not_archived', 'archive the project first: only an archived project can be deleted');
    if (confirmKey !== p.key) throw badRequest('key_mismatch', 'type the project key to confirm');
    const scope = projectScope(p.org_id, projectId);
    const events: AppendInput[] = [];
    events.push({
      streamId: streamId.project(projectId),
      event: {
        type: 'ProjectDeleted',
        payload: { projectId, key: p.key, name: p.name, deletedBy: user.id },
      },
      actor: userActor(user.id),
      scope,
    });
    // Agents allowed on this project only end up benched (empty allow-list). One org-level notice (it must not hang
    // on the project, whose desk items go with it) lists them so the manager can reassign them.
    const benched = await rows<{ name: string }>(
      tx,
      `SELECT name FROM agents WHERE allowed_project_ids = ARRAY[$1::uuid] AND status <> 'retired' ORDER BY name`,
      [projectId],
    );
    if (benched.length) {
      const deskItemId = randomUUID();
      const names = benched.map((a) => a.name);
      const many = names.length !== 1;
      events.push({
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: 'agents_benched',
            title: `${names.length} agent${many ? 's' : ''} benched: ${p.key} was deleted`,
            body: `${names.join(', ')} ${many ? 'were' : 'was'} allowed to work on ${p.name} (${p.key}) only. With the project gone the allow-list is empty, so ${many ? 'they take' : 'it takes'} no work. Open the agent's Projects dialog to reassign.`,
            options: [],
            blocking: false,
            pinned: false,
            affectedCardIds: [],
            askedBy: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(p.org_id),
      });
    }
    await ctx.store.append(events, { tx });
  });
}

/** The manager asks the DevOps engineers to try putting a repository on the project's workstations again. */
export async function retryRepoClone(ctx: Ctx, user: AuthSession['user'], projectId: string, repoId: string) {
  let stations: string[] = [];
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    await assertRepoWorkstations(tx, projectId);
    stations = await retryRepoSetup(ctx, tx, p, repoId, user.id);
  });
  deliver(ctx, stations);
}

/**
 * uat-runner-fixes-3 finding 5: the owner's one click on an empty repository: the runner that reported it makes the first
 * (empty) commit on the working branch and pushes it.
 */
export async function createInitialCommit(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  workstationId: string,
) {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await ownedProject(tx, user.id, projectId);
    await queueInitialCommit(tx, p, repoId, workstationId);
  });
  deliver(ctx, [workstationId]);
}

/** The manager asks to check the project's development environment again (after fixing something by hand). */
export async function recheckEnvironment(ctx: Ctx, user: AuthSession['user'], projectId: string) {
  await withAppendTx(ctx.pool, async (tx) => {
    await ownedProject(tx, user.id, projectId);
    // card 22: a repository a workstation of the project never got a `repo.clone` for is queued now
    const events: AppendInput[] = [];
    for (const w of await projectWorkstations(tx, projectId))
      events.push(...(await existingRepoCloneEvents(tx, w.id, w.user_id, { projectId })));
    if (events.length) await ctx.store.append(events, { tx });
  });
  await recheckProjectEnvironment(ctx, projectId);
  deliver(
    ctx,
    (await projectWorkstations(ctx.pool, projectId)).map((w) => w.id),
  );
}
