-- Backlog text written through a public API key is outside content (per field). Set by the projector.
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS outside_title boolean NOT NULL DEFAULT false;
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS outside_description boolean NOT NULL DEFAULT false;
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS outside_key_id uuid;

-- Existing rows: items a key added (the source user is an operator user) ...
UPDATE backlog_items b SET outside_title = true, outside_description = true,
  outside_key_id = (SELECT k.id FROM org_api_keys k WHERE k.operator_user_id = b.source_user_id LIMIT 1)
  FROM users u WHERE u.id = b.source_user_id AND u.kind = 'operator';

-- ... and items a key edited before this change (the actor of the edit is an operator user).
UPDATE backlog_items b SET
  outside_title = b.outside_title OR EXISTS (
    SELECT 1 FROM events e JOIN users u ON u.id = e.actor_id AND u.kind = 'operator'
     WHERE e.type = 'BacklogItemEdited' AND e.stream_id = 'backlog-' || b.id AND e.payload ? 'title'),
  outside_description = b.outside_description OR EXISTS (
    SELECT 1 FROM events e JOIN users u ON u.id = e.actor_id AND u.kind = 'operator'
     WHERE e.type = 'BacklogItemEdited' AND e.stream_id = 'backlog-' || b.id AND e.payload ? 'description');
