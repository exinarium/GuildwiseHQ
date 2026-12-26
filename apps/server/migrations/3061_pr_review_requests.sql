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
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   DROP TABLE IF EXISTS pr_review_requests;
