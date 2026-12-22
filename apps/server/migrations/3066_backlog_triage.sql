-- Backlog triage after a release (GWP-422): a drop has a reason, an item keeps its latest triage verdict, every verdict is kept.
ALTER TABLE backlog_items
  ADD COLUMN IF NOT EXISTS drop_reason     text,
  ADD COLUMN IF NOT EXISTS dropped_by      text CHECK (dropped_by IN ('owner','ceo','card')),
  ADD COLUMN IF NOT EXISTS triage_verdict  text,
  ADD COLUMN IF NOT EXISTS triage_state    text,
  ADD COLUMN IF NOT EXISTS triage_reason   text,
  ADD COLUMN IF NOT EXISTS triage_why      text,
  ADD COLUMN IF NOT EXISTS triage_run_key  text,
  ADD COLUMN IF NOT EXISTS triage_label    text,
  ADD COLUMN IF NOT EXISTS triaged_at      timestamptz;

-- Projection of BacklogItemTriaged: the verdict history (no foreign keys; rebuilt from events).
CREATE TABLE IF NOT EXISTS backlog_triage_verdicts (
  item_id       uuid NOT NULL,
  run_key       text NOT NULL,
  org_id        uuid NOT NULL,
  project_id    uuid NOT NULL,
  verdict       text NOT NULL,
  rule          text NOT NULL,
  reason        text NOT NULL,
  state         text NOT NULL,
  why           text,
  repeat_of_id  text,
  card_ref      text,
  desk_item_id  uuid,
  level         text NOT NULL,
  release_label text,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  PRIMARY KEY (item_id, run_key)
);
CREATE INDEX IF NOT EXISTS backlog_triage_period ON backlog_triage_verdicts (org_id, updated_at DESC);

-- Operational (not projected): one row per triage run, the resume point of a partial run.
CREATE TABLE IF NOT EXISTS backlog_triage_runs (
  run_key       text PRIMARY KEY,
  org_id        uuid NOT NULL,
  project_id    uuid NOT NULL,
  trigger       text NOT NULL CHECK (trigger IN ('release','sweep','asked')),
  release_label text,
  release_at    timestamptz,
  level         text NOT NULL,
  started_at    timestamptz NOT NULL,
  completed_at  timestamptz,
  desk_item_id  uuid,
  counts        jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS backlog_triage_runs_project ON backlog_triage_runs (project_id, started_at DESC);
