-- Per-repository PR review settings (projection of ProjectRepoPrReviewSettingsSet). NULL: no settings, today's behaviour.
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS pr_review_settings jsonb;
-- What a reviewer run used: the effort it was started with and the REVIEW.md it read (null: none, or an older runner).
ALTER TABLE pr_review_runs ADD COLUMN IF NOT EXISTS effort text;
ALTER TABLE pr_review_runs ADD COLUMN IF NOT EXISTS house_rules jsonb;
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   ALTER TABLE pr_review_runs DROP COLUMN IF EXISTS house_rules;
--   ALTER TABLE pr_review_runs DROP COLUMN IF EXISTS effort;
--   ALTER TABLE project_repos DROP COLUMN IF EXISTS pr_review_settings;
