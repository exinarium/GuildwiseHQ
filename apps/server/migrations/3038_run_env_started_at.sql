-- When a run environment was last started or restarted: the idle deadline of a manual environment never runs past it +
-- the longest run, so a restart or revive gets a full longest run again. Operational data (not a projection): replay-safe.
ALTER TABLE run_environments ADD COLUMN IF NOT EXISTS started_at timestamptz;
