-- Passkey approval of a Desk item (a merge, an approval step, a release): one challenge per prompt, bound to the exact
-- version being approved, single use and short lived. Operational (not event-sourced), like desk_action_tokens.
CREATE TABLE IF NOT EXISTS desk_passkey_challenges (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL,
  user_id       uuid NOT NULL,
  desk_item_id  uuid NOT NULL,
  subkind       text NOT NULL,
  version_hash  text NOT NULL,
  version_label text,
  -- the server facts bound (head sha, card, proposal) and, for a release, the body the owner chose
  version_input jsonb NOT NULL,
  nonce         text NOT NULL,
  challenge     text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  used_reason   text
);
CREATE INDEX IF NOT EXISTS desk_passkey_challenges_item
  ON desk_passkey_challenges (desk_item_id, user_id) WHERE used_at IS NULL;
CREATE INDEX IF NOT EXISTS desk_passkey_challenges_expiry ON desk_passkey_challenges (expires_at);
