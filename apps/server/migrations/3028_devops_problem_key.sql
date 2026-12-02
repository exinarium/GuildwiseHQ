-- The environment problem a DevOps request is about (`env:<workstation>:<target>:<signature>`): an answered
-- environment question withdraws the open requests with the same key. Existing rows keep NULL.
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS problem_key text;
CREATE INDEX IF NOT EXISTS devops_requests_problem_open ON devops_requests (org_id, problem_key)
  WHERE problem_key IS NOT NULL AND status IN ('queued','running','needs_approval');
CREATE INDEX IF NOT EXISTS desk_items_subject_key_idx ON desk_items (org_id, subject_key)
  WHERE subject_key IS NOT NULL;
