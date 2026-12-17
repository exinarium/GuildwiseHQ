-- Bring in existing code (2.0 B6): what the runner found when it read a repository on the user's computer.
-- OPERATIONAL table. It has no column for a git, AI or database sign-in and none for an address as typed: only the
-- normalized remote (host/path, no user name or password) is kept. The command that carried the address to the runner is
-- blanked once the runner answers. Rows older than 7 days are deleted when a new one is made.
CREATE TABLE IF NOT EXISTS repo_inspections (
  id                     uuid PRIMARY KEY,
  org_id                 uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id                uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workstation_id         uuid NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  source_kind            text NOT NULL CHECK (source_kind IN ('git','local')),
  remote_url_normalized  text NULL,
  local_key              text NULL,
  repo_name              text NOT NULL,
  state                  text NOT NULL CHECK (state IN ('pending','done','failed')),
  failure                text NULL,
  message                text NULL,
  result                 jsonb NULL,
  command_id             text NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS repo_inspections_ws ON repo_inspections (workstation_id, state);
