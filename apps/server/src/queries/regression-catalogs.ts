import { RegressionCatalogSchema } from '@aom/shared';
import { z } from 'zod';
import { iso, type Queryable, rows } from '../db/sql.ts';

/** The areas of each repository of a project as the runner last listed them (GWP-384). */
export async function regressionCatalogsOf(db: Queryable, projectId: string) {
  const r = await rows(
    db,
    `SELECT c.repo_id, c.commit, c.source, c.areas, c.listed_at, pr.name AS repo_name
       FROM regression_catalogs c JOIN project_repos pr ON pr.id = c.repo_id
      WHERE c.project_id=$1 AND pr.removed_at IS NULL ORDER BY pr.name`,
    [projectId],
  );
  return r.map((x) => {
    const stored = (x.areas ?? {}) as { areas?: unknown[]; warnings?: string[] };
    return RegressionCatalogSchema.extend({ repoName: z.string() }).parse({
      repoId: x.repo_id,
      commit: x.commit,
      listedAt: iso(x.listed_at) as string,
      source: x.source,
      areas: stored.areas ?? [],
      ...(stored.warnings?.length ? { warnings: stored.warnings } : {}),
      repoName: x.repo_name,
    });
  });
}
