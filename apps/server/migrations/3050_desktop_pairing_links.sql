-- A pairing credential is a typed code (XXXX-XXXX) or a link token (gwpl_…, the desktop app's download link). The rows
-- made for one download share a group: when one pairs, the others stop working.
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'code';
ALTER TABLE pairing_codes DROP CONSTRAINT IF EXISTS pairing_codes_kind_check;
ALTER TABLE pairing_codes ADD CONSTRAINT pairing_codes_kind_check CHECK (kind IN ('code', 'link'));
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS group_id uuid;
CREATE INDEX IF NOT EXISTS pairing_codes_group ON pairing_codes (group_id) WHERE group_id IS NOT NULL;

-- A wizard session is a terminal script (as before) or a desktop app download. The fallback code may be deleted
-- without its session (the signed-runner sweep and offboarding delete a user's unused codes): the link stays the
-- session's credential, so the reference just goes.
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'script';
ALTER TABLE installer_sessions DROP CONSTRAINT IF EXISTS installer_sessions_channel_check;
ALTER TABLE installer_sessions ADD CONSTRAINT installer_sessions_channel_check CHECK (channel IN ('script', 'desktop'));
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS fallback_code_id uuid REFERENCES pairing_codes(id) ON DELETE SET NULL;
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS org_id uuid REFERENCES organizations(id);
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS downloaded_at timestamptz;
