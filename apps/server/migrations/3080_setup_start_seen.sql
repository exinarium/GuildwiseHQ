-- The setup hub opens by itself once per person (UserSetupStartSeen): when this user was first shown /start while
-- their organization had no project. NULL: never shown, so `/` sends them to /start once. Everyone who exists when
-- this migration runs has already found their way around, so they count as seen. A rebuild of the projections keeps
-- that for users with no event (projections/rebuild.ts).
ALTER TABLE users ADD COLUMN setup_start_seen_at timestamptz;
UPDATE users SET setup_start_seen_at = now() WHERE setup_start_seen_at IS NULL;
