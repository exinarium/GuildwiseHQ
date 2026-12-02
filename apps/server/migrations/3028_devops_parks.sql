-- A20: DevOps work of one (workstation, organisation, DevOps engineer) waits while the DevOps grant or the box setup is
-- missing on the workstation. The requests stay queued (same place, same content); the dispatcher skips them except for
-- one backed-off probe, and the park ends when the runner reports the grant or box back (or a probe is accepted).
CREATE TABLE IF NOT EXISTS devops_parks (
  id uuid PRIMARY KEY,
  workstation_id uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  org_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  cause text NOT NULL,
  missing text NOT NULL,
  command text,
  desk_item_id uuid,
  attempts int NOT NULL DEFAULT 0,
  next_probe_at timestamptz NOT NULL,
  parked_at timestamptz NOT NULL,
  resumed_at timestamptz,
  resumed_how text
);
CREATE UNIQUE INDEX IF NOT EXISTS devops_parks_active
  ON devops_parks (workstation_id, org_id, agent_id) WHERE resumed_at IS NULL;
