-- Owner-only addresses for a running copy (2.0 B7): one address per subject (the starter, or one card), the single-use
-- codes that hand a signed-in owner over to the copy host, and the copy cookie's sessions. Operational data: the state a
-- screen shows is derived from the environment. Only hashes of Guildwise's own access tokens are kept; no git, AI or
-- database sign-in.
CREATE TABLE copy_addresses (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('starter', 'card')),
  card_id uuid REFERENCES cards(id) ON DELETE CASCADE,
  label text NOT NULL UNIQUE,
  env_id uuid, -- the current copy; no foreign key: a rebuild of the projections may restore this table before the environments
  workstation_id uuid,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK ((kind = 'card') = (card_id IS NOT NULL))
);
CREATE UNIQUE INDEX copy_addresses_subject
  ON copy_addresses (project_id, kind, COALESCE(card_id, '00000000-0000-0000-0000-000000000000'));
CREATE INDEX copy_addresses_env ON copy_addresses (env_id);

CREATE TABLE copy_access_grants (
  code_hash text PRIMARY KEY,
  address_id uuid NOT NULL REFERENCES copy_addresses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  session_id text NOT NULL,
  path text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX copy_access_grants_expires ON copy_access_grants (expires_at);

CREATE TABLE copy_sessions (
  token_hash text PRIMARY KEY,
  address_id uuid NOT NULL REFERENCES copy_addresses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  app_session_id text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX copy_sessions_expires ON copy_sessions (expires_at);
CREATE INDEX copy_sessions_app ON copy_sessions (app_session_id);
