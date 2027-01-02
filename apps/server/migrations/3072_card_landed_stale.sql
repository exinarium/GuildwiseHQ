-- A reopened card no longer counts as landed: the projection clears its landed_at stamp. This keeps the lookup of
-- stamped cards that no longer count as landed cheap.
CREATE INDEX IF NOT EXISTS cards_landed_stale ON cards (id)
  WHERE landed_at IS NOT NULL AND status NOT IN ('done','cancelled') AND merged_into_working_at IS NULL;
