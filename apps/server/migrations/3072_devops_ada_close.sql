-- Ada closes every DevOps request she filed, with its outcome on the card; the repairs she ran herself are listed with it.
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS ada_closed_at timestamptz;
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS ada_close_outcome text
  CHECK (ada_close_outcome IN ('fixed', 'not_fixed', 'superseded', 'not_needed'));
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS ada_close_note text;
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS ada_close_by_name text;
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS ada_repairs jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS devops_requests_ada_unclosed ON devops_requests (org_id)
  WHERE origin = 'ceo' AND ada_closed_at IS NULL;
