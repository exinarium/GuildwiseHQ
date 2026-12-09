-- Images built by the post-merge run (no push, no tag): their results are stored like suite results, with kind 'image'.
ALTER TABLE test_suite_results DROP CONSTRAINT IF EXISTS test_suite_results_kind_check;
ALTER TABLE test_suite_results ADD CONSTRAINT test_suite_results_kind_check
  CHECK (kind IN ('integration','e2e','unit','image'));
ALTER TABLE post_merge_runs ADD COLUMN images jsonb NOT NULL DEFAULT '[]';
