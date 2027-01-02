-- A grouped hold (one yes for several held steps of one setup) names the server commands its members hold, so a setup
-- waiting for one of those commands (the test copy's environment check) finds the hold it waits on.
-- Operational data, no secret.
ALTER TABLE workstation_holds
  ADD COLUMN IF NOT EXISTS member_command_ids text[] NOT NULL DEFAULT '{}';
