-- Every queue keeps moving: the question clock's deadline and first action, and when a standing-still board moved again.
ALTER TABLE ceo_operator_log ADD COLUMN IF NOT EXISTS due_at timestamptz;
ALTER TABLE ceo_operator_log ADD COLUMN IF NOT EXISTS first_action_at timestamptz;
ALTER TABLE ceo_operator_log ADD COLUMN IF NOT EXISTS first_action text;
ALTER TABLE ceo_operator_log ADD COLUMN IF NOT EXISTS moved_at timestamptz;
CREATE INDEX IF NOT EXISTS ceo_operator_log_open_kind ON ceo_operator_log (org_id, kind) WHERE status = 'open';
