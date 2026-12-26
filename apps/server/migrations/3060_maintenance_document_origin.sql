-- The maintenance permission (GW2-07): a document DevOps writes under it carries its own origin.
ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_origin_check;
ALTER TABLE documents ADD CONSTRAINT documents_origin_check
  CHECK (origin IS NULL OR origin IN ('agent','adopted','maintenance'));
