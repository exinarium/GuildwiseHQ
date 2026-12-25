-- The owner's Desk in Ada's chat: one read-back line per item Ada handled in a turn (decided, needs the passkey, on the
-- Desk only, unclear, asked, left waiting). The decision itself is GWP-606's owner_word_decisions row (decision_id).
CREATE TABLE IF NOT EXISTS ceo_desk_lines (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  item_id uuid,
  card_ref text,
  outcome text NOT NULL,
  line text NOT NULL,
  link text,
  decision_id uuid,
  question text,
  options jsonb,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ceo_desk_lines_item_idx ON ceo_desk_lines (thread_id, item_id, created_at);
CREATE INDEX IF NOT EXISTS ceo_desk_lines_turn_idx ON ceo_desk_lines (turn_id);
