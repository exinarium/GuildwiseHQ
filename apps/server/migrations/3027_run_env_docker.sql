-- Whether docker/compose steps may run in a run environment and which switch is off (reported by the runner).
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS docker jsonb;
