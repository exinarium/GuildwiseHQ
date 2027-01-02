-- A desktop download's fallback code may be deleted without its session (the signed-runner sweep and offboarding
-- delete a user's unused codes): the link stays the session's credential, so the reference just goes.
ALTER TABLE installer_sessions DROP CONSTRAINT IF EXISTS installer_sessions_fallback_code_id_fkey;
ALTER TABLE installer_sessions ADD CONSTRAINT installer_sessions_fallback_code_id_fkey
  FOREIGN KEY (fallback_code_id) REFERENCES pairing_codes(id) ON DELETE SET NULL;
