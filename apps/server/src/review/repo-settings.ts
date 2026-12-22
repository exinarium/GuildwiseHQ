import { type PrReviewRepoSettings, PrReviewRepoSettingsSchema } from '@aom/shared';
import { one, type Queryable } from '../db/sql.ts';

/** A stored value as settings; an invalid value (for example a model since removed) is null: today's behaviour. */
export function parseStoredPrReviewSettings(value: unknown): PrReviewRepoSettings | null {
  if (value === null || value === undefined) return null;
  const r = PrReviewRepoSettingsSchema.safeParse(value);
  return r.success ? r.data : null;
}

/** The PR review settings of a repository; null when it has none (or the stored value no longer validates). */
export async function loadPrReviewRepoSettings(
  db: Queryable,
  repoId: string | null | undefined,
): Promise<PrReviewRepoSettings | null> {
  if (!repoId) return null;
  const row = await one(db, 'SELECT pr_review_settings FROM project_repos WHERE id=$1', [repoId]);
  return parseStoredPrReviewSettings(row?.pr_review_settings);
}

/** The settings of the repository of a recorded pull request. */
export async function loadPrReviewSettingsOfPr(
  db: Queryable,
  prReviewId: string,
): Promise<PrReviewRepoSettings | null> {
  const row = await one(
    db,
    `SELECT r.pr_review_settings FROM pr_reviews pr JOIN project_repos r ON r.id = pr.project_repo_id WHERE pr.id=$1`,
    [prReviewId],
  );
  return parseStoredPrReviewSettings(row?.pr_review_settings);
}
