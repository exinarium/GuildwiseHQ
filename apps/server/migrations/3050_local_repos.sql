-- Code kept on a computer (no git host): the repository is a bare git repository the runner made on that computer.
-- The server stores only the fact that it is local and which computer holds it; never a credential or a host URL.
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS local_workstation_id uuid REFERENCES workstations(id);
ALTER TABLE repo_requests DROP CONSTRAINT IF EXISTS repo_requests_provider_check;
ALTER TABLE repo_requests ADD CONSTRAINT repo_requests_provider_check
  CHECK (provider IN ('github','gitlab','bitbucket-cloud','azure-devops','local'));

-- Moving that code to a git host later: push the whole history, then switch the project over.
CREATE TABLE IF NOT EXISTS repo_moves (
  id uuid PRIMARY KEY,
  project_repo_id uuid NOT NULL REFERENCES project_repos(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  workstation_id uuid NOT NULL REFERENCES workstations(id),
  provider text NOT NULL CHECK (provider IN ('github')),
  target_name text,
  visibility text NOT NULL DEFAULT 'private',
  status text NOT NULL CHECK (status IN ('waiting_for_host','waiting_for_team','moving','moved','failed')),
  error text,
  remote_url text,
  alert_desk_item_id uuid,
  requested_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS repo_moves_open ON repo_moves (project_repo_id)
  WHERE status IN ('waiting_for_host','waiting_for_team','moving');
