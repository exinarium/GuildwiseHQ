-- "Sign off commits (DCO)": a project value with a per-repository override. Additive; nothing turns on.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS sign_off boolean NOT NULL DEFAULT false;
-- NULL = inherit the project value
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS sign_off boolean;
-- what the runner's repo scan saw (a DCO workflow and the like); only the hint in project settings reads it
ALTER TABLE workstation_repos ADD COLUMN IF NOT EXISTS sign_off_required jsonb;
