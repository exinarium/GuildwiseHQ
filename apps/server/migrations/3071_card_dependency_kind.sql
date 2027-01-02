-- The kind of each order between cards: 'code' (needs the other card's code; waits for it to land at every stage but
-- planning and design) or 'order' (only lands after it; built ahead and held before Finalize). Existing rows are 'code'.
ALTER TABLE card_dependencies
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'code' CHECK (kind IN ('code','order'));
-- The first time the card counted as landed (merged into the working branch, done or cancelled); set by the projection.
ALTER TABLE cards ADD COLUMN IF NOT EXISTS landed_at timestamptz;
UPDATE cards SET landed_at = COALESCE(merged_into_working_at, updated_at)
 WHERE landed_at IS NULL AND (status IN ('done','cancelled') OR merged_into_working_at IS NOT NULL);
-- The projection stamps landed_at after every event; this keeps the lookup of cards still to stamp cheap.
CREATE INDEX IF NOT EXISTS cards_landed_unstamped ON cards (id)
  WHERE landed_at IS NULL AND (status IN ('done','cancelled') OR merged_into_working_at IS NOT NULL);
