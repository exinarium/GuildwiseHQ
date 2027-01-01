-- Which project was started from which game of a web-game upload (docs/investigations/APP-17). OPERATIONAL, no
-- events. game_index is NULL for "one app" (every file). No foreign key to projects, like game_uploads.project_id: the
-- row outlives a projection rebuild.
CREATE TABLE IF NOT EXISTS game_upload_projects (
  upload_id   uuid NOT NULL REFERENCES game_uploads(id) ON DELETE CASCADE,
  game_index  int  NULL,
  project_id  uuid NOT NULL,
  job_id      uuid NOT NULL,
  commit_sha  text NULL,
  created_at  timestamptz NOT NULL,
  UNIQUE (upload_id, game_index)
);
CREATE UNIQUE INDEX IF NOT EXISTS game_upload_projects_one_app ON game_upload_projects (upload_id) WHERE game_index IS NULL;
CREATE INDEX IF NOT EXISTS game_upload_projects_job ON game_upload_projects (job_id);
