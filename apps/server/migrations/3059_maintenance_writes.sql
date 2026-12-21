-- The maintenance permission (GW2-07): documents DevOps writes under it are uploaded with their own purpose, and each
-- action done under it is a DevOps log row carrying what was written where and its result.
ALTER TABLE document_uploads DROP CONSTRAINT IF EXISTS document_uploads_purpose_check;
ALTER TABLE document_uploads ADD CONSTRAINT document_uploads_purpose_check
  CHECK (purpose IN ('agent_file','vault_adopt','ceo_file','maintenance_file'));
ALTER TABLE devops_audit ADD COLUMN IF NOT EXISTS maintenance jsonb;
