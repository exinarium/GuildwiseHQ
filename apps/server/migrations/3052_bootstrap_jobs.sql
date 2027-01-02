-- "Start the project" as one tracked job (2.0 B5): the job and its eight steps. A projection of the bootstrap-<jobId> streams.
CREATE TABLE bootstrap_jobs (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL UNIQUE,
  started_by uuid NOT NULL REFERENCES users(id),
  workstation_id uuid NOT NULL,
  draft_id uuid UNIQUE,
  spec jsonb NOT NULL,
  state text NOT NULL DEFAULT 'running',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE INDEX bootstrap_jobs_open ON bootstrap_jobs (org_id) WHERE state <> 'done';

CREATE TABLE bootstrap_steps (
  job_id uuid NOT NULL REFERENCES bootstrap_jobs(id) ON DELETE CASCADE,
  step text NOT NULL,
  position int NOT NULL,
  state text NOT NULL DEFAULT 'waiting',
  attempt int NOT NULL DEFAULT 1,
  command_id uuid,
  env_id uuid,
  error_code text,
  error_facts jsonb,
  error_at timestamptz,
  facts jsonb NOT NULL DEFAULT '{}',
  waiting_on_desk int,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, step)
);
