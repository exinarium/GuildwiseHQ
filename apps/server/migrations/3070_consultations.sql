-- Consultations: a read-only question to a colleague without a card. Written only by the projection of the
-- Consultation* events; no row is ever deleted, so the record is permanent. An ended consultation always has an outcome.
CREATE TABLE consultations (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organizations(id),
  project_id      uuid REFERENCES projects(id),
  card_id         uuid REFERENCES cards(id),
  branch          text,
  asker_kind      text NOT NULL CHECK (asker_kind IN ('ceo','agent')),
  asker_agent_id  uuid NOT NULL REFERENCES agents(id),
  asker_shift_id  uuid,
  parent_id       uuid REFERENCES consultations(id),
  depth           int  NOT NULL DEFAULT 0,
  status          text NOT NULL CHECK (status IN ('open','running','awaiting_asker','ended')),
  outcome         text CHECK (outcome IN ('answer','decision','no_answer')),
  end_reason      text,
  end_detail      text,
  max_rounds      int  NOT NULL,
  rounds_used     int  NOT NULL DEFAULT 0,
  misses          int  NOT NULL DEFAULT 0,
  current_shift_id uuid,
  deadline_at     timestamptz NOT NULL,
  opened_at       timestamptz NOT NULL,
  ended_at        timestamptz,
  updated_at      timestamptz NOT NULL,
  CHECK ((status = 'ended') = (outcome IS NOT NULL))
);
CREATE INDEX consultations_org_status ON consultations (org_id, status);
CREATE INDEX consultations_project_opened ON consultations (project_id, opened_at);
CREATE INDEX consultations_card_open ON consultations (card_id) WHERE status <> 'ended';
CREATE INDEX consultations_parent ON consultations (parent_id);

CREATE TABLE consultation_answerers (
  consultation_id uuid NOT NULL REFERENCES consultations(id),
  agent_id        uuid NOT NULL REFERENCES agents(id),
  position        int  NOT NULL,
  PRIMARY KEY (consultation_id, agent_id)
);

CREATE TABLE consultation_turns (
  id               uuid PRIMARY KEY,
  consultation_id  uuid NOT NULL REFERENCES consultations(id),
  round            int  NOT NULL,
  author_agent_id  uuid NOT NULL,
  role             text NOT NULL CHECK (role IN ('asker','answerer')),
  kind             text NOT NULL,
  parts            jsonb NOT NULL,
  shift_id         uuid,
  created_at       timestamptz NOT NULL,
  event_seq        bigint NOT NULL
);
CREATE INDEX consultation_turns_consultation ON consultation_turns (consultation_id, event_seq);

CREATE TABLE consultation_refusals (
  id              bigserial PRIMARY KEY,
  consultation_id uuid NOT NULL REFERENCES consultations(id),
  shift_id        uuid,
  rule            text NOT NULL CHECK (rule IN ('rpc','tool','guard','nesting','limit')),
  detail          text NOT NULL,
  created_at      timestamptz NOT NULL
);
CREATE INDEX consultation_refusals_consultation ON consultation_refusals (consultation_id);

ALTER TABLE shifts ADD COLUMN consultation_id uuid;
ALTER TABLE shifts DROP CONSTRAINT IF EXISTS shifts_kind_check;
ALTER TABLE shifts ADD CONSTRAINT shifts_kind_check
  CHECK (kind IN ('card','chat','question','devops','ba_task','ceo','release_prep','consult'));

-- Per-organization limits (rounds, minutes, depth, reserved slots, open per org); null = the defaults.
ALTER TABLE organizations ADD COLUMN consultation_limits jsonb;
