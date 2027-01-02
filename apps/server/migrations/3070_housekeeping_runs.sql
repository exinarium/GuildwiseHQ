-- Routine repository housekeeping (branch sync and removal of finished cards' worktrees, run by the runner without a
-- DevOps agent shift). One row per run and organization: the audit record of what was synced, removed and left alone.
-- Projection of HousekeepingRan. `housekeeping_last_at` is the schedule's clock (like hygiene_last_at).
CREATE TABLE housekeeping_runs (
  id             uuid        NOT NULL,
  org_id         uuid        NOT NULL,
  workstation_id uuid        NOT NULL,
  trigger        text        NOT NULL,
  card_id        uuid,
  started_at     timestamptz NOT NULL,
  finished_at    timestamptz NOT NULL,
  error          text,
  data           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX housekeeping_runs_workstation ON housekeeping_runs (workstation_id, finished_at DESC);
CREATE INDEX housekeeping_runs_org ON housekeeping_runs (org_id, finished_at DESC);

ALTER TABLE workstations ADD COLUMN housekeeping_last_at timestamptz;
