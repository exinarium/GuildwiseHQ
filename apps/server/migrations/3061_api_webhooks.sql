-- Outgoing webhooks of the public API (API-5): subscriptions of an API key, their deliveries and every attempt.
CREATE TABLE api_webhooks (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id),
  key_id uuid NOT NULL REFERENCES org_api_keys(id),
  url text NOT NULL,
  description text NOT NULL DEFAULT '',
  types text[] NOT NULL,
  project_ids uuid[] NOT NULL DEFAULT '{}',
  secret_enc text NOT NULL,
  previous_secret_enc text,
  previous_until timestamptz,
  status text NOT NULL CHECK (status IN ('active','disabled')),
  disabled_reason text CHECK (disabled_reason IN ('paused','failing','gone','key_revoked')),
  last_seq bigint NOT NULL,
  last_success_at timestamptz,
  failing_since timestamptz,
  consecutive_failures int NOT NULL DEFAULT 0,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX api_webhooks_key ON api_webhooks (key_id);
CREATE INDEX api_webhooks_active ON api_webhooks (org_id) WHERE status = 'active';

CREATE TABLE api_webhook_deliveries (
  id uuid PRIMARY KEY,
  webhook_id uuid NOT NULL REFERENCES api_webhooks(id) ON DELETE CASCADE,
  seq bigint,
  event_id text NOT NULL,
  type text NOT NULL,
  dedupe_key text,
  body jsonb NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  leased_until timestamptz,
  status text NOT NULL CHECK (status IN ('pending','delivered','failed')),
  last_http_status int,
  last_error text,
  created_at timestamptz NOT NULL,
  delivered_at timestamptz
);
CREATE UNIQUE INDEX api_webhook_deliveries_seq ON api_webhook_deliveries (webhook_id, seq) WHERE seq IS NOT NULL;
CREATE UNIQUE INDEX api_webhook_deliveries_dedupe ON api_webhook_deliveries (webhook_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX api_webhook_deliveries_due ON api_webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX api_webhook_deliveries_list ON api_webhook_deliveries (webhook_id, created_at DESC, id);

CREATE TABLE api_webhook_attempts (
  id bigserial PRIMARY KEY,
  delivery_id uuid NOT NULL REFERENCES api_webhook_deliveries(id) ON DELETE CASCADE,
  webhook_id uuid NOT NULL,
  attempt int NOT NULL,
  at timestamptz NOT NULL,
  http_status int,
  error text,
  duration_ms int NOT NULL,
  next_attempt_at timestamptz,
  redelivery boolean NOT NULL DEFAULT false
);
CREATE INDEX api_webhook_attempts_delivery ON api_webhook_attempts (delivery_id, attempt);
