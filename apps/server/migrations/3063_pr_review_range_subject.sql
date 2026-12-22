-- A review subject is a pull request or a commit range on a branch (a merge, or a range a journey step or a schedule
-- asked for). A range subject is reviewed like a pull request and posted as a commit comment on its head. Every query
-- that means "open pull requests" filters subject_kind = 'pull_request'.
ALTER TABLE pr_reviews ADD COLUMN IF NOT EXISTS subject_kind text NOT NULL DEFAULT 'pull_request';
ALTER TABLE pr_reviews DROP CONSTRAINT IF EXISTS pr_reviews_subject_kind_check;
ALTER TABLE pr_reviews ADD CONSTRAINT pr_reviews_subject_kind_check
  CHECK (subject_kind IN ('pull_request', 'commit_range'));
-- null: the first parent of the head
ALTER TABLE pr_reviews ADD COLUMN IF NOT EXISTS range_base_sha text;
ALTER TABLE pr_reviews ADD COLUMN IF NOT EXISTS range_head_sha text;
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   ALTER TABLE pr_reviews DROP CONSTRAINT IF EXISTS pr_reviews_subject_kind_check;
--   ALTER TABLE pr_reviews DROP COLUMN IF EXISTS range_head_sha;
--   ALTER TABLE pr_reviews DROP COLUMN IF EXISTS range_base_sha;
--   ALTER TABLE pr_reviews DROP COLUMN IF EXISTS subject_kind;
