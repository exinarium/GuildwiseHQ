-- One row per requested PR review, whatever started it (a pull request opened or updated, a merge, a schedule, a person,
-- a journey or workflow step). The unique key is the dedupe rule: repository + pull request or range + head, so a
-- webhook delivery and a poll of the same head start one review.
CREATE TABLE IF NOT EXISTS pr_review_requests (
  id                  uuid PRIMARY KEY,
  project_id          uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  project_repo_id     uuid NOT NULL REFERENCES project_repos(id) ON DELETE CASCADE,
  pr_review_id        uuid REFERENCES pr_reviews(id) ON DELETE CASCADE,
  dedupe_key          text NOT NULL UNIQUE,
  source              text NOT NULL,
  pickup              text NOT NULL,
  cap_class           text NOT NULL,
  follow_up           boolean NOT NULL DEFAULT false,
  target              jsonb NOT NULL,
  state               text NOT NULL DEFAULT 'queued',
  reason              text,
  round_id            uuid,
  journey_instance_id uuid,
  journey_visit       integer,
  card_id             uuid,
  requested_at        timestamptz NOT NULL,
  started_at          timestamptz,
  ended_at            timestamptz
);
CREATE INDEX IF NOT EXISTS pr_review_requests_queued ON pr_review_requests (project_id, requested_at) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS pr_review_requests_round ON pr_review_requests (round_id);
-- When the pull request or merge trigger was first turned on for a repository (pull requests opened before are not
-- reviewed), the last webhook hint, and why the last pull request list was asked for (a webhook hint, or the poll).
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS pr_review_since timestamptz;
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS pr_review_webhook_at timestamptz;
ALTER TABLE pr_review_polls ADD COLUMN IF NOT EXISTS reason text;
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   ALTER TABLE pr_review_polls DROP COLUMN IF EXISTS reason;
--   ALTER TABLE project_repos DROP COLUMN IF EXISTS pr_review_webhook_at;
--   ALTER TABLE project_repos DROP COLUMN IF EXISTS pr_review_since;
--   DROP TABLE IF EXISTS pr_review_requests;
