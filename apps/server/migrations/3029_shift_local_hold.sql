-- A shift the runner accepted but holds until a yes on the workstation (from approvals.held): it takes no slot.
-- Not the same as the dispatcher's HELD_SQL ("waited on").
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS local_hold_at timestamptz;
CREATE INDEX IF NOT EXISTS shifts_local_hold_idx ON shifts (workstation_id) WHERE local_hold_at IS NOT NULL;
