-- The maintenance permission on a computer: its switches (and, later, the actions done under it) are DevOps log rows of
-- kind 'maintenance'. They carry the organization, set only when the workstation serves it.
ALTER TABLE devops_audit ADD COLUMN IF NOT EXISTS org_id uuid;
ALTER TABLE devops_audit DROP CONSTRAINT IF EXISTS devops_audit_kind_check;
ALTER TABLE devops_audit ADD CONSTRAINT devops_audit_kind_check CHECK (kind IN ('shift', 'chat', 'maintenance'));
CREATE INDEX IF NOT EXISTS devops_audit_org_at ON devops_audit (org_id, at DESC) WHERE org_id IS NOT NULL;
