-- GWP-517: whether a pull request may be linked to a card (and its text sent to the reviewer) depends on provider facts:
-- the fork status (pr_open_changes.cross_repo) and the base repository's visibility (pr_review_polls.repo_visibility).
-- NULL means unknown; an unknown fork status is treated as a fork and an unknown visibility as public. Both are
-- operational (rewritten on every poll), so no foreign keys and no projection rebuild. Existing rows are reset to unknown:
-- the next poll rewrites them. This also clears any `false` an older runner stored for "unknown".
ALTER TABLE pr_open_changes ALTER COLUMN cross_repo DROP NOT NULL;
ALTER TABLE pr_open_changes ALTER COLUMN cross_repo DROP DEFAULT;
UPDATE pr_open_changes SET cross_repo = NULL;
ALTER TABLE pr_review_polls ADD COLUMN IF NOT EXISTS repo_visibility text
  CHECK (repo_visibility IN ('public', 'private', 'internal'));
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   ALTER TABLE pr_review_polls DROP COLUMN IF EXISTS repo_visibility;
--   UPDATE pr_open_changes SET cross_repo = false WHERE cross_repo IS NULL;
--   ALTER TABLE pr_open_changes ALTER COLUMN cross_repo SET DEFAULT false, ALTER COLUMN cross_repo SET NOT NULL;
