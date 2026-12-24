-- Who set each order between cards and when (the dependencies panel shows "set by"). NULL for orders older than this column.
ALTER TABLE card_dependencies
  ADD COLUMN added_by_kind text,
  ADD COLUMN added_by_id   uuid,
  ADD COLUMN added_at      timestamptz;
