-- The coarse device a person made a Desk decision on (never a user-agent, address or fingerprint). Rows decided before
-- this change keep NULL: the history shows "device not recorded".
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS decided_device text
  CHECK (decided_device IN ('computer','phone','watch','one_tap_link','passkey','computer_itself'));

-- A hold refused from the Desk remembers where it was refused, for the decision recorded when the hold closes.
ALTER TABLE workstation_holds ADD COLUMN IF NOT EXISTS deny_device text
  CHECK (deny_device IN ('computer','phone','watch','one_tap_link','passkey','computer_itself'));

CREATE INDEX IF NOT EXISTS desk_items_history_idx ON desk_items (answered_at DESC, id DESC)
  WHERE status IN ('answered','dismissed');
