-- "Send a message" journey steps: one e-mail to the person who filled in the form that started the run.

-- The outside person's contact of a run started by a form: the address and the answers its Send a message steps use,
-- encrypted (purpose 'journey-contact', the instance id as associated data). Operational (kept across a projection
-- rebuild). No foreign key to projection tables: a rebuild truncates those. Deleted when the run ends.
CREATE TABLE IF NOT EXISTS journey_run_contacts (
  instance_id   uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  form_id       uuid NOT NULL,
  submission_id uuid NOT NULL,
  data_enc      text NOT NULL,
  created_at    timestamptz NOT NULL
);

-- The same contact between the submission and the start (the submission id as associated data). Cleared when it moves
-- to the run, when the start is discarded and after 30 days held.
ALTER TABLE form_starts ADD COLUMN IF NOT EXISTS contact_enc text NULL;

-- One row per message (projection of the JourneyMessage* events). Ids, codes and the masked address only.
CREATE TABLE IF NOT EXISTS journey_messages (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  journey_id      uuid NOT NULL,
  instance_id     uuid NOT NULL,
  visit           int  NOT NULL,
  step_id         text NOT NULL,
  idem_key        text NOT NULL UNIQUE,
  mode            text NOT NULL CHECK (mode IN ('review','automatic')),
  status          text NOT NULL CHECK (status IN ('review','queued','held','sending','accepted','refused','unknown','stopped','failed')),
  hold_reason     text NULL CHECK (hold_reason IN ('journey_hour','org_day','server_hour')),
  fail_reason     text NULL,
  masked_to       text NULL,
  desk_item_id    uuid NULL,
  approved_by     uuid NULL,
  approved_at     timestamptz NULL,
  stopped_by      uuid NULL,
  stop_reason     text NULL,
  tries           int  NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NULL,
  claimed_at      timestamptz NULL,
  smtp_code       int  NULL,
  smtp_status     text NULL,
  finished_at     timestamptz NULL,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS journey_messages_due ON journey_messages (next_attempt_at) WHERE status IN ('queued','held');
CREATE INDEX IF NOT EXISTS journey_messages_sending ON journey_messages (claimed_at) WHERE status = 'sending';
CREATE INDEX IF NOT EXISTS journey_messages_org ON journey_messages (org_id, claimed_at) WHERE claimed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS journey_messages_journey ON journey_messages (journey_id, claimed_at) WHERE claimed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS journey_messages_instance ON journey_messages (instance_id, visit);

-- "One Desk item per limit and window": the first hit claims the key. Operational.
CREATE TABLE IF NOT EXISTS journey_message_limit_hits (
  subject_key text PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL
);

-- The organization's own reply address (projection of OrgReplyAddress* events).
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS reply_address text NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS reply_address_verified_at timestamptz NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS reply_address_pending text NULL;
