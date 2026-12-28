import {
  type GitAccessMethod,
  type GitHubAccessPayload,
  type GitHubAccessStatusDto,
  type GitSshPayload,
  githubAccessRefusal,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { forbidden, notFound } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { postAsFieldFor } from './commit-as.ts';
import { projectScope, userActor } from './common.ts';

/**
 * SSH as an alternative to API tokens. The owner chooses per repository how the workstation reaches it (`ssh`, `https`,
 * or the workstation default of the git host), and per workstation which key to use. Nothing here carries a secret:
 * keys stay on the workstation, the server learns the public key and the result of a check through `git.report`.
 */

/**
 * The owner chooses how the workstation reaches a repository: `ssh` (a key on the workstation), `https` (API token or
 * CLI login), or `null` (the workstation default of the git host). Every workstation holding a clone is told, so its
 * `origin` remote follows (`repo.access`).
 */
export async function setRepoAccessMethod(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  accessMethod: GitAccessMethod | null,
): Promise<void> {
  const workstations: string[] = [];
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    const r = await one(
      tx,
      'SELECT id, remote_url, forge_kind, access_method FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
      [repoId, projectId],
    );
    if (!r) throw notFound('repository not found');
    if ((r.access_method ?? null) === accessMethod) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectRepoAccessSet', payload: { projectId, repoId, accessMethod } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    const ws = await rows(
      tx,
      `SELECT w.id FROM workstation_repos wr JOIN workstations w ON w.id = wr.workstation_id
        WHERE wr.project_repo_id=$1 AND w.status='active'`,
      [repoId],
    );
    for (const w of ws) {
      await enqueueRunnerCommand(tx, w.id as string, 'repo.access', {
        repoId,
        remoteUrl: r.remote_url,
        ...(accessMethod ? { accessMethod } : {}),
        ...(r.forge_kind ? { forge: r.forge_kind } : {}),
        ...(await postAsFieldFor(tx, projectId, w.id as string, { write: false })),
      });
      workstations.push(w.id as string);
    }
  });
  for (const id of workstations)
    void Promise.resolve(ctx.services.gateway.deliverPending(id)).catch(() => undefined);
}

/**
 * The Git hosts section asks the workstation to prepare an SSH key, record the access default or check that SSH
 * works (`git.ssh`). The answer is the next `git.report` (public key, last check).
 */
export async function requestGitSsh(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  body: GitSshPayload,
): Promise<void> {
  const w = await one(
    ctx.pool,
    `SELECT id FROM workstations WHERE id=$1 AND user_id=$2 AND status='active'`,
    [workstationId, user.id],
  );
  if (!w) throw notFound('workstation not found');
  await enqueueRunnerCommand(ctx.pool, workstationId, 'git.ssh', body as unknown as Record<string, unknown>);
  void Promise.resolve(ctx.services.gateway.deliverPending(workstationId)).catch(() => undefined);
}

/**
 * GWP-247: where the team may work on GitHub and the default owner, changed on the computer that holds the sign-in
 * (`github.access`). Nothing is stored here; the answer is the next `git.report` (facts only, never a token). Returns
 * the command id, so the page can read a refusal (`readGitHubAccess`).
 */
export async function requestGitHubAccess(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  body: GitHubAccessPayload,
): Promise<string> {
  const w = await one(
    ctx.pool,
    `SELECT id FROM workstations WHERE id=$1 AND user_id=$2 AND status='active'`,
    [workstationId, user.id],
  );
  if (!w) throw notFound('workstation not found');
  const commandId = await enqueueRunnerCommand(
    ctx.pool,
    workstationId,
    'github.access',
    body as unknown as Record<string, unknown>,
  );
  void Promise.resolve(ctx.services.gateway.deliverPending(workstationId)).catch(() => undefined);
  return commandId;
}

/**
 * Where one GitHub access change is: still waiting, taken, refused (with a stable reason code, never the runner's own
 * text) or expired. Only the owner of the computer can read it; another user's computer or another command is not found.
 */
export async function readGitHubAccess(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  commandId: string,
): Promise<GitHubAccessStatusDto> {
  const r = await one(
    ctx.pool,
    `SELECT c.status, c.last_error, c.expires_at FROM runner_commands c
       JOIN workstations w ON w.id = c.workstation_id
      WHERE c.id=$1 AND c.workstation_id=$2 AND c.type='github.access' AND w.user_id=$3`,
    [commandId, workstationId, user.id],
  );
  if (!r) throw notFound('request not found');
  if (r.status === 'done') return { state: 'done', reason: null };
  if (r.status === 'failed') return { state: 'refused', reason: githubAccessRefusal(r.last_error) };
  if (r.expires_at && +new Date(r.expires_at) < +ctx.clock.now()) return { state: 'expired', reason: null };
  return { state: 'pending', reason: null };
}
