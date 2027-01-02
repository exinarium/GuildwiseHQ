-- A6: the safety settings a runner last reported (display only, never read by any decision), and the changes asked
-- from the web. A change is only a proposal: the computer applies it after its approval passkey is touched there.
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS safety_state jsonb;

CREATE TABLE IF NOT EXISTS workstation_safety_requests (
  id uuid PRIMARY KEY,
  workstation_id uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  requested_by uuid NOT NULL,
  change jsonb NOT NULL,
  command_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'sent'
    CHECK (status IN ('sent', 'applied', 'refused', 'expired', 'stale', 'failed')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
CREATE INDEX IF NOT EXISTS workstation_safety_requests_ws ON workstation_safety_requests (workstation_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS workstation_safety_requests_cmd ON workstation_safety_requests (command_id);
