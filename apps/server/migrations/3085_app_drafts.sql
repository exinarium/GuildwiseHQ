-- App drafts (Describe an app): what Ada drafted from a description (a form and a journey), the answers and the
-- reserved ids, until "Make it live". OPERATIONAL table, not a projection: a discarded draft is deleted. No form or
-- journey exists for the reserved ids until Open in designer or Make it live creates them with these ids.
CREATE TABLE IF NOT EXISTS app_drafts (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id       uuid NOT NULL,
  state            text NOT NULL CHECK (state IN ('drafting','question','ready','failed','live')),
  phase            text NULL CHECK (phase IN ('sent','received')),
  failure          text NULL,
  question         text NULL,
  description      text NOT NULL,
  tweaks           jsonb NOT NULL DEFAULT '[]',
  exchanges        jsonb NOT NULL DEFAULT '[]',
  draft            jsonb NULL,
  answers          jsonb NOT NULL DEFAULT '{}',
  form_id          uuid NOT NULL UNIQUE,
  journey_id       uuid NOT NULL UNIQUE,
  form_opened_at   timestamptz NULL,
  journey_opened_at timestamptz NULL,
  live_at          timestamptz NULL,
  workstation_id   uuid NULL,
  attempt          int NOT NULL DEFAULT 0,
  request_id       uuid NULL,
  command_id       text NULL,
  sent_at          timestamptz NULL,
  version          int NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_drafts_user ON app_drafts (org_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS app_drafts_ws ON app_drafts (workstation_id) WHERE state = 'drafting';
