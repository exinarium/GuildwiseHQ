-- The file line of a project made from a web game: one row per version (docs: APP-4 section 5, APP-19). OPERATIONAL,
-- no events. No foreign key to projects or users, like game_upload_projects: the row outlives a projection rebuild.
CREATE TABLE IF NOT EXISTS game_file_versions (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL,
  n           int  NOT NULL,                                      -- 1 = the first upload
  kind        text NOT NULL CHECK (kind IN ('first','replace','add')),
  upload_id   uuid NULL REFERENCES game_uploads(id) ON DELETE SET NULL,
  user_id     uuid NULL,
  job_id      uuid NULL,          -- version 1: the bootstrap job that made the first commit
  file_count  int  NOT NULL,
  changes     jsonb NULL,         -- { parts, put, remove } for a later version; NULL for 'first'
  manifest    jsonb NOT NULL,     -- the line after this version: [{ path (under game/), sha256, size }]
  parent_sha  text NULL,
  commit_sha  text NULL,
  card_id     uuid NULL,
  state       text NOT NULL CHECK (state IN ('adding','added','not_added')),
  reason      text NULL,
  created_at  timestamptz NOT NULL,
  settled_at  timestamptz NULL,
  UNIQUE (project_id, n)
);
CREATE UNIQUE INDEX IF NOT EXISTS game_file_versions_one_adding ON game_file_versions (project_id) WHERE state = 'adding';
CREATE INDEX IF NOT EXISTS game_file_versions_card ON game_file_versions (card_id) WHERE card_id IS NOT NULL;

-- Version 1 for projects already started from an upload (their first commit is known).
INSERT INTO game_file_versions (id, org_id, project_id, n, kind, upload_id, user_id, job_id, file_count, manifest,
                                commit_sha, state, created_at, settled_at)
SELECT gen_random_uuid(), j.org_id, gp.project_id, 1, 'first', gp.upload_id, j.started_by, gp.job_id,
       jsonb_array_length(j.spec->'upload'->'files'),
       COALESCE((SELECT jsonb_agg(jsonb_build_object('path', 'game/' || (f->>'path'), 'sha256', f->>'sha256',
                                                     'size', (f->>'size')::bigint))
                   FROM jsonb_array_elements(j.spec->'upload'->'files') f), '[]'::jsonb),
       gp.commit_sha, 'added', gp.created_at, gp.created_at
  FROM game_upload_projects gp JOIN bootstrap_jobs j ON j.id = gp.job_id
 WHERE gp.commit_sha IS NOT NULL AND j.spec ? 'upload'
ON CONFLICT (project_id, n) DO NOTHING;
