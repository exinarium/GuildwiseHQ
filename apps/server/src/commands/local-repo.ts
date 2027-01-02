import { randomUUID } from 'node:crypto';
import {
  type GitConnection,
  GitConnectionsSchema,
  isOrgManager,
  LOCAL_REPO_CAPABILITY,
  type MoveRepoToHostRequest,
  normalizeRemoteUrl,
  RepoCreateResultSchema,
  RepoMoveToHostResultSchema,
  streamId,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { loadCommitAs } from './commit-as.ts';
import { projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { addRepoIn } from './projects.ts';
import {
  addFailureReason,
  logAddFailure,
  type MadeRepo,
  repoCreateFailedAlert,
  repoCreateFailedEvent,
} from './repo-create.ts';
import { deliver } from './workstation-setup.ts';

/**
 * Code kept on a computer (no git host). The runner makes a bare git repository in its private data folder and clones
 * it like any repository, so clone, worktree, merge and finalize stay as they are. The server records only the bare
 * path (as the repository's address) and which computer holds it: never a credential, never a host address.
 */

export const LOCAL_REPO_REFUSAL = 'Pull requests are not available until you connect a git host';

/** A short folder name for the clone: lower-case letters, digits and dashes. */
export function localRepoSlug(name: string, key: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || key.toLowerCase();
}

/** The caller's active computer that can keep code (it announced `local-repo:1`); throws otherwise. */
async function localComputer(db: Queryable, userId: string, workstationId: string): Promise<Row> {
  const w = await one(
    db,
    `SELECT w.id, w.name, w.mode, COALESCE(wc.capabilities, '{}') AS caps FROM workstations w
       LEFT JOIN workstation_capabilities wc ON wc.workstation_id = w.id
      WHERE w.id=$1 AND w.user_id=$2 AND w.status='active' AND w.simulation_org_id IS NULL`,
    [workstationId, userId],
  );
  if (!w) throw badRequest('unknown_workstation', 'that computer is not one of yours');
  if (w.mode === 'office')
    throw conflict('office_computer', 'that computer cannot keep code (it has no files or git)');
  if (!((w.caps ?? []) as string[]).includes(LOCAL_REPO_CAPABILITY))
    throw conflict(
      'runner_outdated',
      'the Guildwise app on that computer is too old to keep code on it; update it first',
    );
  return w;
}

/**
 * "Keep it on {computer} for now": a request the user's own choice approves at once, and the command that makes the
 * repository on that computer. Called by createProject and, later, by the project bootstrap step.
 */
export async function addLocalRepoIn(
  ctx: Ctx,
  tx: Tx,
  project: { id: string; org_id: string; key: string; name: string; working_branch?: string | null },
  workstationId: string,
  user: { id: string },
): Promise<string> {
  const ws = await localComputer(tx, user.id, workstationId);
  const requestId = randomUUID();
  const scope = projectScope(project.org_id, project.id);
  const name = localRepoSlug(project.name, project.key).padEnd(3, 'x');
  await ctx.store.append(
    [
      {
        streamId: streamId.repo(requestId),
        event: {
          type: 'RepoCreateRequested',
          payload: {
            requestId,
            projectId: project.id,
            name,
            visibility: 'private',
            provider: 'local',
            requestedByUserId: user.id,
            deskItemId: randomUUID(),
          },
        },
        actor: userActor(user.id),
        scope,
      },
      {
        streamId: streamId.repo(requestId),
        event: {
          type: 'RepoCreateApproved',
          payload: { requestId, approvedBy: user.id, workstationId: ws.id },
        },
        actor: userActor(user.id),
        scope,
      },
    ],
    { tx },
  );
  await enqueueRunnerCommand(
    tx,
    ws.id,
    'repo.create_local',
    localCreatePayload(requestId, project, name, await loadCommitAs(tx, project.id)),
  );
  return ws.id as string;
}

function localCreatePayload(
  requestId: string,
  project: { key: string; name: string; working_branch?: string | null },
  name: string,
  commitAs: unknown,
): Record<string, unknown> {
  return {
    requestId,
    name,
    projectKey: project.key,
    projectName: project.name,
    branch: project.working_branch || 'main',
    commitAs: commitAs ?? null,
  };
}

/** Retry of a local create that failed: the same request, to the computer that holds the code. */
export async function retryLocalRepoIn(ctx: Ctx, tx: Tx, user: { id: string }, req: Row): Promise<string> {
  const ws = await localComputer(tx, user.id, req.workstation_id);
  const project = await one(tx, 'SELECT id, org_id, key, name, working_branch FROM projects WHERE id=$1', [
    req.project_id,
  ]);
  if (!project) throw notFound('project not found');
  await ctx.store.append(
    [
      {
        streamId: streamId.repo(req.id),
        event: {
          type: 'RepoCreateRetried',
          payload: { requestId: req.id, by: user.id, workstationId: ws.id },
        },
        actor: userActor(user.id),
        scope: projectScope(req.org_id, req.project_id),
      },
    ],
    { tx },
  );
  await enqueueRunnerCommand(
    tx,
    ws.id,
    'repo.create_local',
    localCreatePayload(req.id, project as never, req.name, await loadCommitAs(tx, project.id)),
  );
  return ws.id as string;
}

/** Adds a repository the computer made (or already had) to the project, bound to that computer. */
export async function completeLocalRepoIn(
  ctx: Ctx,
  tx: Tx,
  req: Row,
  workstationId: string,
  made: MadeRepo,
): Promise<void> {
  const repoId = await addRepoIn(
    ctx,
    tx,
    { id: req.project_id, org_id: req.org_id },
    { name: req.name, remoteUrl: made.remoteUrl, workingBranch: req.working_branch || 'main' } as never,
    userActor(req.requested_by_user_id),
    { localWorkstationId: workstationId },
  );
  await ctx.store.append(
    [
      {
        streamId: streamId.repo(req.id),
        event: {
          type: 'RepoCreateCompleted',
          payload: {
            requestId: req.id,
            remoteUrl: made.remoteUrl,
            ...(made.localPath ? { localPath: made.localPath } : {}),
            projectRepoId: repoId,
            existing: !!made.existing,
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(req.org_id, req.project_id),
      },
    ],
    { tx },
  );
}

/**
 * Retry of a local request whose repository the computer already made but that could not be added to the project:
 * the server adds it now and sends nothing to the computer. The computer must still be the caller's active one that
 * keeps code, because the repository is bound to it.
 */
export async function addMadeLocalRepoIn(
  ctx: Ctx,
  tx: Tx,
  user: { id: string },
  req: Row,
  made: MadeRepo,
): Promise<null> {
  const ws = await localComputer(tx, user.id, req.workstation_id);
  await ctx.store.append(
    [
      {
        streamId: streamId.repo(req.id),
        event: {
          type: 'RepoCreateRetried',
          payload: { requestId: req.id, by: user.id, workstationId: ws.id },
        },
        actor: userActor(user.id),
        scope: projectScope(req.org_id, req.project_id),
      },
    ],
    { tx },
  );
  await completeLocalRepoIn(ctx, tx, req, ws.id as string, made);
  return null;
}

/** The runner's answer to `repo.create_local`: the repository joins the project, bound to that computer. */
export async function applyLocalRepoCreateResult(
  ctx: Ctx,
  workstationId: string,
  requestId: string,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const parsed = RepoCreateResultSchema.safeParse(result);
  const r = parsed.success ? parsed.data : { ok: false as const };
  await withAppendTx(ctx.pool, async (tx) => {
    const req = await one(
      tx,
      `SELECT r.*, p.key AS project_key, p.working_branch FROM repo_requests r
         JOIN projects p ON p.id = r.project_id WHERE r.id=$1 AND r.provider='local' FOR UPDATE OF r`,
      [requestId],
    );
    if (!req || req.status !== 'approved' || req.workstation_id !== workstationId) return;
    const alertId = randomUUID();
    if (ok && r.ok && r.remoteUrl) {
      // The computer made the repository. A failure to add it undoes only the add; the failure is still recorded in
      // this transaction, and Retry adds the same repository without asking the computer again.
      const made: MadeRepo = { remoteUrl: r.remoteUrl, localPath: r.localPath, existing: !!r.existing };
      await tx.query('SAVEPOINT local_repo_add');
      try {
        await completeLocalRepoIn(ctx, tx, req, workstationId, made);
        await tx.query('RELEASE SAVEPOINT local_repo_add');
        return;
      } catch (err) {
        await tx.query('ROLLBACK TO SAVEPOINT local_repo_add');
        logAddFailure(ctx, req.id, err);
        const why = addFailureReason(err);
        await ctx.store.append(
          [
            repoCreateFailedAlert(req, alertId, {
              title: `${req.name} exists, but Guildwise could not add it to the project`,
              body: `${req.name} exists on your computer${r.localPath ? ` (${r.localPath})` : ''}, but Guildwise could not add it to project ${req.project_key}: ${why}.\n\nRetry is safe: it adds the existing repository to the project and does not make a second repository. If it happens again, dismiss this and ask the DevOps engineer to look.`,
            }),
            repoCreateFailedEvent(
              req,
              alertId,
              `${req.name} exists but could not be added to the project: ${why}`,
              made,
            ),
          ],
          { tx },
        );
        return;
      }
    }
    // Nothing was made: the "Could not create repository" alert, with Retry (the same request runs again).
    const failure = r.error ?? error ?? 'the repository could not be created on this computer';
    await ctx.store.append(
      [
        repoCreateFailedAlert(req, alertId, {
          title: `Could not create repository ${req.name}`,
          body: `${failure}\n\nNothing was added to project ${req.project_key}. Retry here and the same request runs again on your computer.`,
        }),
        repoCreateFailedEvent(req, alertId, failure),
      ],
      { tx },
    );
  });
}

/** 409 for forge-only work on a project whose code is kept on a computer. */
export async function assertNotLocalProject(db: Queryable, projectId: string): Promise<void> {
  if (await isLocalProject(db, projectId)) throw conflict('local_repo', LOCAL_REPO_REFUSAL);
}

export async function isLocalProject(db: Queryable, projectId: string): Promise<boolean> {
  return (
    (await one(
      db,
      'SELECT 1 FROM project_repos WHERE project_id=$1 AND removed_at IS NULL AND local_workstation_id IS NOT NULL',
      [projectId],
    )) !== undefined
  );
}

/** The repository is local: true when forge work (pull requests, CI reads, review) must not be queued for it. */
export async function isLocalRepo(db: Queryable, repoId: string): Promise<boolean> {
  return (
    (await one(db, 'SELECT 1 FROM project_repos WHERE id=$1 AND local_workstation_id IS NOT NULL', [
      repoId,
    ])) !== undefined
  );
}

// --------------------------------------------------------------------------------------------- move to a host

const connectedGithub = (g: unknown): GitConnection | undefined => {
  const parsed = GitConnectionsSchema.safeParse(g);
  return parsed.success
    ? parsed.data.find((c) => c.provider === 'github' && c.state === 'connected')
    : undefined;
};

/** The latest move of a repository, for the project page. */
export async function latestMove(db: Queryable, repoId: string): Promise<Row | undefined> {
  return one(
    db,
    'SELECT id, status, error, target_name, updated_at FROM repo_moves WHERE project_repo_id=$1 ORDER BY created_at DESC LIMIT 1',
    [repoId],
  );
}

/**
 * "Connect GitHub" on a local repository. With GitHub already signed in on the computer that holds the code the move
 * starts at once; otherwise it waits for that sign-in (`promoteWaitingMoves`). One open move per repository: asking
 * again returns it. A failed move is replaced by a new one (Retry).
 */
export async function moveRepoToHost(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  input: MoveRepoToHostRequest,
): Promise<{ moveId: string; status: string }> {
  const delivered: string[] = [];
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner' && !isOrgManager({ orgRole: await orgRoleOf(tx, user.id, p.org_id) }))
      throw forbidden('only the project owner, or an organization Owner or Admin, can move the code');
    const repo = await one(
      tx,
      'SELECT * FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL FOR UPDATE',
      [repoId, projectId],
    );
    if (!repo) throw notFound('repository not found');
    if (!repo.local_workstation_id) throw conflict('not_local', 'this repository is already on a git host');
    const open = await one(
      tx,
      `SELECT id, status FROM repo_moves WHERE project_repo_id=$1 AND status IN ('waiting_for_host','waiting_for_team','moving')`,
      [repoId],
    );
    if (open) return { moveId: open.id as string, status: open.status as string };
    const ws = await one(tx, 'SELECT id, git_connections FROM workstations WHERE id=$1', [
      repo.local_workstation_id,
    ]);
    const signedIn = !!connectedGithub(ws?.git_connections);
    const moveId = randomUUID();
    const status = signedIn ? 'waiting_for_team' : 'waiting_for_host';
    await ctx.store.append(
      [
        {
          streamId: streamId.repo(moveId),
          event: {
            type: 'RepoMoveRequested',
            payload: {
              moveId,
              projectId,
              projectRepoId: repoId,
              workstationId: repo.local_workstation_id,
              provider: input.provider,
              targetName: input.name ?? null,
              visibility: input.visibility,
              status,
              requestedBy: user.id,
            },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    if (signedIn) {
      const id = await startMoveIfIdle(ctx, tx, moveId);
      if (id) delivered.push(id);
    }
    return { moveId, status };
  });
  deliver(ctx, delivered);
  return out;
}

/**
 * Queues `repo.move_to_host` for a move that is `waiting_for_team`, when the project has no claimed shift (running
 * cards finish their step first; the claim hold keeps new ones away). Returns the computer to deliver to, or null.
 */
export async function startMoveIfIdle(ctx: Ctx, tx: Tx, moveId: string): Promise<string | null> {
  const m = await one(
    tx,
    `SELECT m.*, r.remote_url_normalized, r.working_branch AS repo_branch, p.working_branch, p.branch_prefix, p.org_id, r.name AS repo_name
       FROM repo_moves m JOIN project_repos r ON r.id = m.project_repo_id JOIN projects p ON p.id = m.project_id
      WHERE m.id=$1 AND m.status='waiting_for_team' FOR UPDATE OF m`,
    [moveId],
  );
  if (!m) return null;
  const busy = await one(tx, `SELECT 1 FROM cards WHERE project_id=$1 AND claim_id IS NOT NULL LIMIT 1`, [
    m.project_id,
  ]);
  if (busy) return null;
  await ctx.store.append(
    [
      {
        streamId: streamId.repo(m.id),
        event: { type: 'RepoMoveStatusSet', payload: { moveId: m.id, status: 'moving' } },
        actor: SYSTEM_ACTOR,
        scope: projectScope(m.org_id, m.project_id),
      },
    ],
    { tx },
  );
  await enqueueRunnerCommand(tx, m.workstation_id, 'repo.move_to_host', {
    requestId: m.id,
    moveId: m.id,
    remoteUrlNormalized: m.remote_url_normalized,
    provider: 'github',
    name: m.target_name || m.repo_name,
    visibility: m.visibility,
    workingBranch: m.repo_branch || m.working_branch || 'main',
    branchPrefix: m.branch_prefix || 'guildwise/',
  });
  return m.workstation_id as string;
}

/**
 * A git report arrived: moves that waited for GitHub on this computer go on, and moves that wait for the team to
 * stop start as soon as no shift of the project is claimed. Facts only; no token.
 */
export async function promoteWaitingMoves(ctx: Ctx, workstationId: string): Promise<void> {
  const ws = await one(ctx.pool, 'SELECT git_connections FROM workstations WHERE id=$1', [workstationId]);
  const signedIn = !!connectedGithub(ws?.git_connections);
  const delivered: string[] = [];
  await withAppendTx(ctx.pool, async (tx) => {
    const waiting = await rows(
      tx,
      `SELECT m.id, m.status, m.project_id, p.org_id FROM repo_moves m JOIN projects p ON p.id = m.project_id
        WHERE m.workstation_id=$1 AND m.status IN ('waiting_for_host','waiting_for_team')`,
      [workstationId],
    );
    for (const m of waiting) {
      if (m.status === 'waiting_for_host') {
        if (!signedIn) continue;
        await ctx.store.append(
          [
            {
              streamId: streamId.repo(m.id),
              event: { type: 'RepoMoveStatusSet', payload: { moveId: m.id, status: 'waiting_for_team' } },
              actor: SYSTEM_ACTOR,
              scope: projectScope(m.org_id, m.project_id),
            },
          ],
          { tx },
        );
      }
      const id = await startMoveIfIdle(ctx, tx, m.id);
      if (id) delivered.push(id);
    }
  });
  deliver(ctx, delivered);
}

/** The runner's answer to `repo.move_to_host`. */
export async function applyRepoMoveResult(
  ctx: Ctx,
  workstationId: string,
  moveId: string,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const parsed = RepoMoveToHostResultSchema.safeParse(result);
  const r = parsed.success ? parsed.data : { ok: false as const };
  await withAppendTx(ctx.pool, async (tx) => {
    const m = await one(
      tx,
      `SELECT m.*, p.org_id, p.key AS project_key FROM repo_moves m JOIN projects p ON p.id = m.project_id
        WHERE m.id=$1 FOR UPDATE OF m`,
      [moveId],
    );
    if (!m || m.status !== 'moving' || m.workstation_id !== workstationId) return;
    const scope = projectScope(m.org_id, m.project_id);
    if (ok && r.ok && r.remoteUrl) {
      await ctx.store.append(
        [
          {
            streamId: streamId.repo(moveId),
            event: {
              type: 'RepoMovedToHost',
              payload: {
                moveId,
                projectRepoId: m.project_repo_id,
                remoteUrl: r.remoteUrl,
                remoteUrlNormalized: normalizeRemoteUrl(r.remoteUrl),
                forge: 'github',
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
    const failure = (r.error ?? error ?? 'the move did not finish').slice(0, 500);
    await ctx.store.append(
      [
        {
          streamId: streamId.repo(moveId),
          event: { type: 'RepoMoveStatusSet', payload: { moveId, status: 'failed', error: failure } },
          actor: SYSTEM_ACTOR,
          scope,
        },
      ],
      { tx },
    );
  });
  ctx.services.dispatcher.trigger();
}

/** A move that never answered (the computer went away) fails after this long, so the hold never sticks. */
export const MOVE_STALE_MS = 30 * 60_000;

export async function failStaleMoves(ctx: Ctx): Promise<void> {
  const stale = await rows(
    ctx.pool,
    `SELECT m.id, p.org_id, m.project_id FROM repo_moves m JOIN projects p ON p.id = m.project_id
      WHERE m.status='moving' AND m.updated_at < $1`,
    [new Date(ctx.clock.now().getTime() - MOVE_STALE_MS)],
  );
  for (const m of stale)
    await withAppendTx(ctx.pool, (tx) =>
      ctx.store.append(
        [
          {
            streamId: streamId.repo(m.id),
            event: {
              type: 'RepoMoveStatusSet',
              payload: { moveId: m.id, status: 'failed', error: 'The computer did not answer' },
            },
            actor: SYSTEM_ACTOR,
            scope: projectScope(m.org_id, m.project_id),
          } satisfies AppendInput,
        ],
        { tx },
      ),
    );
}

/** Reaper sweep: fail moves that never answered, and start the ones that were waiting for the team to stop. */
export async function sweepRepoMoves(ctx: Ctx): Promise<void> {
  await failStaleMoves(ctx);
  const waiting = await rows(ctx.pool, `SELECT id FROM repo_moves WHERE status='waiting_for_team'`);
  for (const m of waiting) {
    const ws = await withAppendTx(ctx.pool, (tx) => startMoveIfIdle(ctx, tx, m.id as string));
    if (ws) deliver(ctx, [ws]);
  }
}
