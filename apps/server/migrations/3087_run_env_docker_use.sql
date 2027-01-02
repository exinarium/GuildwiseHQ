-- The Docker parts of a run environment's plan (steps and services that use Docker) and the part the runner refused
-- because Docker is not allowed. The run panel shows its Docker line only when one of them is set.
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS docker_use jsonb, ADD COLUMN IF NOT EXISTS docker_refused jsonb;
