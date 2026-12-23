-- File documents keep every version of their bytes (a maintenance replace adds one; nothing is overwritten).
-- Operational like before: no foreign key, kept over a projection rebuild.
ALTER TABLE document_file_data ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1;
ALTER TABLE document_file_data ADD COLUMN IF NOT EXISTS sha256 text;
UPDATE document_file_data SET sha256 = encode(sha256(data), 'hex') WHERE sha256 IS NULL;
ALTER TABLE document_file_data DROP CONSTRAINT IF EXISTS document_file_data_pkey;
ALTER TABLE document_file_data ADD PRIMARY KEY (document_id, version);
