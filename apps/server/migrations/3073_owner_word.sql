-- The owner's word (GWP-606): Ada carries out a Desk decision on a message the owner typed in their own conversation.

-- 'web_session': the owner's turn came from the signed-in browser session (chat relay); NULL = older or another source.
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS source text;

-- The items Ada listed for the owner in a conversation (aom ceo desk present), in the order she listed them.
CREATE TABLE IF NOT EXISTS ada_desk_presentations (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  desk_item_id uuid NOT NULL,
  position int NOT NULL,
  list_size int NOT NULL,
  version text,
  presented_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ada_desk_presentations_thread_idx
  ON ada_desk_presentations (thread_id, presented_at DESC);

-- Every decision Ada carried out on the owner's word, and every refused attempt.
CREATE TABLE IF NOT EXISTS owner_word_decisions (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('decided', 'refused')),
  code text,
  category text,
  owner_user_id uuid,
  words text,
  thread_id uuid,
  message_id uuid,
  turn_id uuid,
  desk_item_id uuid NOT NULL,
  card_id uuid,
  card_ref text,
  choice jsonb NOT NULL,
  carried_by_agent_id uuid NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS owner_word_decided_once
  ON owner_word_decisions (message_id, desk_item_id) WHERE outcome = 'decided';
CREATE INDEX IF NOT EXISTS owner_word_item_idx ON owner_word_decisions (desk_item_id, created_at DESC);
