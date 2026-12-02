-- Clones where git fails on a workstation, as reported in hello / repos.report `brokenRepos` (operational, replaced on
-- each report). Never a holder: these clones are not in workstation_repos. `broken_since` survives re-reports, so a clone
-- that only flickered raises no Desk item.
CREATE TABLE IF NOT EXISTS workstation_broken_repos (
  workstation_id  uuid NOT NULL REFERENCES workstations(id),
  project_repo_id uuid NOT NULL REFERENCES project_repos(id),
  local_path      text NOT NULL,
  error           text NOT NULL,
  broken_since    timestamptz NOT NULL,
  reported_at     timestamptz NOT NULL,
  PRIMARY KEY (workstation_id, project_repo_id, local_path)
);
