-- "What the regression runs" (GWP-384): the project's scope (null: the defaults, no data step) and the E2E areas the
-- runner last listed per repository. Projections of ProjectRegressionScopeSet and RegressionCatalogListed.
-- No foreign keys (projection rebuild).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS regression_scope jsonb;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS regression_scope_changed_by uuid;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS regression_scope_changed_at timestamptz;
CREATE TABLE IF NOT EXISTS regression_catalogs (
  project_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  commit text NOT NULL,
  source text NOT NULL,
  areas jsonb NOT NULL,
  listed_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, repo_id)
);
