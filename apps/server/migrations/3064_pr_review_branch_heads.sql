-- The branch heads seen by the PR review merge trigger and schedule (operational state, like pr_review_polls). The first
-- sight of a branch stores its head and reviews nothing; a later, different head is a merge. The schedule reviews the
-- commits since the head it last reviewed.
CREATE TABLE IF NOT EXISTS pr_review_branch_heads (
  project_repo_id uuid NOT NULL REFERENCES project_repos(id) ON DELETE CASCADE,
  branch text NOT NULL,
  head_sha text NOT NULL,
  seen_at timestamptz NOT NULL,
  last_scheduled_head text,
  last_scheduled_at timestamptz,
  PRIMARY KEY (project_repo_id, branch)
);
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   DROP TABLE IF EXISTS pr_review_branch_heads;
