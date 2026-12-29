-- How the Guildwise app is installed on a computer, read from the command it reported when it last connected:
-- 'system' (its own user: a system service or the LaunchDaemon), 'own' (the person's own account) or 'wsl', and the
-- name of a named install. The health page shows the matching restart command for a computer that is offline.
-- NULL: not reported (never connected, or an older version). Operational data, no secret.
ALTER TABLE workstations
  ADD COLUMN IF NOT EXISTS runner_install text
    CHECK (runner_install IS NULL OR runner_install IN ('system', 'own', 'wsl')),
  ADD COLUMN IF NOT EXISTS runner_instance text;
