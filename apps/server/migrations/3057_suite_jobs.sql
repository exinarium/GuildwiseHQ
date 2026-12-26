-- The regression suite job: the runner runs a suite card's whole end-to-end suite in batches (docs/investigations/GWP-383).
CREATE TABLE suite_jobs (
  id uuid PRIMARY KEY,
  card_id uuid NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  org_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  branch text NOT NULL,
  commit text,
  workstation_id uuid,
  command_id uuid,
  attempt int NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'waiting',
  verdict text,
  reason text,
  reason_kind text,
  job_timeout_ms bigint NOT NULL,
  deadline_at timestamptz,
  progress jsonb,
  summary jsonb,
  failures jsonb,
  results_sha256 text,
  queued_at timestamptz NOT NULL,
  started_at timestamptz,
  finished_at timestamptz,
  event_seq bigint
);
CREATE UNIQUE INDEX suite_jobs_card_active ON suite_jobs (card_id) WHERE status IN ('waiting', 'running');
CREATE INDEX suite_jobs_project ON suite_jobs (project_id, queued_at DESC);
CREATE INDEX suite_jobs_card ON suite_jobs (card_id, queued_at DESC);
