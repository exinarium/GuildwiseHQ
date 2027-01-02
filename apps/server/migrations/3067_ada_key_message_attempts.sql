-- Failed attempts of Ada on messages an organization API key sent her (operational; not replayed from events).
-- One row per key message that was in at least one failed CEO batch. failed_at: Ada gave up on it.
-- No foreign keys: message ids are stable across a projection rebuild, and the table must survive one.
CREATE TABLE IF NOT EXISTS ada_key_message_attempts (
  message_id    uuid PRIMARY KEY,
  org_id        uuid NOT NULL,
  key_id        uuid NOT NULL,
  thread_id     uuid NOT NULL,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_batch_id uuid,
  last_error    text,
  failed_at     timestamptz,
  updated_at    timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ada_key_message_attempts_thread ON ada_key_message_attempts (thread_id)
  WHERE failed_at IS NOT NULL;
