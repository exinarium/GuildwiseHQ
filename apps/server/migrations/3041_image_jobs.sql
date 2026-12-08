-- Image jobs (generated cover backgrounds): OPERATIONAL, like video_renders. No foreign key, not a projection,
-- untouched by a projection rebuild. Results end in blog_cover_assets and in the post through BlogPostCoverChosen.
CREATE TABLE IF NOT EXISTS image_jobs (
  id            uuid PRIMARY KEY,
  subject_kind  text NOT NULL CHECK (subject_kind IN ('blog_post')),
  subject_id    uuid NOT NULL,
  status        text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'expired')),
  -- the brief the worker gets (prompt, style, stylePrompt, negativePrompt) and where it came from (source)
  brief         jsonb NOT NULL,
  candidates    smallint NOT NULL CHECK (candidates BETWEEN 3 AND 4),
  attempts      integer NOT NULL DEFAULT 0,
  not_before    timestamptz,
  lease_until   timestamptz,
  claimed_at    timestamptz,
  -- expiry of this claim's upload links: identifies the claim
  claim_exp     bigint,
  worker_id     uuid,
  error         text,
  -- {assetKeys: string[], picked: boolean}
  result        jsonb,
  created_at    timestamptz NOT NULL,
  finished_at   timestamptz
);
-- at most one open job per post
CREATE UNIQUE INDEX IF NOT EXISTS image_jobs_one_open ON image_jobs (subject_kind, subject_id)
  WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS image_jobs_queue ON image_jobs (created_at) WHERE status IN ('queued', 'running');

-- Candidate PNGs uploaded by the claim that holds the job, until complete turns them into cover assets.
CREATE TABLE IF NOT EXISTS image_job_files (
  job_id     uuid NOT NULL,
  name       text NOT NULL CHECK (name ~ '^c[1-4]-(1200x630|1080x1080|1280x720)\.png$'),
  attempt    integer NOT NULL,
  claim_exp  bigint NOT NULL,
  sha256     text NOT NULL,
  bytes      integer NOT NULL,
  data       bytea NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, name)
);
