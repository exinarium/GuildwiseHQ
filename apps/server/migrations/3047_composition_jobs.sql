-- Composition jobs (branded blog covers): OPERATIONAL, like image_jobs. No foreign key, not a projection, untouched
-- by a projection rebuild. One row per post: its current composition attempt and its backoff. Results end in
-- blog_cover_assets and in the post through BlogPostCoverComposed (recordComposedCover).
CREATE TABLE IF NOT EXISTS composition_jobs (
  post_id        uuid PRIMARY KEY,
  -- new on every claim: the id in the worker's URLs and signed links
  job_id         uuid NOT NULL UNIQUE,
  -- what this row composes (the backoff key, with post_id): the title and generated background at claim time
  title          text NOT NULL,
  background_key text NOT NULL,
  -- the post's blog event stream version at claim time (recordComposedCover's expected version)
  stream_version integer NOT NULL,
  status         text NOT NULL CHECK (status IN ('running', 'done', 'stale', 'retry', 'failed')),
  -- claims of this title and background (the attempt of signed links and guards)
  attempt        integer NOT NULL DEFAULT 0,
  -- failures in the current streak (0..2); the 3rd sets not_before = now + 1 h and starts again at 0
  tries          integer NOT NULL DEFAULT 0,
  not_before     timestamptz,
  lease_until    timestamptz,
  claimed_at     timestamptz,
  -- expiry of this claim's links: identifies the claim
  claim_exp      bigint,
  -- null: the in-process compose step (render role with a database)
  worker_id      uuid,
  error          text,
  updated_at     timestamptz NOT NULL,
  finished_at    timestamptz
);
CREATE INDEX IF NOT EXISTS composition_jobs_running ON composition_jobs (lease_until) WHERE status = 'running';

-- Composed PNGs uploaded by the claim that holds the job, until complete records them.
CREATE TABLE IF NOT EXISTS composition_job_files (
  job_id     uuid NOT NULL,
  name       text NOT NULL CHECK (name ~ '^composed-(1200x630|1080x1080|1280x720)\.png$'),
  attempt    integer NOT NULL,
  claim_exp  bigint NOT NULL,
  sha256     text NOT NULL,
  bytes      integer NOT NULL,
  data       bytea NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, name)
);
