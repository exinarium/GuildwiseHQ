-- A DevOps request can be cancelled (web app or terminal deny) and retried (same request, a new attempt).
ALTER TABLE devops_requests DROP CONSTRAINT IF EXISTS devops_requests_status_check;
ALTER TABLE devops_requests ADD CONSTRAINT devops_requests_status_check
  CHECK (status IN ('queued','running','needs_approval','done','failed','cancelled'));
ALTER TABLE devops_requests
  ADD COLUMN IF NOT EXISTS attempt integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by_kind text,
  ADD COLUMN IF NOT EXISTS cancelled_by_id uuid,
  ADD COLUMN IF NOT EXISTS cancelled_by_name text,
  ADD COLUMN IF NOT EXISTS cancel_source text,
  ADD COLUMN IF NOT EXISTS cancel_reason text;
