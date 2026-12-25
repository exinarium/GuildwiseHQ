-- A card that waits for a free test environment on its workstation (the limit is reached). One row per card while it
-- waits; `since` is the start of this wait (queue order, the long-wait report). `env_id`: a start sent to the runner and
-- not answered yet. Deleted when the runner accepts a start or the card no longer waits.
CREATE TABLE IF NOT EXISTS test_env_waits (
  card_id        uuid PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  workstation_id uuid NOT NULL,
  since          timestamptz NOT NULL,
  live           int NOT NULL,
  env_limit      int NOT NULL,
  env_id         uuid,
  updated_at     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS test_env_waits_ws ON test_env_waits (workstation_id, since);
-- The runner refused a start because it was full: the server holds starts until an environment there ends.
ALTER TABLE workstation_capabilities ADD COLUMN IF NOT EXISTS env_full_at timestamptz;
