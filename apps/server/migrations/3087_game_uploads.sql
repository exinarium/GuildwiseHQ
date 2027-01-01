-- Game uploads: the files of a game made as a web page, checked before a project is made from them
-- (docs/investigations/APP-4 section 3, APP-16). OPERATIONAL, not a projection: no events. Private to the uploader.
-- Removed 14 days after the last file was added unless a project uses it.
CREATE TABLE IF NOT EXISTS game_uploads (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id  uuid NULL,              -- set by the later "start a project from an upload" step; never set here
  summary     jsonb NOT NULL,
  bytes       bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS game_uploads_owner ON game_uploads (org_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS game_uploads_unused ON game_uploads (updated_at) WHERE project_id IS NULL;

CREATE TABLE IF NOT EXISTS game_upload_parts (
  upload_id  uuid NOT NULL REFERENCES game_uploads(id) ON DELETE CASCADE,
  n          int  NOT NULL,
  path       text NOT NULL,           -- the checked name or relative path, a string only (never a file system path)
  size       int  NOT NULL,
  sha256     text NOT NULL,
  scan       jsonb NOT NULL,
  data       bytea NULL,              -- NULL when nothing of the part was kept (a left-out loose file)
  created_at timestamptz NOT NULL,
  PRIMARY KEY (upload_id, n)
);
