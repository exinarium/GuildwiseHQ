-- Project plan drafts (2.0 B4): what Ada drafted from one sentence, and the user's edits, until "Start the project".
-- OPERATIONAL table, not a projection: a discarded draft is deleted and leaves nothing behind. No column holds a git,
-- AI or database sign-in; the text is checked for secrets on the way in. One open draft per user per organization.
CREATE TABLE IF NOT EXISTS project_plan_drafts (
  id             uuid PRIMARY KEY,
  org_id         uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version        int NOT NULL DEFAULT 1,
  state          text NOT NULL CHECK (state IN ('drafting','question','ready','failed','started')),
  phase          text NULL CHECK (phase IN ('sent','received')),
  source         jsonb NOT NULL,
  exchanges      jsonb NOT NULL DEFAULT '[]',
  question       text NULL,
  plan           jsonb NULL,
  failure        text NULL,
  workstation_id uuid NULL,
  request_id     uuid NULL,
  command_id     text NULL,
  attempt        int NOT NULL DEFAULT 0,
  sent_at        timestamptz NULL,
  project_id     uuid NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS project_plan_drafts_open
  ON project_plan_drafts (org_id, user_id) WHERE state <> 'started';
CREATE INDEX IF NOT EXISTS project_plan_drafts_ws ON project_plan_drafts (workstation_id) WHERE state = 'drafting';
