-- Local model endpoints: how many shifts run at once on one endpoint of a workstation, and its window entered by hand.
CREATE TABLE IF NOT EXISTS workstation_endpoint_settings (
  workstation_id uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  endpoint       text NOT NULL,
  max_shifts     integer NOT NULL CHECK (max_shifts BETWEEN 1 AND 16),
  context_tokens integer NULL,
  updated_at     timestamptz NOT NULL,
  updated_by     uuid NULL,
  PRIMARY KEY (workstation_id, endpoint)
);
