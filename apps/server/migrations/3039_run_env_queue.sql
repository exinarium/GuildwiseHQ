-- An environment whose app has a fixed port waits in a queue ('queued') for the environment that holds the port.
-- Operational data (not a projection): replay-safe.
ALTER TABLE run_environments DROP CONSTRAINT IF EXISTS run_environments_state_check;
ALTER TABLE run_environments ADD CONSTRAINT run_environments_state_check CHECK (state IN
  ('requested','preparing','queued','starting','healthy','degraded','stopping','stopped','failed'));
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS waiting_for jsonb;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS queued_at timestamptz;
