-- Watch answers: a per-device key for the Apple Watch Shortcut (only its hash is kept), the prompts it was shown, and
-- the passkey challenges that issue or renew it. Operational tables: no foreign keys to projection tables (users,
-- organizations), so they survive a projection rebuild. The audit record is the DeskNotificationActionTaken event
-- (channel 'watch') and the WatchKey* events.
CREATE TABLE IF NOT EXISTS device_keys (
  id                       uuid PRIMARY KEY,
  user_id                  uuid NOT NULL,
  org_id                   uuid NOT NULL,
  kind                     text NOT NULL CHECK (kind IN ('watch_shortcut')),
  label                    text NOT NULL,
  key_hash                 text NOT NULL UNIQUE,
  issued_with_passkey_id   uuid NOT NULL,
  issued_with_passkey_kind text NOT NULL CHECK (issued_with_passkey_kind IN ('sign_in','approval')),
  created_at               timestamptz NOT NULL,
  renewed_at               timestamptz,
  expires_at               timestamptz NOT NULL,
  renew_reminded_at        timestamptz,
  first_used_at            timestamptz,
  last_used_at             timestamptz,
  refusals_in_row          integer NOT NULL DEFAULT 0,
  revoked_at               timestamptz,
  revoked_reason           text CHECK (revoked_reason IN
    ('owner','replaced','expired','alarm','passkey_removed','offboarded','account_locked'))
);
CREATE UNIQUE INDEX IF NOT EXISTS device_keys_one_active ON device_keys (user_id, org_id, kind) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS device_keys_passkey ON device_keys (issued_with_passkey_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS device_key_challenges (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL,
  purpose       text NOT NULL CHECK (purpose IN ('watch-key-issue','watch-key-renew')),
  device_key_id uuid REFERENCES device_keys(id),
  challenge     text NOT NULL,
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz
);

CREATE TABLE IF NOT EXISTS watch_prompts (
  id             uuid PRIMARY KEY,
  device_key_id  uuid NOT NULL REFERENCES device_keys(id),
  user_id        uuid NOT NULL,
  org_id         uuid NOT NULL,
  desk_item_id   uuid NOT NULL,
  item_version   text NOT NULL,
  level          text NOT NULL CHECK (level IN ('routine','passkey')),
  shown_title    text NOT NULL,
  shown_body     text NOT NULL,
  choices        jsonb NOT NULL,
  push_category  text,
  push_subject   text,
  push_sent_at   timestamptz,
  ask_back_of    uuid REFERENCES watch_prompts(id),
  created_at     timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  outcome        text CHECK (outcome IN ('answered','not_now','asked_back','refused')),
  -- sha256 of the request (choice / words / notNow): an identical retry returns the first read-back
  answer_hash    text,
  -- the held answer this prompt made
  pending_id     uuid
);
CREATE INDEX IF NOT EXISTS watch_prompts_key_used ON watch_prompts (device_key_id, used_at);

ALTER TABLE desk_pending_answers ADD COLUMN IF NOT EXISTS device_key_id uuid;
ALTER TABLE desk_pending_answers ADD COLUMN IF NOT EXISTS prompt_id uuid;
ALTER TABLE desk_pending_answers ADD COLUMN IF NOT EXISTS words text;
