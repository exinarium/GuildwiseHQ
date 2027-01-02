-- Named repair actions of the runner (aom repair): a DevOps log row of kind 'repair' carries the structured record
-- (action, params, decision, before/after, backup id), and a DevOps request may name the repair the requester wants.
ALTER TABLE devops_audit DROP CONSTRAINT IF EXISTS devops_audit_kind_check;
ALTER TABLE devops_audit ADD CONSTRAINT devops_audit_kind_check CHECK (kind IN ('shift','chat','maintenance','repair'));
ALTER TABLE devops_audit ADD COLUMN IF NOT EXISTS repair jsonb;
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS repair jsonb;
