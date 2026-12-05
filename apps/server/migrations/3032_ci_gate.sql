-- The CI gate: a deploy to an environment whose gate requires `checksPassed: 'ci'` waits in `waiting_ci` until CI passed
-- for every covered repository going into it, each on its exact commit.

ALTER TABLE deploy_runs DROP CONSTRAINT IF EXISTS deploy_runs_status_check;
ALTER TABLE deploy_runs ADD CONSTRAINT deploy_runs_status_check
  CHECK (status IN ('requested','waiting_release','waiting_ci','queued','running','succeeded','failed','refused','cancelled'));

DROP INDEX IF EXISTS deploy_runs_one_open;
CREATE UNIQUE INDEX deploy_runs_one_open ON deploy_runs (project_id, env, target_name)
  WHERE status IN ('requested','waiting_release','waiting_ci','queued','running') AND NOT trial;

-- The snapshot of the CI verdict a held run waits on (`pending` or `failing`, and the repositories).
ALTER TABLE deploy_runs ADD COLUMN IF NOT EXISTS ci jsonb;
ALTER TABLE deploy_runs ADD COLUMN IF NOT EXISTS ci_state text;

-- A cache of git facts, not a projection: the submodule commits a commit pins, read on a workstation with the commit
-- probe. Commits never change, so a row never goes stale. Never rebuilt from events.
-- pins: [{ path, remoteUrlNormalized, repoId (null: not a repository of the project), commit }]
CREATE TABLE IF NOT EXISTS commit_submodule_pins (
  project_id uuid NOT NULL,
  repo_id    uuid NOT NULL,
  commit     text NOT NULL,
  pins       jsonb NOT NULL,
  read_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo_id, commit)
);
