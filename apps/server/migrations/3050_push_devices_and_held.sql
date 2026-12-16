-- Phones and watches: what each push device is and the watch that mirrors a phone, and the routine Desk decisions held
-- during quiet hours. Additive and operational (no foreign keys to projection tables), like the other push tables.
ALTER TABLE push_subscriptions
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'computer' CHECK (kind IN ('phone','tablet','computer')),
  ADD COLUMN IF NOT EXISTS passkey_id uuid,
  ADD COLUMN IF NOT EXISTS paired_at timestamptz,
  ADD COLUMN IF NOT EXISTS watch text CHECK (watch IN ('wear_os'));

-- The same rule as the label test "phone added" used before, so the answer does not change for anyone.
UPDATE push_subscriptions SET kind = CASE
  WHEN label ~ '^iPad\M' THEN 'tablet'
  WHEN label ~ '^(Android|iPhone)\M' THEN 'phone'
  ELSE 'computer' END;

-- A routine Desk decision that reached a person in their quiet hours: pushed when the quiet hours end.
CREATE TABLE IF NOT EXISTS push_held (
  user_id       uuid NOT NULL,
  org_id        uuid NOT NULL,
  desk_item_id  uuid NOT NULL,
  held_at       timestamptz NOT NULL,
  PRIMARY KEY (user_id, desk_item_id)
);
CREATE INDEX IF NOT EXISTS push_held_by_time ON push_held (held_at);
