-- The Guildwise app on a person's phone: a per-person, per-organization key (only its hash is kept), the one-time
-- pairing codes that make it (only their hash is kept) and the passkey challenges that allow a code. Operational
-- tables: no foreign keys to projection tables (users, organizations), so they survive a projection rebuild. Kept
-- apart from device_keys, which the watch answers read without a kind filter.
CREATE TABLE IF NOT EXISTS phone_keys (
  id                       uuid PRIMARY KEY,
  user_id                  uuid NOT NULL,
  org_id                   uuid NOT NULL,
  device_kind              text NOT NULL DEFAULT 'phone' CHECK (device_kind IN ('phone')),
  label                    text NOT NULL,
  platform                 text CHECK (platform IN ('ios','android','other')),
  key_hash                 text NOT NULL UNIQUE,
  issued_with_passkey_id   uuid NOT NULL,
  issued_with_passkey_kind text NOT NULL CHECK (issued_with_passkey_kind IN ('sign_in','approval')),
  pairing_id               uuid NOT NULL,
  created_at               timestamptz NOT NULL,
  expires_at               timestamptz NOT NULL,
  last_used_at             timestamptz,
  revoked_at               timestamptz,
  revoked_reason           text CHECK (revoked_reason IN
    ('owner','expired','passkey_removed','offboarded','account_locked'))
);
CREATE INDEX IF NOT EXISTS phone_keys_live ON phone_keys (user_id, org_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS phone_keys_passkey ON phone_keys (issued_with_passkey_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS phone_key_challenges (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL,
  org_id      uuid NOT NULL,
  challenge   text NOT NULL,
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);

CREATE TABLE IF NOT EXISTS phone_pairings (
  id                       uuid PRIMARY KEY,
  user_id                  uuid NOT NULL,
  org_id                   uuid NOT NULL,
  code_hash                text NOT NULL UNIQUE,
  issued_with_passkey_id   uuid NOT NULL,
  issued_with_passkey_kind text NOT NULL CHECK (issued_with_passkey_kind IN ('sign_in','approval')),
  created_at               timestamptz NOT NULL,
  expires_at               timestamptz NOT NULL,
  used_at                  timestamptz,
  ended_at                 timestamptz,
  phone_key_id             uuid
);
CREATE INDEX IF NOT EXISTS phone_pairings_open ON phone_pairings (user_id) WHERE used_at IS NULL AND ended_at IS NULL;
