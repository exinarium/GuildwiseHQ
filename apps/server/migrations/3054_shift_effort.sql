-- The effort a shift was started with: the agent.effort of its shift.start (after the card's model override and the
-- kind's own model settings), projected from ShiftEffortRecorded. NULL: not recorded (every shift before this column,
-- and a shift started without an effort, which runs on the runtime's own default). No default, no backfill.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS effort text;
