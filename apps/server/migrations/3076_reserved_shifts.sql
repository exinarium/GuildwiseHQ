-- A shift started for waiting work (a BA task, a question or a DevOps request) ahead of the queued cards: at most one
-- such shift runs on a workstation at a time. It takes a slot of the limit like any other shift; this is only a marker.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS reserved boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS shifts_reserved_open ON shifts (workstation_id) WHERE reserved AND status <> 'ended';

-- Why a queued BA task waits ('shift_limit': every BA that could work it is on a full workstation) and since when.
ALTER TABLE ba_tasks ADD COLUMN IF NOT EXISTS wait_reason text;
ALTER TABLE ba_tasks ADD COLUMN IF NOT EXISTS wait_since timestamptz;
