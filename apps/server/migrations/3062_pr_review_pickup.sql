-- PR review pick-up. When the pull request or merge trigger was first turned on for a repository (pull requests opened
-- before are not reviewed), the last webhook hint, and why the last pull request list was asked for (a webhook hint, or
-- the poll).
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS pr_review_since timestamptz;
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS pr_review_webhook_at timestamptz;
ALTER TABLE pr_review_polls ADD COLUMN IF NOT EXISTS reason text;
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   ALTER TABLE pr_review_polls DROP COLUMN IF EXISTS reason;
--   ALTER TABLE project_repos DROP COLUMN IF EXISTS pr_review_webhook_at;
--   ALTER TABLE project_repos DROP COLUMN IF EXISTS pr_review_since;
