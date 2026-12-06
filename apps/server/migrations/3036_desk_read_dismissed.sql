-- Desk items dismissed as read (Dismiss on an FYI item, Mark all as read): set when the item was closed that way, cleared
-- on Restore. Only such items may be restored; a declined question or a rejected approval never is.
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS read_dismissed_at timestamptz;
