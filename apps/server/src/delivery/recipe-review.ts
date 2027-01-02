import {
  DeliverySetupSchema,
  RECIPE_FILES_CAPABILITY,
  RecipeFilesResultSchema,
  type RecipeFilesStatusDto,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable } from '../db/sql.ts';
import { conflict, forbidden, notFound } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import {
  loadRecipeRow,
  NO_PROJECT_VAULT,
  projectVault,
  requestRecipeInspect,
  workstationForVault,
} from './recipes.ts';
import { requestDeployRun } from './runs.ts';
import { projectOwnerOrThrow } from './setup.ts';

/**
 * Review of a recipe written by hand (no setup.json) on the Environments page: the text of `delivery/` read by the computer
 * that holds the project vault (`recipe.files`, read-only), and a dry run bound to the version the Owner looked at.
 */

export const RECIPE_FILES_TTL_MS = 5 * 60_000;

/** Why a computer cannot send the files of the recipe (null: it can). */
export async function recipeFilesBlockedReason(db: Queryable, workstationId: string): Promise<string | null> {
  const w = await one(
    db,
    `SELECT w.name, c.capabilities FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id WHERE w.id=$1`,
    [workstationId],
  );
  if (!w) return null;
  return (w.capabilities ?? []).includes(RECIPE_FILES_CAPABILITY)
    ? null
    : `Update Guildwise on ${w.name} to show the files here.`;
}

/**
 * Asks the computer that holds the project vault for the text of the observed recipe version. Any member who sees the project
 * may read it (they already see the parsed recipe). One read per observed version every five minutes: a request while one is
 * on its way, or answered in the last five minutes, gets that one back.
 */
export async function requestRecipeFiles(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
): Promise<{ commandId: string; hash: string }> {
  await loadVisibleProject(ctx.pool, user.id, projectId);
  const row = await loadRecipeRow(ctx.pool, projectId);
  if (!row?.present || !row.observed_hash) throw notFound('this project has no delivery recipe', 'no_recipe');
  const hash = row.observed_hash as string;
  const vault = await projectVault(ctx.pool, projectId);
  if (!vault) throw conflict('no_vault', NO_PROJECT_VAULT);
  const wsId = await workstationForVault(ctx.pool, projectId, vault, vault.orgId);
  if (!wsId) throw conflict('no_workstation', 'no computer of the project can read the project files');
  const why = await recipeFilesBlockedReason(ctx.pool, wsId);
  if (why) throw conflict('runner_outdated', why);
  const now = ctx.clock.now();
  const since = new Date(now.getTime() - RECIPE_FILES_TTL_MS).toISOString();
  // Reuse only a read that can still arrive (not expired: an expired command is never delivered) or one that succeeded;
  // a failed read is asked again, so "Load again" really loads again.
  const recent = await one(
    ctx.pool,
    `SELECT id FROM runner_commands
      WHERE type='recipe.files' AND payload->>'projectId'=$1 AND payload->>'expectHash'=$2
        AND ((status IN ('pending','sent') AND (expires_at IS NULL OR expires_at > $4))
          OR (status='done' AND created_at >= $3 AND result->>'ok' = 'true'))
      ORDER BY created_at DESC LIMIT 1`,
    [projectId, hash, since, now.toISOString()],
  );
  if (recent) return { commandId: recent.id as string, hash };
  const commandId = await enqueueRunnerCommand(
    ctx.pool,
    wsId,
    'recipe.files',
    {
      projectId,
      vault: { vaultId: vault.vaultId, storage: vault.storage, folder: vault.folder },
      ...(vault.storage === 'git' && row.observed_commit ? { commit: row.observed_commit } : {}),
      expectHash: hash,
    },
    new Date(ctx.clock.now().getTime() + RECIPE_FILES_TTL_MS),
  );
  void Promise.resolve(ctx.services.gateway.deliverPending(wsId)).catch(() => undefined);
  return { commandId, hash };
}

/** The answer of `requestRecipeFiles`. When the files read are not the observed version, the vault moved: inspect again. */
export async function recipeFilesResult(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  commandId: string,
): Promise<RecipeFilesStatusDto> {
  await loadVisibleProject(ctx.pool, user.id, projectId);
  const r = await one(
    ctx.pool,
    `SELECT status, result, payload, expires_at FROM runner_commands
      WHERE id=$1 AND type='recipe.files' AND payload->>'projectId' = $2`,
    [commandId, projectId],
  );
  if (!r) throw notFound('no such read (it expires after five minutes)');
  const row = await loadRecipeRow(ctx.pool, projectId);
  const observedHash = row?.present ? ((row.observed_hash as string | null) ?? null) : null;
  const base = { commandId, current: false, observedHash };
  if (r.status === 'failed') return { ...base, status: 'failed', result: null };
  if (r.status === 'done') {
    const parsed = RecipeFilesResultSchema.safeParse(r.result);
    const result = parsed.success ? parsed.data : null;
    const current = !!result?.ok && result.hash === observedHash;
    const expected = (r.payload as { expectHash?: string } | null)?.expectHash;
    if (result?.ok && !current && result.hash !== expected)
      void requestRecipeInspect(ctx, projectId).catch(() => undefined);
    return { ...base, status: 'done', result, current };
  }
  if (r.expires_at && new Date(r.expires_at as string).getTime() < ctx.clock.now().getTime())
    return { ...base, status: 'expired', result: null };
  return { ...base, status: 'pending', result: null };
}

/**
 * Dry run one environment of a recipe written by hand: the script runs with AOM_DEPLOY_DRY_RUN=1 through the normal deploy
 * path, as a trial (never counts as a release). The Owner only (a script written by hand may not honour "only check"), and
 * only the version the Owner looked at. A project with a setup.json uses the setup screen's dry run instead.
 */
export async function requestRecipeDryRun(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  env: string,
  hash: string,
): Promise<ReturnType<typeof requestDeployRun>> {
  const p = await projectOwnerOrThrow(ctx, user, projectId);
  if ((await orgRoleOf(ctx.pool, user.id, p.org_id)) !== 'owner')
    throw forbidden(
      'this script was written by hand and may not stop at "only check": only the Owner can dry run it',
    );
  const row = await loadRecipeRow(ctx.pool, projectId);
  if (!row?.present || !row.observed_hash) throw notFound('this project has no delivery recipe', 'no_recipe');
  if (DeliverySetupSchema.safeParse(row.setup ?? null).success)
    throw conflict(
      'use_setup_dry_run',
      'this environment is set up on the setup screen: use Try it without changing anything',
    );
  if (row.observed_hash !== hash)
    throw conflict('recipe_changed', 'the recipe changed since you looked at it: review the new version');
  return requestDeployRun(ctx, {
    projectId,
    env,
    trigger: 'request',
    trial: true,
    dryRun: true,
    expectHash: hash,
    requester: { kind: 'owner', id: user.id, name: user.displayName, provenance: 'session' },
  });
}
