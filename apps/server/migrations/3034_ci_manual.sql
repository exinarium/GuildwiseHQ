-- Run CI now and the fix card of a failing CI streak. Projections only (rebuilt by replay), so no foreign keys.
CREATE TABLE ci_streaks (
  streak_id    uuid PRIMARY KEY,
  project_id   uuid NOT NULL,
  env          text NOT NULL,
  desk_item_id uuid,
  opened_at    timestamptz NOT NULL,
  closed_at    timestamptz,
  close_reason text CHECK (close_reason IN ('passed','hold_gone'))
);
CREATE UNIQUE INDEX ci_streaks_open ON ci_streaks (project_id, env) WHERE closed_at IS NULL;
CREATE INDEX ci_streaks_project_env ON ci_streaks (project_id, env, opened_at DESC);

CREATE TABLE ci_fix_cards (
  streak_id  uuid NOT NULL,
  project_id uuid NOT NULL,
  env        text NOT NULL,
  card_id    uuid NOT NULL,
  repo_id    uuid,
  created_by uuid,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (streak_id, card_id)
);
CREATE INDEX ci_fix_cards_project_env ON ci_fix_cards (project_id, env);

CREATE TABLE ci_manual_checks (
  check_id     uuid PRIMARY KEY,
  project_id   uuid NOT NULL,
  env          text NOT NULL,
  commit       text NOT NULL,
  targets      jsonb NOT NULL,
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL,
  settled_at   timestamptz,
  verdict      text CHECK (verdict IN ('passed','failed','error'))
);
CREATE UNIQUE INDEX ci_manual_checks_open ON ci_manual_checks (project_id, env) WHERE settled_at IS NULL;
CREATE INDEX ci_manual_checks_project_env ON ci_manual_checks (project_id, env, requested_at DESC);
