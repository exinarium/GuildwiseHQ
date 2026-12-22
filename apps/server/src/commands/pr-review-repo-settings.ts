import {
  effectivePrReviewRepoSettings,
  type OrgRole,
  type PrReviewRepoSettings,
  type PrReviewRepoSettingsResponse,
  streamId,
} from '@aom/shared';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { notFound } from '../errors.ts';
import { parseStoredPrReviewSettings } from '../review/repo-settings.ts';
import { projectScope, userActor } from './common.ts';
import { requireSpendOwner } from './pr-review-cap.ts';

/**
 * Per-repository PR review settings. They refine the project's settings (daily cap, second reviewer), never replace
 * them: kinds and caps per kind and the first reviewer's model and effort. Triggers and branches are stored here and
 * read by the workflow wiring.
 */

async function repoOf(db: Queryable, projectId: string, repoId: string) {
  const row = await one(
    db,
    'SELECT id, pr_review_settings FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
    [repoId, projectId],
  );
  if (!row) throw notFound('repository not found');
  return row;
}

/** What is stored for a repository (null: none) and what applies. Any project member can read it. */
export async function getPrReviewRepoSettings(
  ctx: Ctx,
  userId: string,
  projectId: string,
  repoId: string,
): Promise<PrReviewRepoSettingsResponse> {
  await loadVisibleProject(ctx.pool, userId, projectId);
  const row = await repoOf(ctx.pool, projectId, repoId);
  const stored = parseStoredPrReviewSettings(row.pr_review_settings);
  return { repoId, stored, effective: effectivePrReviewRepoSettings(stored) };
}

/** Replaces a repository's settings whole (null resets to today's behaviour). No event when nothing changes. */
export async function setPrReviewRepoSettings(
  ctx: Ctx,
  user: { id: string },
  org: { id: string; role: OrgRole | null },
  projectId: string,
  repoId: string,
  settings: PrReviewRepoSettings | null,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await requireSpendOwner(tx, user, org, projectId);
    const row = await repoOf(tx, projectId, repoId);
    if (sameJson(row.pr_review_settings ?? null, settings)) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectRepoPrReviewSettingsSet',
            payload: { projectId, repoId, settings, by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

/** Deep equality of two JSON values (key order ignored). */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  const ka = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return (
    ka.length === kb.length &&
    ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}
