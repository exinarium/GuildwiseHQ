-- Documents filed by a shift (`aom doc file`) wait for the owner's approval before they reach the vault; documents found
-- in the vault (placed there by hand) are adopted with the path they already have. All columns are projected from
-- DocumentCreated and DocumentApprovalDecided; NULL everywhere for authored and uploaded documents (unchanged).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS origin text
  CHECK (origin IS NULL OR origin IN ('agent','adopted'));
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_by_agent_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_by_agent_name text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_shift_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS card_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS card_ref text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_sha256 text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval text
  CHECK (approval IS NULL OR approval IN ('awaiting','approved','rejected'));
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_by_kind text
  CHECK (approval_by_kind IS NULL OR approval_by_kind IN ('user','agent'));
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_by_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_at timestamptz;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_reason text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS vault_path_fixed text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_vault_path_fixed text;
CREATE INDEX IF NOT EXISTS documents_approval_awaiting ON documents (org_id) WHERE approval = 'awaiting';

-- Upload tickets (operational, not projected): a shift filing a document, or a workstation reading a vault file to adopt.
CREATE TABLE IF NOT EXISTS document_uploads (
  id             uuid PRIMARY KEY,
  purpose        text NOT NULL CHECK (purpose IN ('agent_file','vault_adopt')),
  workstation_id uuid NOT NULL,
  org_id         uuid NOT NULL,
  project_id     uuid NOT NULL,
  card_id        uuid,
  shift_id       uuid,
  agent_id       uuid,
  name           text NOT NULL,
  size           bigint,
  sha256         text,
  title          text NOT NULL,
  tags           text[] NOT NULL DEFAULT '{}',
  vault_id       uuid,
  vault_path     text,
  provided_by    uuid,
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','failed')),
  error          text,
  expires_at     timestamptz,
  created_at     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS document_uploads_open ON document_uploads (project_id, vault_path) WHERE status = 'open';
