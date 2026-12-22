-- Run every agent of this workstation on one Claude Code backend and model. NULL: off, each agent runs on its own
-- model. Projection of WorkstationModelOverrideSet. Never written to agents.
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS model_override jsonb;
