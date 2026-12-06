-- When the workstation started the run (took it out of its CI queue), and the run's own time budget (jobs + start-up).
-- Both nullable: older rows and runs on older runners keep their deadline as it was.
ALTER TABLE ci_runs ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE ci_runs ADD COLUMN IF NOT EXISTS run_budget_ms integer;
