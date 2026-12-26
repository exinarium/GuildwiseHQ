-- Organization API keys for the public API (/api/v1). A key acts through its own operator user (users.kind = 'operator').
-- Only the sha256 of the secret and a non-secret prefix are stored.

-- users.kind already exists ('user' | 'super_admin'); add 'operator'. Existing rows and the default stay.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_kind_check;
ALTER TABLE users ADD CONSTRAINT users_kind_check CHECK (kind IN ('user','super_admin','operator'));

CREATE TABLE org_api_keys (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organizations(id),
  name             text NOT NULL,
  prefix           text NOT NULL,
  key_hash         text NOT NULL UNIQUE,
  scopes           text[] NOT NULL CHECK (cardinality(scopes) > 0),
  project_ids      uuid[] NOT NULL CHECK (cardinality(project_ids) > 0),
  card_access      text NOT NULL CHECK (card_access IN ('own','all')),
  ip_allow_list    text[] NOT NULL DEFAULT '{}',
  operator_user_id uuid NOT NULL REFERENCES users(id),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  revoked_by       uuid REFERENCES users(id),
  last_used_at     timestamptz,
  last_ip          text
);
CREATE UNIQUE INDEX org_api_keys_name ON org_api_keys (org_id, lower(name)) WHERE revoked_at IS NULL;
CREATE INDEX org_api_keys_org ON org_api_keys (org_id, created_at DESC);

-- The audit trail, and what the rate limits count. One row per call, refusals included.
CREATE TABLE org_api_log (
  id           bigserial PRIMARY KEY,
  key_id       uuid NOT NULL REFERENCES org_api_keys(id),
  org_id       uuid NOT NULL,
  at           timestamptz NOT NULL,
  method       text NOT NULL,
  route        text NOT NULL,
  operation    text NOT NULL,
  rate_class   text NOT NULL,
  status       integer NOT NULL,
  code         text,
  subject_kind text,
  subject_id   text,
  ip           text,
  idem_digest  text
);
CREATE INDEX org_api_log_key_at ON org_api_log (key_id, at);
CREATE INDEX org_api_log_org_at ON org_api_log (org_id, at);

CREATE TABLE api_idempotency (
  key_id          uuid NOT NULL REFERENCES org_api_keys(id),
  idem_key        text NOT NULL,
  request_hash    text NOT NULL,
  state           text NOT NULL CHECK (state IN ('in_flight','done')),
  response_status integer,
  response_body   jsonb,
  created_at      timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (key_id, idem_key)
);
CREATE INDEX api_idempotency_expires ON api_idempotency (expires_at);
