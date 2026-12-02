-- Per-person snooze of a desk item (projection of DeskItemSnoozed / DeskItemUnsnoozed; a later escalation, re-raise,
-- merge, reopen or block of the item deletes its rows). Replaces desk_follow_ups.snoozed_until.
CREATE TABLE IF NOT EXISTS desk_snoozes (
  desk_item_id uuid        NOT NULL,
  user_id      uuid        NOT NULL,
  org_id       uuid        NOT NULL,
  until        timestamptz NOT NULL,
  snoozed_at   timestamptz NOT NULL,
  PRIMARY KEY (desk_item_id, user_id)
);
CREATE INDEX IF NOT EXISTS desk_snoozes_user ON desk_snoozes (user_id, until);

-- Keep every snooze that is still running, for the person who set it (the latest DeskItemSnoozed of the item, which
-- is the one desk_follow_ups holds today).
INSERT INTO desk_snoozes (desk_item_id, user_id, org_id, until, snoozed_at)
SELECT f.desk_item_id, (last.payload->>'by')::uuid, f.org_id, f.snoozed_until, last.created_at
  FROM desk_follow_ups f
  JOIN LATERAL (SELECT e.payload, e.created_at FROM events e
                 WHERE e.stream_id = 'desk-' || f.desk_item_id::text AND e.type = 'DeskItemSnoozed'
                 ORDER BY e.seq DESC LIMIT 1) last ON true
 WHERE f.snoozed_until > now()
ON CONFLICT DO NOTHING;

-- The column is no longer read or written.
UPDATE desk_follow_ups SET snoozed_until = NULL WHERE snoozed_until IS NOT NULL;
