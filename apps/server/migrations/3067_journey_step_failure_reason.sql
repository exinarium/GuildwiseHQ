-- The outcome a journey step ended with and, for a failed step, why it failed (redacted, at most 500 characters), from
-- JourneyStepCompleted. The instance page shows the reason on a failed 'Review on GitHub' step.
-- No backfill: rows from before this change keep NULL (the page shows "No reason recorded"); a projection rebuild fills
-- them from the events.
ALTER TABLE journey_step_runs ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE journey_step_runs ADD COLUMN IF NOT EXISTS failure_reason text;
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   ALTER TABLE journey_step_runs DROP COLUMN IF EXISTS failure_reason, DROP COLUMN IF EXISTS outcome;
