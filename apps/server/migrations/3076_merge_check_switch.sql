-- The project owner's switch for the merge check is projects.merge_check_enabled (3071, default true). These columns
-- let the run after a merge skip the unit suites the merge check already ran for that merge.

-- The unit suites the merge check covered for every merge folded into this after-merge run (unitSuiteKey); null: none
-- (runs queued before this column skip nothing).
ALTER TABLE post_merge_runs ADD COLUMN IF NOT EXISTS skip_suites text[];
-- The suites a merge-check job ran whole: lower(name) -> unitSuiteKey (null: a job recorded before this column).
ALTER TABLE merge_check_batches ADD COLUMN IF NOT EXISTS suite_keys jsonb;
-- The suites the merge check covered on the tested result that landed this entry: [{name, key, passed}].
ALTER TABLE merge_check_entries ADD COLUMN IF NOT EXISTS covered_suites jsonb;
