-- The short command of the Guildwise app on a computer (for example guildwise-runner-uat), as it reported it when it
-- last connected. Pages that show a command for that computer use it while the computer is offline, instead of a
-- placeholder. NULL: not reported (never connected, or an older version). Operational data, no secret.
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS runner_short_cli text;
