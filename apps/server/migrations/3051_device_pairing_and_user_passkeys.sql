-- Adding a phone by scanning a code: the short-lived, single-use codes (only their hash), the sign-in passkeys a phone
-- makes while pairing, and the passkey behind a passkey session. Additive and operational (no foreign keys to
-- projection tables), like the push tables.
CREATE TABLE IF NOT EXISTS user_passkeys (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL,
  credential_id  text NOT NULL UNIQUE,
  public_key     text NOT NULL,
  alg            integer NOT NULL,
  sign_count     bigint NOT NULL DEFAULT 0,
  transports     jsonb NOT NULL DEFAULT '[]',
  name           text NOT NULL,
  created_at     timestamptz NOT NULL,
  last_used_at   timestamptz,
  removed_at     timestamptz
);
CREATE INDEX IF NOT EXISTS user_passkeys_user ON user_passkeys (user_id) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS device_pairings (
  id                  uuid PRIMARY KEY,
  user_id             uuid NOT NULL,
  token_hash          text NOT NULL UNIQUE,
  created_session_id  text NOT NULL,
  created_at          timestamptz NOT NULL,
  expires_at          timestamptz NOT NULL,
  used_at             timestamptz,
  ended_at            timestamptz,
  passkey_id          uuid
);
CREATE INDEX IF NOT EXISTS device_pairings_user ON device_pairings (user_id, created_at);

-- Passkey sign-in challenges: single use, three minutes.
CREATE TABLE IF NOT EXISTS passkey_sign_in_challenges (
  id          uuid PRIMARY KEY,
  challenge   text NOT NULL,
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);

ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS passkey_id uuid;
CREATE INDEX IF NOT EXISTS auth_sessions_passkey ON auth_sessions (passkey_id) WHERE passkey_id IS NOT NULL;
