-- Run the full unit suites after each merge: default on, existing projects get it on.
ALTER TABLE projects ADD COLUMN post_merge_units boolean NOT NULL DEFAULT true;

CREATE TABLE post_merge_runs (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  card_id         uuid NOT NULL,
  card_ids        uuid[] NOT NULL,
  commit          text,
  ran_commit      text,
  status          text NOT NULL CHECK (status IN ('waiting','running','done','not_run','cancelled')),
  workstation_id  uuid,
  command_id      uuid,
  reason          text,
  reason_kind     text,
  suites          jsonb NOT NULL DEFAULT '[]',
  run_budget_ms   bigint,
  deadline_at     timestamptz,
  requested_at    timestamptz NOT NULL,
  dispatched_at   timestamptz,
  started_at      timestamptz,
  finished_at     timestamptz,
  event_seq       bigint
);
-- Coalescing guaranteed by the database: at most one waiting and one running run per repository and branch.
CREATE UNIQUE INDEX post_merge_runs_one_waiting ON post_merge_runs (project_id, repo_id, branch) WHERE status = 'waiting';
CREATE UNIQUE INDEX post_merge_runs_one_running ON post_merge_runs (project_id, repo_id, branch) WHERE status = 'running';
CREATE INDEX post_merge_runs_latest ON post_merge_runs (project_id, repo_id, branch, finished_at DESC)
  WHERE status IN ('done','not_run');

-- Post-merge suite results have no shift; the marker and the could-not-run outcome.
ALTER TABLE test_suite_results ALTER COLUMN shift_id DROP NOT NULL;
ALTER TABLE test_suite_results ADD COLUMN post_merge_run_id uuid;
ALTER TABLE test_suite_results ADD COLUMN outcome text CHECK (outcome IN ('passed','failed','could_not_run'));
CREATE INDEX test_suite_results_post_merge ON test_suite_results (post_merge_run_id) WHERE post_merge_run_id IS NOT NULL;
