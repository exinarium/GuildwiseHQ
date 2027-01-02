import { randomUUID } from 'node:crypto';
import {
  CommitAsSchema,
  DESK_SUBKIND,
  DevOpsAccessSchema,
  type EnvironmentReport,
  EnvironmentReportSchema,
  effectiveSignOff,
  HELD_DENIED_REASON,
  HELD_EXPIRED_REASON,
  type OfficeReason,
  officeRefusal,
  parseRemote,
  type RepoCloneResult,
  RepoCloneResultSchema,
  RepoInitialCommitResultSchema,
  RightsReportSchema,
  SEAL_AAD_CAPABILITY,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { envCheckRepointEvents } from '../bootstrap/env-gate.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { conflict, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { postAsFieldFor } from './commit-as.ts';
import { projectScope, SYSTEM_ACTOR, userActor, userScope } from './common.ts';
import { orgToolPolicy, runnerHasToolManager } from './tools.ts';

/** The rights check of a runner that never connected (it announces its key when it does): it has not started yet. */
export const RUNNER_NOT_STARTED =
  'This Guildwise app has not started yet: it has never connected to the server. Start it on the computer (setup prints why it did not), then press Verify now.';

/**
 * What the DevOps engineer does on a workstation when a project changes (docs/RUNNER.md "Repository setup, toolchain
 * and rights"): put a repository added to a project on the project's workstations, make the toolchain ready before
 * build work, check the rights the manager ticked. The work is done by the runner (plain
 * code, commands `repo.clone`, `env.ensure`, `rights.verify`); the server queues the commands durably,
 * records the state as events and gates cards on the environment.
 */

/** A preparing environment older than this is asked again (a lost command or a crashed runner). */
export const PREPARE_STALE_MS = 45 * 60_000;

/**
 * The one rule linking a workstation to a project: its user is an active member of the project (invited and removed
 * rows do not count). Used wherever a workstation's report may touch a project (repository matching, the workstations
 * of a project, the first-branch check). Only ever called with literal column references or placeholders.
 */
export const activeMemberJoin = (projectCol: string, userCol: string): string =>
  `JOIN project_members pm ON pm.project_id = ${projectCol} AND pm.user_id = ${userCol} AND pm.status = 'active'`;

/**
 * SQL boolean: the user of workstation `workstationCol` is an active member of project `projectCol` (activeMemberJoin).
 * The one check of every runner report that names a project, one of its repositories or one of its vaults (GWP-536,
 * GWP-573). Only ever called with literal column references or placeholders.
 */
export const workstationMemberSql = (projectCol: string, workstationCol: string): string =>
  `EXISTS (SELECT 1 FROM workstations mw ${activeMemberJoin(projectCol, 'mw.user_id')} WHERE mw.id = ${workstationCol})`;

/** Is the workstation's user an active member of the project? False for an unknown workstation or project. */
export async function workstationIsProjectMember(
  db: Queryable,
  workstationId: string,
  projectId: string,
): Promise<boolean> {
  const r = await one<{ member: boolean }>(
    db,
    `SELECT ${workstationMemberSql('$2::uuid', '$1::uuid')} AS member`,
    [workstationId, projectId],
  );
  return r?.member === true;
}

/** Active workstations of the active members of a project: where its repositories belong. */
export async function projectWorkstations(db: Queryable, projectId: string): Promise<Row[]> {
  return rows(
    db,
    `SELECT DISTINCT w.id, w.name, w.user_id, w.connected, w.last_seen_at, w.devops_access, w.mode, w.office_reason
       FROM workstations w
       ${activeMemberJoin('$1', 'w.user_id')}
      WHERE w.status = 'active'
      ORDER BY w.connected DESC, w.last_seen_at DESC NULLS LAST, w.id`,
    [projectId],
  );
}

/**
 * Office work only: a project whose workstations are all office only cannot hold a repository (no git, no files there).
 * Refuses with the explanation (409 `office_only_workstation`) instead of queuing a clone that can never run. A project
 * with at least one full workstation (or none yet) goes on: the office ones are skipped by `repoSetupEvents`.
 */
export async function assertRepoWorkstations(db: Queryable, projectId: string): Promise<void> {
  const stations = await projectWorkstations(db, projectId);
  if (!stations.length || stations.some((w) => w.mode !== 'office')) return;
  const r = officeRefusal('repository', (stations[0]?.office_reason as OfficeReason | null) ?? null);
  throw conflict(r.code, `${r.title}. ${r.body} ${r.fix}`);
}

// ----------------------------------------------------------------------------------------- repository clone

const DEFAULT_HOSTS = ['github.com', 'gitlab.com'];

/** What the manager chose when adding the repository ("create new"), kept for the retry button. */
export interface CreateChoice {
  name: string;
  visibility: 'private' | 'public';
  description?: string | undefined;
}

/**
 * Queues `repo.clone` for each workstation of the project that has no clone of the repository yet and returns the
 * events that record it. A workstation that already holds a clone is recorded as cloned at once (nothing to do).
 * "Create new" goes to ONE workstation (a connected one, the first); the others clone after it created the repository
 * (`applyRepoCloneResult`). Idempotent: the runner answers "already cloned" for a clone it has.
 */
export async function repoSetupEvents(
  tx: Tx,
  project: Row,
  repo: Row,
  opts: { create?: CreateChoice | undefined; requestedBy?: string | undefined; only?: string[] } = {},
): Promise<AppendInput[]> {
  const events: AppendInput[] = [];
  // An office-only workstation never gets a repository: it has no git and no files.
  const stations = (await projectWorkstations(tx, project.id)).filter(
    (w) =>
      w.mode !== 'office' &&
      (!opts.only || opts.only.includes(w.id)) &&
      // code kept on a computer exists on that computer only: no other computer ever tries to clone its path
      (!repo.local_workstation_id || repo.local_workstation_id === w.id),
  );
  const scope = projectScope(project.org_id, project.id);
  let creatorGiven = false;
  for (const w of stations) {
    const held = await one(
      tx,
      'SELECT local_path FROM workstation_repos WHERE workstation_id=$1 AND project_repo_id=$2',
      [w.id, repo.id],
    );
    const requestId = randomUUID();
    const base = { requestId, repoId: repo.id, projectId: project.id, workstationId: w.id };
    if (held) {
      events.push(
        {
          streamId: streamId.project(project.id),
          event: {
            type: 'RepoCloneRequested',
            payload: { ...base, mode: 'clone', requestedBy: opts.requestedBy },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        {
          streamId: streamId.project(project.id),
          event: {
            type: 'RepoCloneReported',
            payload: {
              ...base,
              state: 'cloned',
              detail: `Already cloned at ${held.local_path}`,
              localPath: held.local_path,
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
      );
      continue;
    }
    // Create-new: the repository does not exist, so only one workstation creates it; the rest wait for the result.
    const creates = !!opts.create && !creatorGiven;
    if (opts.create && creatorGiven) continue;
    if (creates) creatorGiven = true;
    const parsed = parseRemote(repo.remote_url, repo.forge_kind);
    await enqueueRunnerCommand(tx, w.id, 'repo.clone', {
      ...base,
      projectKey: project.key,
      projectName: project.name,
      name: repo.name,
      remoteUrl: repo.remote_url,
      ...(repo.working_branch ? { workingBranch: repo.working_branch } : {}),
      ...(repo.forge_kind ? { forge: repo.forge_kind } : {}),
      ...(repo.access_method ? { accessMethod: repo.access_method } : {}),
      ...(await postAsFieldFor(tx, project.id, w.id, { write: false })),
      ...(creates && opts.create
        ? {
            create: {
              ...opts.create,
              // The provider (and a self-managed host) the repository is made on, from the repository's own URL.
              ...(parsed && parsed.kind !== 'git' ? { provider: parsed.kind } : {}),
              ...(parsed &&
              (parsed.kind === 'gitlab' || parsed.kind === 'github') &&
              !DEFAULT_HOSTS.includes(parsed.host)
                ? { host: parsed.host }
                : {}),
            },
          }
        : {}),
    });
    events.push({
      streamId: streamId.project(project.id),
      event: {
        type: 'RepoCloneRequested',
        payload: {
          ...base,
          mode: creates ? 'create' : 'clone',
          requestedBy: opts.requestedBy,
          ...(creates && opts.create ? { create: opts.create } : {}),
        },
      },
      actor: opts.requestedBy ? userActor(opts.requestedBy) : SYSTEM_ACTOR,
      scope,
    });
  }
  return events;
}

/**
 * card 22: `repo.clone` for the project repositories that were added before this workstation paired (or were missed),
 * returned as the events that record it. Only for a real (not simulated) active workstation, only in organizations it
 * works for (`serves`; absent: its `workstation_org_serving` rows), only for projects its user is an active member of,
 * only for repositories with no `repo_clones` row for this workstation yet, and never for a "create new" repository that
 * no workstation has created or cloned yet (the creating workstation's result queues the rest). `projectId` limits it to
 * one project ("Check again"). Each repository goes through `repoSetupEvents` for this one workstation.
 */
export async function existingRepoCloneEvents(
  tx: Tx,
  workstationId: string,
  userId: string,
  opts: { serves?: string[]; projectId?: string } = {},
): Promise<AppendInput[]> {
  const ws = await one(
    tx,
    `SELECT id FROM workstations WHERE id=$1 AND user_id=$2 AND status='active' AND simulation_org_id IS NULL AND mode <> 'office'`,
    [workstationId, userId],
  );
  if (!ws) return [];
  const serves =
    opts.serves ??
    (
      await rows(tx, 'SELECT org_id FROM workstation_org_serving WHERE workstation_id=$1 AND serving', [
        workstationId,
      ])
    ).map((r) => r.org_id as string);
  if (!serves.length) return [];
  const repos = await rows(
    tx,
    `SELECT pr.* FROM project_repos pr
       JOIN projects p ON p.id = pr.project_id AND p.status = 'active'
       JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $2 AND pm.status = 'active'
      WHERE p.org_id = ANY($3::uuid[]) AND pr.removed_at IS NULL
        AND ($4::uuid IS NULL OR p.id = $4::uuid)
        AND NOT EXISTS (SELECT 1 FROM repo_clones rc WHERE rc.project_repo_id = pr.id AND rc.workstation_id = $1)
        AND NOT (
          EXISTS (SELECT 1 FROM repo_clones rc WHERE rc.project_repo_id = pr.id AND rc.create_spec IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM repo_clones rc WHERE rc.project_repo_id = pr.id AND rc.state IN ('cloned','created'))
        )
      ORDER BY pr.project_id, pr.id`,
    [workstationId, userId, serves, opts.projectId ?? null],
  );
  const events: AppendInput[] = [];
  for (const repo of repos) {
    const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [repo.project_id]);
    if (project) events.push(...(await repoSetupEvents(tx, project, repo, { only: [workstationId] })));
  }
  return events;
}

/** After the transaction that queued commands: hand them to the runners that are connected now. */
export function deliver(ctx: Ctx, workstationIds: string[]): void {
  for (const id of workstationIds)
    void Promise.resolve(ctx.services.gateway.deliverPending(id)).catch((err) =>
      ctx.log.warn({ err }, 'could not deliver queued runner commands'),
    );
}

/** `command.result` of `repo.clone`. */
export async function applyRepoCloneResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const parsed = ok ? RepoCloneResultSchema.safeParse(result) : null;
  const r: RepoCloneResult = parsed?.success
    ? parsed.data
    : {
        ok: false,
        state: 'failed',
        error: error ?? 'the Guildwise app could not clone this repository (is it up to date?)',
      };
  await withAppendTx(ctx.pool, async (tx) => {
    const repo = await one(tx, 'SELECT * FROM project_repos WHERE id=$1 AND removed_at IS NULL', [
      payload.repoId,
    ]);
    const project = repo
      ? await one(tx, 'SELECT * FROM projects WHERE id=$1', [payload.projectId])
      : undefined;
    if (!repo || !project) return;
    const scope = projectScope(project.org_id, project.id);
    const events: AppendInput[] = [
      {
        streamId: streamId.project(project.id),
        event: {
          type: 'RepoCloneReported',
          payload: {
            requestId: payload.requestId,
            repoId: payload.repoId,
            projectId: payload.projectId,
            workstationId,
            state: r.ok ? r.state : r.state === 'cloning' ? 'failed' : r.state,
            detail: (r.ok ? r.detail : r.error)?.slice(0, 2000),
            ...(r.localPath ? { localPath: r.localPath } : {}),
          },
        },
        actor: { kind: 'runner', id: workstationId },
        scope,
      },
    ];
    if (r.ok) {
      events.push(...(await environmentRequestEvents(ctx, tx, project.id, workstationId, 'repo_cloned')));
      // The repository now exists (it was created): the other workstations clone it.
      if (r.state === 'created') {
        const others = (await projectWorkstations(tx, project.id)).filter((w) => w.id !== workstationId);
        events.push(...(await repoSetupEvents(tx, project, repo, { only: others.map((w) => w.id) })));
      }
    }
    await ctx.store.append(events, { tx });
  });
  ctx.services.dispatcher.trigger();
}

// ------------------------------------------------------------------------------------------- environment

/**
 * True while a running bootstrap job of the project has not yet finished its commit step (done, skipped or not needed).
 * A job that stopped before its commit step (failed, refused or lost) holds nothing: the working branch it could not
 * make is then reported as missing; Try again makes the job running again, and the hold returns with it.
 */
export async function bootstrapHoldsEnvironment(tx: Tx, projectId: string): Promise<boolean> {
  const hold = await one(
    tx,
    `SELECT 1 FROM bootstrap_jobs j JOIN bootstrap_steps s ON s.job_id = j.id AND s.step = 'commit'
      WHERE j.project_id=$1 AND j.state = 'running' AND s.state NOT IN ('done','skipped')`,
    [projectId],
  );
  return !!hold;
}

/**
 * Queues `env.ensure` for a project on a workstation (the repositories it holds a clone of) and returns the event that
 * marks the environment as being prepared, which also holds back the project's build and test cards there. Nothing
 * when the workstation has no clone of the project, or the preparation is already running.
 */
export async function environmentRequestEvents(
  _ctx: Ctx,
  tx: Tx,
  projectId: string,
  workstationId: string,
  reason:
    | 'repo_cloned'
    | 'repo_found'
    | 'manual'
    | 'access_changed'
    | 'tool_approved'
    | 'bootstrap'
    | 'bootstrap_testcopy',
): Promise<AppendInput[]> {
  const project = await one(tx, `SELECT id, org_id FROM projects WHERE id=$1 AND status='active'`, [
    projectId,
  ]);
  if (!project) return [];
  // A project the bootstrap job is making is prepared by the job, once its first version is saved.
  if (
    (reason === 'repo_cloned' || reason === 'repo_found') &&
    (await bootstrapHoldsEnvironment(tx, projectId))
  )
    return [];
  const repos = await rows(
    tx,
    `SELECT pr.id, pr.name, pr.remote_url_normalized, pr.project_path, pr.working_branch FROM project_repos pr
       JOIN workstation_repos wr ON wr.project_repo_id = pr.id AND wr.workstation_id = $2
      WHERE pr.project_id = $1 AND pr.removed_at IS NULL ORDER BY pr.name`,
    [projectId, workstationId],
  );
  if (repos.length === 0) return [];
  // Only a runner that announced its key (a version that can do this) is asked; others are never held back.
  if (!(await one(tx, 'SELECT 1 FROM workstation_keys WHERE workstation_id=$1', [workstationId]))) return [];
  const current = await one(
    tx,
    'SELECT state, updated_at FROM project_environments WHERE project_id=$1 AND workstation_id=$2',
    [projectId, workstationId],
  );
  if (
    current?.state === 'preparing' &&
    reason !== 'manual' &&
    reason !== 'tool_approved' &&
    reason !== 'bootstrap_testcopy' &&
    Date.now() - new Date(current.updated_at).getTime() < PREPARE_STALE_MS
  )
    return [];
  const ws = await one(tx, 'SELECT devops_access FROM workstations WHERE id=$1', [workstationId]);
  const access = DevOpsAccessSchema.parse(ws?.devops_access ?? {});
  const requestId = randomUUID();
  const tester = await one(
    tx,
    `SELECT 1 FROM agents WHERE org_id=$1 AND status='active' AND role_key='tester' LIMIT 1`,
    [project.org_id],
  );
  await enqueueRunnerCommand(tx, workstationId, 'env.ensure', {
    requestId,
    projectId,
    repos: repos.map((r) => ({
      repoId: r.id,
      name: r.name,
      remoteUrlNormalized: r.remote_url_normalized,
      ...(r.project_path ? { projectPath: r.project_path } : {}),
      ...(r.working_branch ? { workingBranch: r.working_branch } : {}),
    })),
    access,
    ...(tester ? { testerRole: true } : {}),
    // The organization's tool policy travels with the request, only to a runner that has the tool manager.
    ...((await runnerHasToolManager(tx, workstationId))
      ? { toolPolicy: await orgToolPolicy(tx, project.org_id), orgId: project.org_id }
      : {}),
  });
  return [
    {
      streamId: streamId.project(projectId),
      event: {
        type: 'EnvironmentPrepareRequested',
        payload: { requestId, projectId, workstationId, reason },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(project.org_id, projectId),
    },
    // a test copy of the setup that waits for its environment waits for this newer check from now on
    ...(await envCheckRepointEvents(tx, projectId, workstationId, requestId)),
  ];
}

/**
 * An empty-repository report counts only for the repositories this `env.ensure` asked about (the stored command
 * payload, never the runner's word): any other repository is dropped before anything is recorded, and the asked
 * repository keeps the server's name.
 */
export function onlyAskedEmptyRepos(
  ctx: Pick<Ctx, 'log'>,
  workstationId: string,
  payload: Record<string, any>,
  report: EnvironmentReport,
): EnvironmentReport {
  if (!report.emptyRepos) return report;
  const asked = new Map<string, { name?: unknown }>(
    (Array.isArray(payload.repos) ? payload.repos : [])
      .filter((r: any) => typeof r?.repoId === 'string')
      .map((r: any) => [r.repoId as string, r]),
  );
  const refused = report.emptyRepos.filter((e) => !asked.has(e.repoId));
  if (refused.length)
    ctx.log.warn(
      { workstationId, projectId: payload.projectId, repoIds: refused.map((e) => e.repoId) },
      'env.ensure reported empty repositories it was not asked about: ignored',
    );
  const emptyRepos = report.emptyRepos
    .filter((e) => asked.has(e.repoId))
    .map((e) => {
      const name = asked.get(e.repoId)?.name;
      return { ...e, name: typeof name === 'string' && name ? name : e.name };
    });
  return { ...report, emptyRepos };
}

/** `command.result` of `env.ensure`. */
export async function applyEnvEnsureResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const parsed = ok ? EnvironmentReportSchema.safeParse(result) : null;
  // A runner that cannot do the check at all (too old, crashed) says nothing about the tools: it must not hold the
  // project's cards back. Only a real finding (a tool missing, an install failing) does.
  const sent = parsed?.success ? onlyAskedEmptyRepos(ctx, workstationId, payload, parsed.data) : undefined;
  const report = sent
    ? sent
    : {
        state: 'ready' as const,
        stacks: [],
        tools: [],
        summary: `Not checked: the Guildwise app could not check the environment${error ? ` (${error})` : ''}. Update the Guildwise app and check again.`,
        logTail: [],
      };
  let askedAgain = false;
  let testCopyJob: string | null = null;
  await withAppendTx(ctx.pool, async (tx) => {
    const project = await one(tx, 'SELECT id, org_id FROM projects WHERE id=$1', [payload.projectId]);
    if (!project) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(project.id),
          event: {
            type: 'EnvironmentPrepared',
            payload: { requestId: payload.requestId, projectId: project.id, workstationId, report },
          },
          actor: { kind: 'runner', id: workstationId },
          scope: projectScope(project.org_id, project.id),
        },
      ],
      { tx },
    );
    // An empty repository is ONE plain item with its one click; the general environment notice would say it twice.
    const empty = report.emptyRepos ?? [];
    await syncEmptyRepoNotices(ctx, tx, project, workstationId, empty);
    if (empty.length === 0) await syncEnvironmentNotice(ctx, tx, project, workstationId, report);
    // A12.4: a check that started before "Install packages and tools" reached the server ends "not ready" under the old
    // access; the switch change skipped it while it was preparing, so ask once more with the access as it is now
    if (report.state !== 'ready' && payload.access && typeof payload.access.allowInstall === 'boolean') {
      const ws = await one(tx, 'SELECT devops_access FROM workstations WHERE id=$1', [workstationId]);
      const now = DevOpsAccessSchema.parse(ws?.devops_access ?? {});
      if (now.allowInstall !== payload.access.allowInstall) {
        const again = await environmentRequestEvents(ctx, tx, project.id, workstationId, 'access_changed');
        if (again.length) {
          await ctx.store.append(again, { tx });
          askedAgain = true;
        }
      }
    }
    // the setup's test copy waits for this check: ready starts it, a tool question makes it wait on the Desk
    if (typeof payload.requestId === 'string') {
      const { bootstrapEnvChecked } = await import('../bootstrap/engine.ts');
      // a hold on the computer that a person did not approve (a no, or 24 hours without an answer) answers with no report
      const heldOut =
        !ok && error === HELD_DENIED_REASON
          ? 'denied'
          : !ok && error === HELD_EXPIRED_REASON
            ? 'expired'
            : undefined;
      testCopyJob = await bootstrapEnvChecked(
        ctx,
        tx,
        project.id,
        workstationId,
        payload.requestId,
        report,
        heldOut ? { denied: heldOut } : {},
      );
    }
  });
  if (askedAgain) deliver(ctx, [workstationId]);
  if (testCopyJob) {
    deliver(ctx, [workstationId]);
    const { advanceBootstrap } = await import('../bootstrap/engine.ts');
    await advanceBootstrap(ctx, testCopyJob);
  }
  ctx.services.dispatcher.trigger();
}

/**
 * uat-runner-fixes-3 finding 5: the desk item for a project repository with no commit (one per repository, while it is
 * open nothing is added). Its one click is "Create the first commit on <branch>" (`createInitialCommit`).
 */
export async function emptyRepoNoticeEvents(
  tx: Tx,
  project: Row,
  workstationId: string,
  repo: { repoId: string; name: string; branch: string },
  /** Set after a click that did not work: the new item says why (the old one is resolved by the caller). */
  lastError?: string,
): Promise<AppendInput[]> {
  // A project made by the bootstrap job never gets this item: the job makes the first commit itself.
  if (await one(tx, 'SELECT 1 FROM bootstrap_jobs WHERE project_id=$1', [project.id])) return [];
  const open = lastError
    ? null
    : await one(
        tx,
        `SELECT id FROM desk_items WHERE subkind=$1 AND status='open' AND project_id=$2 AND data->>'repoId' = $3`,
        [DESK_SUBKIND.repoEmpty, project.id, repo.repoId],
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
          subkind: DESK_SUBKIND.repoEmpty,
          title: `${repo.name} has no commits yet`,
          body: `${lastError ? `The first commit was not made: ${lastError.slice(0, 1000)}\n\n` : ''}The repository ${repo.name} is empty, so no card of this project can start: there is no branch to work from yet. Create the first commit on ${repo.branch} with the button below (an empty commit, pushed to the repository), or push one yourself. The cards start by themselves afterwards.`,
          options: [],
          blocking: false,
          pinned: true,
          projectId: project.id,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          data: { projectId: project.id, repoId: repo.repoId, workstationId, branch: repo.branch },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(project.org_id, project.id),
    },
  ];
}

/** Opens the item of each empty repository, and closes the ones of this workstation whose repository is no longer empty. */
async function syncEmptyRepoNotices(
  ctx: Ctx,
  tx: Tx,
  project: Row,
  workstationId: string,
  empty: ReadonlyArray<{ repoId: string; name: string; branch: string }>,
): Promise<void> {
  const events: AppendInput[] = [];
  for (const e of empty) events.push(...(await emptyRepoNoticeEvents(tx, project, workstationId, e)));
  const stale = await rows(
    tx,
    `SELECT id FROM desk_items WHERE subkind=$1 AND status='open' AND project_id=$2
        AND data->>'workstationId' = $3 AND NOT (data->>'repoId' = ANY($4::text[]))`,
    [DESK_SUBKIND.repoEmpty, project.id, workstationId, empty.map((e) => e.repoId)],
  );
  for (const s of stale)
    events.push(resolveDeskItem(project, s.id, 'The repository has its first commit now.'));
  if (events.length) await ctx.store.append(events, { tx });
}

const resolveDeskItem = (project: Row, deskItemId: string, note: string): AppendInput => ({
  streamId: streamId.desk(deskItemId),
  event: {
    type: 'DeskItemResolved',
    payload: { deskItemId, resolution: 'acknowledged', note, by: { kind: 'system' } },
  },
  actor: SYSTEM_ACTOR,
  scope: projectScope(project.org_id, project.id),
});

/**
 * The owner's one click: the runner that reported the empty repository makes an empty first commit on the branch and
 * pushes it (`repo.initial_commit`, never forced; it refuses when the repository has a commit by then). Project owner
 * only. Returns the workstation to deliver to.
 */
export async function queueInitialCommit(
  tx: Tx,
  project: Row,
  repoId: string,
  workstationId: string,
): Promise<void> {
  const repo = await one(
    tx,
    'SELECT * FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
    [repoId, project.id],
  );
  if (!repo) throw notFound('repository not found');
  const item = await one(
    tx,
    `SELECT data FROM desk_items WHERE subkind=$1 AND status='open' AND project_id=$2 AND data->>'repoId' = $3
        AND data->>'workstationId' = $4`,
    [DESK_SUBKIND.repoEmpty, project.id, repoId, workstationId],
  );
  if (!item)
    throw conflict('not_empty', 'this repository is not reported empty on that computer (check again first)');
  const branch = String(repo.working_branch || item.data?.branch || 'main');
  const commitAs = CommitAsSchema.safeParse(project.commit_as ?? null);
  await enqueueRunnerCommand(tx, workstationId, 'repo.initial_commit', {
    requestId: randomUUID(),
    projectId: project.id,
    repoId,
    remoteUrlNormalized: repo.remote_url_normalized,
    branch,
    ...(effectiveSignOff(project.sign_off === true, (repo.sign_off as boolean | null) ?? null)
      ? { signOff: true }
      : {}),
    ...(commitAs.success ? { commitAs: commitAs.data } : {}),
  });
}

/** `command.result` of `repo.initial_commit`: done -> the item closes and the environment is checked again; else why. */
export async function applyInitialCommitResult(
  ctx: Ctx,
  workstationId: string,
  payload: Record<string, any>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const parsed = ok ? RepoInitialCommitResultSchema.safeParse(result) : null;
  const r = parsed?.success
    ? parsed.data
    : { ok: false, error: error ?? 'the Guildwise app could not do it' };
  await withAppendTx(ctx.pool, async (tx) => {
    const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [payload.projectId]);
    if (!project) return;
    const item = await one(
      tx,
      `SELECT id FROM desk_items WHERE subkind=$1 AND status='open' AND project_id=$2 AND data->>'repoId' = $3`,
      [DESK_SUBKIND.repoEmpty, project.id, payload.repoId],
    );
    const events: AppendInput[] = [];
    if (r.ok) {
      if (item)
        events.push(
          resolveDeskItem(project, item.id, `The first commit is on ${r.branch ?? payload.branch}.`),
        );
      events.push(...(await environmentRequestEvents(ctx, tx, project.id, workstationId, 'manual')));
    } else if (item) {
      const repo = await one(tx, 'SELECT name FROM project_repos WHERE id=$1', [payload.repoId]);
      events.push(
        resolveDeskItem(project, item.id, 'The first commit was not made (see the new item).'),
        ...(await emptyRepoNoticeEvents(
          tx,
          project,
          workstationId,
          { repoId: payload.repoId, name: repo?.name ?? 'The repository', branch: String(payload.branch) },
          String(r.error ?? 'unknown reason'),
        )),
      );
    }
    if (events.length) await ctx.store.append(events, { tx });
  });
  ctx.services.dispatcher.trigger();
  deliver(ctx, [workstationId]);
}

/**
 * D5: a desk notice while a project's environment on a workstation is `needs_access` or `failed`. One open notice per
 * project and workstation (a repeated finding only refreshes nothing, it does not add another), and it is closed again
 * once the environment is ready.
 */
export async function syncEnvironmentNotice(
  ctx: Ctx,
  tx: Tx,
  project: Row,
  workstationId: string,
  report: { state: string; summary: string },
): Promise<void> {
  const open = await one(
    tx,
    `SELECT id FROM desk_items WHERE subkind=$1 AND status='open' AND project_id=$2
        AND data->>'workstationId' = $3 FOR UPDATE`,
    [DESK_SUBKIND.environmentAttention, project.id, workstationId],
  );
  const scope = projectScope(project.org_id, project.id);
  if (report.state === 'ready') {
    if (!open) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.desk(open.id),
          event: {
            type: 'DeskItemResolved',
            payload: {
              deskItemId: open.id,
              resolution: 'acknowledged',
              note: 'The development environment is ready.',
              by: { kind: 'system' },
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
      ],
      { tx },
    );
    return;
  }
  if (open || (report.state !== 'needs_access' && report.state !== 'failed')) return;
  const ws = await one(tx, 'SELECT name FROM workstations WHERE id=$1', [workstationId]);
  const deskItemId = randomUUID();
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: DESK_SUBKIND.environmentAttention,
            title:
              report.state === 'needs_access'
                ? `The development environment needs your help on ${ws?.name ?? 'a computer'}`
                : `The development environment could not be prepared on ${ws?.name ?? 'a computer'}`,
            body: `${report.summary}\n\nCards of this project wait on that computer until it is ready. Open the project's Development environment, follow the steps, then press Check again.`,
            options: [],
            blocking: false,
            pinned: false,
            projectId: project.id,
            affectedCardIds: [],
            askedBy: { kind: 'system' },
            data: { projectId: project.id, workstationId, state: report.state },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
    ],
    { tx },
  );
}

/** The manager asks to check a project's environment again (or the access changed). */
export async function recheckProjectEnvironment(
  ctx: Ctx,
  projectId: string,
  workstationId?: string,
): Promise<number> {
  let n = 0;
  await withAppendTx(ctx.pool, async (tx) => {
    const { events } = await recheckEnvironmentEvents(ctx, tx, projectId, workstationId);
    n = events.length;
    if (events.length) await ctx.store.append(events, { tx });
  });
  return n;
}

/** The events of "Check again" for one project, inside the caller's transaction, and the workstations they ask. */
async function recheckEnvironmentEvents(
  ctx: Ctx,
  tx: Tx,
  projectId: string,
  workstationId?: string,
): Promise<{ events: AppendInput[]; workstationIds: string[] }> {
  const stations = (await projectWorkstations(tx, projectId)).filter(
    (w) => !workstationId || w.id === workstationId,
  );
  const events: AppendInput[] = [];
  const workstationIds: string[] = [];
  for (const w of stations) {
    const e = await environmentRequestEvents(ctx, tx, projectId, w.id, 'manual');
    if (e.length) {
      events.push(...e);
      workstationIds.push(w.id);
    }
  }
  return { events, workstationIds };
}

/**
 * Open "no commits yet" items of every project repository with the same remote as `repoId` ($2), in the projects where
 * the reporting workstation's ($3) user is an active member: another organization's project on the same remote is
 * never touched.
 */
const OPEN_EMPTY_ITEMS_SQL = `SELECT d.id, d.project_id FROM desk_items d
   JOIN project_repos pr ON pr.id::text = d.data->>'repoId' AND pr.removed_at IS NULL
   JOIN project_repos me ON me.id = $2 AND me.remote_url_normalized = pr.remote_url_normalized
   JOIN workstations w ON w.id = $3
   ${activeMemberJoin('d.project_id', 'w.user_id')}
  WHERE d.subkind = $1 AND d.status = 'open'`;

/**
 * Cheap read outside any lock: is a "no commits yet" item open for this repository's remote in a project of the
 * reporting workstation's user?
 */
export async function hasOpenEmptyRepoItem(
  db: Queryable,
  repoId: string,
  workstationId: string,
): Promise<boolean> {
  return !!(await one(db, `${OPEN_EMPTY_ITEMS_SQL} LIMIT 1`, [
    DESK_SUBKIND.repoEmpty,
    repoId,
    workstationId,
  ]));
}

/** Why a workstation's report about a repository is refused (null: it may report). */
export type RepoReportRefusal = 'unknown_repo' | 'not_held' | 'not_active_member';

/**
 * May this workstation report on this project repository? It must hold the clone (a `workstation_repos` row, which
 * `matchRepos` only writes for projects of its user) and its user must still be an active member of the repository's
 * project (rows outlive a removal until the next repos report).
 */
export async function repoReportRefusal(
  db: Queryable,
  workstationId: string,
  repoId: string,
): Promise<RepoReportRefusal | null> {
  const r = await one<{ held: boolean; member: boolean }>(
    db,
    `SELECT EXISTS (SELECT 1 FROM workstation_repos wr
                     WHERE wr.workstation_id = $2 AND wr.project_repo_id = pr.id) AS held,
            ${workstationMemberSql('pr.project_id', '$2')} AS member
       FROM project_repos pr WHERE pr.id = $1`,
    [repoId, workstationId],
  );
  if (!r) return 'unknown_repo';
  if (!r.held) return 'not_held';
  if (!r.member) return 'not_active_member';
  return null;
}

/**
 * A sync found the working branch on origin. Each open "no commits yet" item of a repository with the same remote, in a
 * project where the reporting workstation's user is an active member, is resolved, and each of those projects gets its
 * environment checked again, once, as with "Check again" (a project the bootstrap job holds, or one that is not active,
 * only has its item resolved). Nothing when no such item is open (a repository that was never empty, or a repeated
 * report).
 */
export async function firstBranchEvents(
  ctx: Ctx,
  tx: Tx,
  repoId: string,
  workstationId: string,
  branch: string,
): Promise<{ events: AppendInput[]; workstationIds: string[] }> {
  const items = await rows(tx, `${OPEN_EMPTY_ITEMS_SQL} ORDER BY d.created_at`, [
    DESK_SUBKIND.repoEmpty,
    repoId,
    workstationId,
  ]);
  const events: AppendInput[] = [];
  const ws = new Set<string>();
  const projects = new Map<string, Row>();
  for (const it of items) {
    let project = projects.get(it.project_id);
    if (!project) {
      project = await one(tx, 'SELECT id, org_id, status FROM projects WHERE id=$1', [it.project_id]);
      if (!project) continue;
      projects.set(project.id, project);
    }
    events.push(resolveDeskItem(project, it.id, `The repository has its first commit now (${branch}).`));
  }
  for (const project of projects.values()) {
    if (project.status !== 'active') continue;
    if (await bootstrapHoldsEnvironment(tx, project.id)) continue;
    const r = await recheckEnvironmentEvents(ctx, tx, project.id);
    events.push(...r.events);
    for (const id of r.workstationIds) ws.add(id);
  }
  return { events, workstationIds: [...ws] };
}

// ------------------------------------------------------------------------------------------------- rights

/** Queues `rights.verify` with the access as it is now. */
export async function queueRightsVerify(
  db: Queryable,
  workstationId: string,
  access: unknown,
): Promise<void> {
  // Only a runner that announced its key can check rights (older ones would answer with an error).
  if (!(await one(db, 'SELECT 1 FROM workstation_keys WHERE workstation_id=$1', [workstationId]))) return;
  await enqueueRunnerCommand(db, workstationId, 'rights.verify', {
    access: DevOpsAccessSchema.parse(access),
  });
}

/** `command.result` of `rights.verify`. */
export async function applyRightsResult(
  ctx: Ctx,
  workstationId: string,
  ok: boolean,
  result: unknown,
  error?: string,
): Promise<string | null> {
  if (!ok) return error || 'The Guildwise app could not check the rights.';
  const parsed = RightsReportSchema.safeParse(result);
  if (!parsed.success) return 'The Guildwise app sent a rights report this server does not understand.';
  const ws = await one(ctx.pool, 'SELECT user_id FROM workstations WHERE id=$1', [workstationId]);
  if (!ws) return null;
  await ctx.store.append([
    {
      streamId: streamId.workstation(workstationId),
      event: { type: 'DevOpsRightsVerified', payload: { workstationId, report: parsed.data } },
      actor: { kind: 'runner', id: workstationId },
      scope: userScope(ws.user_id),
    },
  ]);
  return null;
}

/** After the access changed (inside its transaction): verify the new ticks and retry environments waiting for access. */
export async function afterAccessChangedIn(
  ctx: Ctx,
  tx: Tx,
  workstationId: string,
  access: unknown,
): Promise<void> {
  await queueRightsVerify(tx, workstationId, access);
  const waiting = await rows(
    tx,
    `SELECT project_id FROM project_environments WHERE workstation_id=$1 AND state IN ('needs_access','failed')`,
    [workstationId],
  );
  const events: AppendInput[] = [];
  for (const w of waiting)
    events.push(...(await environmentRequestEvents(ctx, tx, w.project_id, workstationId, 'access_changed')));
  if (events.length) await ctx.store.append(events, { tx });
}

/** `POST /api/workstations/:id/verify-rights`. */
export async function verifyRightsNow(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
): Promise<void> {
  const ws = await one(
    ctx.pool,
    `SELECT id, devops_access, last_seen_at FROM workstations WHERE id=$1 AND user_id=$2 AND status='active'`,
    [workstationId, user.id],
  );
  if (!ws) throw notFound('computer not found');
  // A runner that never announced its key is older than the rights check, or has never connected (it announces the key
  // when it does): say so instead of queueing into the void.
  if (!(await one(ctx.pool, 'SELECT 1 FROM workstation_keys WHERE workstation_id=$1', [workstationId])))
    throw ws.last_seen_at
      ? conflict(
          'runner_outdated',
          'The Guildwise app on this computer is too old to check rights. Update it on that computer, then try again.',
        )
      : conflict('runner_not_started', RUNNER_NOT_STARTED);
  // An earlier check that never got an answer is replaced by this one.
  await exec(
    ctx.pool,
    `UPDATE runner_commands SET status='failed', last_error='replaced by a newer check'
      WHERE workstation_id=$1 AND type='rights.verify' AND status IN ('pending','sent')`,
    [workstationId],
  );
  await queueRightsVerify(ctx.pool, workstationId, ws.devops_access ?? {});
  deliver(ctx, [workstationId]);
}

// ------------------------------------------------------------------------------------------ sealing key

/**
 * The runner's public key (still named the sudo key): the browser seals provider and target secrets with it. The sudo
 * password it once sealed was removed in 1.10.0.
 */
export async function sudoKeyOf(ctx: Ctx, user: AuthSession['user'], workstationId: string) {
  const ws = await one(
    ctx.pool,
    `SELECT id FROM workstations WHERE id=$1 AND user_id=$2 AND status='active'`,
    [workstationId, user.id],
  );
  if (!ws) throw notFound('computer not found');
  const k = await one(ctx.pool, 'SELECT key_id, public_key FROM workstation_keys WHERE workstation_id=$1', [
    workstationId,
  ]);
  if (!k)
    throw conflict(
      'no_sudo_key',
      'this Guildwise app has not announced a key yet: connect it (this version of the Guildwise app or newer) and try again',
    );
  const caps = await one(
    ctx.pool,
    'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
    [workstationId],
  );
  return {
    keyId: k.key_id as string,
    publicKey: k.public_key as string,
    ...((caps?.capabilities ?? []).includes(SEAL_AAD_CAPABILITY) ? { sealAad: true } : {}),
  };
}

/**
 * The manager retries a clone that failed (or asks again): the same choices as when the repository was added, to the
 * workstations that do not hold a clone. "Create new" is retried on one workstation.
 */
export async function retryRepoSetup(
  ctx: Ctx,
  tx: Tx,
  project: Row,
  repoId: string,
  userId: string,
): Promise<string[]> {
  const repo = await one(
    tx,
    'SELECT * FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
    [repoId, project.id],
  );
  if (!repo) throw notFound('repository not found');
  const failedCreate = await one(
    tx,
    `SELECT create_spec FROM repo_clones WHERE project_repo_id=$1 AND create_spec IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1`,
    [repoId],
  );
  const events = await repoSetupEvents(tx, project, repo, {
    create: failedCreate?.create_spec ?? undefined,
    requestedBy: userId,
  });
  if (events.length) await ctx.store.append(events, { tx });
  return (await projectWorkstations(tx, project.id)).map((w) => w.id);
}
