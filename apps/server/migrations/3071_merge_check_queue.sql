-- The merge-check queue: a card is tested on the newest working branch by the workstation's merge-check service before
-- it lands. Projections of MergeCheck* events (no foreign keys: a rebuild truncates cards).

ALTER TABLE projects ADD COLUMN IF NOT EXISTS merge_check_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_finalize_state_check;
ALTER TABLE cards ADD CONSTRAINT cards_finalize_state_check
  CHECK (finalize_state IN ('awaiting_approval', 'checking', 'running', 'failed'));

-- One row per card that entered the queue.
CREATE TABLE IF NOT EXISTS merge_check_entries (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  card_id         uuid NOT NULL,
  card_ref        text NOT NULL,
  workstation_id  uuid NOT NULL,
  card_sha        text NOT NULL,
  action          text NOT NULL,
  request         jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL
    CHECK (status IN ('queued', 'testing', 'green', 'landing', 'landed', 'red', 'withdrawn')),
  position        bigint NOT NULL,
  batch_cap       int,
  batch_id        uuid,
  landing_id      uuid,
  attempts        int NOT NULL DEFAULT 0,
  note            text,
  result          jsonb,
  merge_commit    text,
  queued_at       timestamptz NOT NULL,
  started_at      timestamptz,
  finished_at     timestamptz,
  event_seq       bigint
);
CREATE UNIQUE INDEX IF NOT EXISTS merge_check_entries_one_open ON merge_check_entries (card_id)
  WHERE status IN ('queued', 'testing', 'green', 'landing');
CREATE INDEX IF NOT EXISTS merge_check_entries_lane ON merge_check_entries (project_id, repo_id, branch, position)
  WHERE status IN ('queued', 'testing', 'green', 'landing');

-- One row per service job: a batch of cards on a base, or the working branch alone.
CREATE TABLE IF NOT EXISTS merge_check_batches (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('cards', 'base', 'confirm')),
  entry_ids       uuid[] NOT NULL,
  card_ids        uuid[] NOT NULL,
  workstation_id  uuid NOT NULL,
  command_id      uuid,
  status          text NOT NULL
    CHECK (status IN ('running', 'done', 'conflict', 'timed_out', 'not_run', 'cancelled')),
  base_sha        text,
  base_tree       text,
  tested          jsonb,
  suites          jsonb NOT NULL DEFAULT '[]',
  verdict         text,
  reason          text,
  reason_kind     text,
  attempts        int,
  duration_ms     bigint,
  deadline_at     timestamptz,
  requested_at    timestamptz NOT NULL,
  started_at      timestamptz,
  finished_at     timestamptz,
  event_seq       bigint
);
CREATE UNIQUE INDEX IF NOT EXISTS merge_check_batches_one_running ON merge_check_batches (project_id, repo_id, branch)
  WHERE status = 'running';

-- What fails on a working-branch tree without any queued card.
CREATE TABLE IF NOT EXISTS merge_check_base_results (
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  base_tree       text NOT NULL,
  suite_key       text NOT NULL,
  failing         jsonb NOT NULL DEFAULT '[]',
  source_batch_id uuid NOT NULL,
  reported        boolean NOT NULL DEFAULT false,
  event_seq       bigint,
  PRIMARY KEY (project_id, repo_id, branch, base_tree, suite_key)
);

-- A lane that waits for DevOps or the owner (jobs that did not run, a limit that is too small).
CREATE TABLE IF NOT EXISTS merge_check_lanes (
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  paused          boolean NOT NULL DEFAULT false,
  reason          text,
  -- The first green run on the working branch alone: only then does the lane hold cards.
  armed           boolean NOT NULL DEFAULT false,
  event_seq       bigint,
  PRIMARY KEY (project_id, repo_id, branch)
);
