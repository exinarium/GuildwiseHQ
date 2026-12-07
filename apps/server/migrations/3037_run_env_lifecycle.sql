-- Environment lifecycle: why the server stopped an environment, the ports it could not free, what started a manual one
-- and when an open panel last kept it alive. Operational data (not a projection): replay-safe.
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_cause text;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_problem jsonb;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS origin text;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS touched_at timestamptz;
