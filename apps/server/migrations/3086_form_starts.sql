-- "When someone fills in this form": a public submission can start a journey run or a workflow card.

-- The setting (projection of FormStartTargetSet). No row = only keep the answers, so existing forms are unchanged.
CREATE TABLE IF NOT EXISTS form_start_targets (
  form_id      uuid PRIMARY KEY,
  org_id       uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('journey','workflow')),
  journey_id   uuid NULL,
  project_id   uuid NOT NULL,
  workflow_key text NULL,
  card_type    text NULL,
  set_by       uuid NOT NULL,
  set_at       timestamptz NOT NULL,
  CHECK ((kind = 'journey' AND journey_id IS NOT NULL) OR (kind = 'workflow' AND workflow_key IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS form_start_targets_journey ON form_start_targets (journey_id) WHERE journey_id IS NOT NULL;

-- One row per public submission that should start something. Operational (kept across a projection rebuild): ids,
-- state and a hashed page-session key only. Never an answer, a file name, an address or a nonce in clear.
-- No foreign keys to projection tables: a rebuild truncates those.
CREATE TABLE IF NOT EXISTS form_starts (
  submission_id uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  form_id       uuid NOT NULL,
  form_version  int  NOT NULL,
  origin_key    text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('journey','workflow')),
  journey_id    uuid NULL,
  project_id    uuid NOT NULL,
  workflow_key  text NULL,
  card_type     text NULL,
  set_by        uuid NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending','started','held','discarded')),
  hold_cause    text NULL CHECK (hold_cause IN ('limit','setter_left','target_off','target_invalid','failed')),
  attempts      int  NOT NULL DEFAULT 0,
  seq           int  NULL,
  instance_id   uuid NULL,
  record_id     uuid NULL,
  card_id       uuid NULL,
  released_by   uuid NULL,
  submitted_at  timestamptz NOT NULL,
  started_at    timestamptz NULL,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  UNIQUE (form_id, origin_key),
  UNIQUE (form_id, seq)
);
CREATE INDEX IF NOT EXISTS form_starts_pending ON form_starts (created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS form_starts_held ON form_starts (form_id) WHERE status = 'held';
CREATE INDEX IF NOT EXISTS form_starts_hour ON form_starts (form_id, started_at) WHERE status = 'started';
CREATE INDEX IF NOT EXISTS form_starts_instance ON form_starts (instance_id) WHERE instance_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS form_starts_card ON form_starts (card_id) WHERE card_id IS NOT NULL;

ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_origin_check;
ALTER TABLE cards ADD CONSTRAINT cards_origin_check
  CHECK (origin IN ('manual','intake','schedule','test_failure','full_suite','regression','interest',
                    'subworkflow','trigger','email','journey','post_merge_suite','form'));

ALTER TABLE card_untrusted DROP CONSTRAINT IF EXISTS card_untrusted_source_check;
ALTER TABLE card_untrusted ADD CONSTRAINT card_untrusted_source_check
  CHECK (source IN ('webhook', 'api_key', 'public_form'));
