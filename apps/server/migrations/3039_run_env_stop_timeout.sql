-- A stop the runner never confirmed: when the environment entered 'stopping', when the server sent run.stop again, and
-- when it gave up. Operational data (not a projection): kept by a projection rebuild.
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stopping_since timestamptz;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_resent_at timestamptz;
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS stop_timed_out_at timestamptz;
UPDATE run_environments SET stopping_since = COALESCE(stop_requested_at, updated_at)
 WHERE state = 'stopping' AND stopping_since IS NULL;
CREATE INDEX IF NOT EXISTS run_environments_stopping_idx ON run_environments (stopping_since) WHERE state = 'stopping';
