-- CI runs: one repository's approved CI checks on one exact commit, run in a workstation's sandbox. A projection table,
-- rebuilt from the `CiRun*` events: no foreign keys (a rebuild TRUNCATEs it). Keyed for reuse by
-- (project, CI file, commit, definition sha256).
CREATE TABLE IF NOT EXISTS ci_runs (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL,
  project_id        uuid NOT NULL,
  repo_id           uuid,
  repo_name         text NOT NULL,
  -- the repository's CI file, relative to delivery/: 'ci/acme__web.yml'
  path              text NOT NULL,
  -- a full sha
  commit            text NOT NULL,
  definition_sha256 text NOT NULL,
  vault_commit      text,
  trigger           text NOT NULL CHECK (trigger IN ('manual','auto')),
  status            text NOT NULL CHECK (status IN ('running','passed','failed','error')),
  error             text,
  jobs              jsonb NOT NULL DEFAULT '[]',
  workstation_id    uuid,
  command_id        uuid,
  requested_by      uuid,
  requested_at      timestamptz NOT NULL,
  deadline_at       timestamptz NOT NULL,
  finished_at       timestamptz,
  duration_ms       integer
);
CREATE INDEX IF NOT EXISTS ci_runs_by_key ON ci_runs (project_id, path, commit, definition_sha256, requested_at DESC);
CREATE INDEX IF NOT EXISTS ci_runs_latest ON ci_runs (project_id, path, requested_at DESC);
