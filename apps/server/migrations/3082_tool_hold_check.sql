-- A tool request held on the computer whose hold ended without an answer (an older runner, or the hold expired there):
-- when the server started checking the computer for the tool, so the open tool item is closed from what it finds.
-- Operational data, no secret.
ALTER TABLE workstation_holds
  ADD COLUMN IF NOT EXISTS tool_check_at timestamptz;
