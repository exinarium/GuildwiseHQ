-- Windows setup from the desktop app: the virtualization guide goes to the person's phone once per setup session.
ALTER TABLE installer_sessions ADD COLUMN IF NOT EXISTS guide_sent_at timestamptz;
