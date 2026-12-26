-- Ada (the CEO) files documents and approves the team's filed documents under the 'document approval' policy. Her
-- recommendation lives on the document; an approval she made under decide names its CEO action (the report's Undo);
-- after the owner undoes it only the owner decides the document. All projected; NULL/false for every other document.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS ceo_recommendation jsonb;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_ceo_action_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_via text
  CHECK (filed_via IS NULL OR filed_via IN ('ceo_chat','ceo_shift'));
ALTER TABLE documents ADD COLUMN IF NOT EXISTS owner_decides boolean NOT NULL DEFAULT false;
-- A withdrawn document's vault copy: 'pending' until a vault.remove is queued, then 'queued'.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS vault_remove_state text NOT NULL DEFAULT 'none'
  CHECK (vault_remove_state IN ('none','pending','queued'));
CREATE INDEX IF NOT EXISTS documents_vault_remove_pending ON documents (org_id) WHERE vault_remove_state = 'pending';

-- Ada's uploads: the bytes are staged until her file-doc action runs (now, or when the owner accepts it later).
ALTER TABLE document_uploads DROP CONSTRAINT IF EXISTS document_uploads_purpose_check;
ALTER TABLE document_uploads ADD CONSTRAINT document_uploads_purpose_check
  CHECK (purpose IN ('agent_file','vault_adopt','ceo_file'));
ALTER TABLE document_uploads DROP CONSTRAINT IF EXISTS document_uploads_status_check;
ALTER TABLE document_uploads ADD CONSTRAINT document_uploads_status_check
  CHECK (status IN ('open','staged','done','failed'));

CREATE TABLE IF NOT EXISTS document_staged_files (
  upload_id  uuid PRIMARY KEY REFERENCES document_uploads(id) ON DELETE CASCADE,
  data       bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
