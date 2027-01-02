-- Settings "Is everything working?": the last preflight check records a runner reported (`preflight.report`, the same
-- list as `guildwise-runner doctor --json`, details already redacted on the computer) and the last "Check again".
-- Operational data. No token, key or credential is stored here.
ALTER TABLE workstations
  ADD COLUMN IF NOT EXISTS preflight jsonb,
  ADD COLUMN IF NOT EXISTS preflight_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS preflight_requested_at timestamptz;
