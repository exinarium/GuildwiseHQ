-- The model a shift was started with: the agent.model of its shift.start (after the card's model override and any raise),
-- projected from ShiftModelRecorded. NULL: not recorded (every shift before this column). No default, no backfill.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS start_model text;
