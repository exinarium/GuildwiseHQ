-- GWP-385: what a failed suite run's failures were compared with in CI (counts, the sandbox-only list, the CI sources).
-- Projection of FullSuiteFailed.ciComparison. No foreign keys (projection rebuild).
ALTER TABLE test_runs ADD COLUMN IF NOT EXISTS ci_comparison jsonb;
