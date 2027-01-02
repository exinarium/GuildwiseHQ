-- The test copy of a bootstrap job waits for its own environment check (env.ensure) before it starts, and for the exact
-- tool question on the Desk when the check needs an answer. Both come only from bootstrap events.
ALTER TABLE bootstrap_steps ADD COLUMN IF NOT EXISTS env_check_id uuid;
ALTER TABLE bootstrap_steps ADD COLUMN IF NOT EXISTS waiting_for jsonb;
