-- The operator loop's log (GWP-420): one open row per condition key, so a condition is acted on once and a flapping
-- signal cannot flood the board. The daily report reads it for "What I did".
CREATE TABLE IF NOT EXISTS ceo_operator_log (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL,
  project_id    uuid,
  key           text NOT NULL,
  kind          text NOT NULL,
  status        text NOT NULL CHECK (status IN ('open', 'closed')),
  verdict       text NOT NULL,
  outcome       text NOT NULL,
  saw           text NOT NULL,
  did           text NOT NULL,
  why           text,
  subject_kind  text,
  subject_id    text,
  link_label    text,
  ceo_action_id uuid,
  level         text NOT NULL,
  first_seen_at timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL,
  closed_at     timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS ceo_operator_log_open ON ceo_operator_log (org_id, key) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS ceo_operator_log_period ON ceo_operator_log (org_id, first_seen_at DESC);
