-- The journey visits that wait on a PR review request. One request can answer several visits (a journey that loops back
-- to its review step, or two journeys on the same merge): each visit has its own row and settles when the request ends.
CREATE TABLE IF NOT EXISTS pr_review_step_waits (
  instance_id uuid NOT NULL,
  visit       integer NOT NULL,
  request_id  uuid NOT NULL REFERENCES pr_review_requests(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (instance_id, visit)
);
CREATE INDEX IF NOT EXISTS pr_review_step_waits_request ON pr_review_step_waits (request_id);
-- the visits recorded on the request row before this table
INSERT INTO pr_review_step_waits (instance_id, visit, request_id, project_id, created_at)
SELECT journey_instance_id, journey_visit, id, project_id, requested_at FROM pr_review_requests
 WHERE journey_instance_id IS NOT NULL AND journey_visit IS NOT NULL
ON CONFLICT DO NOTHING;
-- Reverse (the migrator is forward-only; run by hand if ever needed):
--   DROP TABLE IF EXISTS pr_review_step_waits;
