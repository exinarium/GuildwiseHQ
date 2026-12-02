-- A24: what a workstation holds until its owner approves it there (or with a passkey). One row per workstation and hold
-- id while it is open, mirrored from the runner's held-items report. Operational (like runner_commands); the Desk items
-- themselves stay event-sourced.
CREATE TABLE IF NOT EXISTS workstation_holds (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  workstation_id    uuid NOT NULL REFERENCES workstations(id),
  user_id           uuid NOT NULL REFERENCES users(id),
  org_id            uuid,
  hold_id           text NOT NULL,
  kind              text NOT NULL,
  summary           text NOT NULL,
  command_hash      text NOT NULL,
  command_id        text,
  shift_id          uuid,
  card_id           uuid REFERENCES cards(id),
  devops_request_id uuid,
  project_id        uuid,
  approve_command   text,
  held_at           timestamptz NOT NULL,
  expires_at        timestamptz NOT NULL,
  first_seen_at     timestamptz NOT NULL,
  last_seen_at      timestamptz NOT NULL,
  desk_item_id      uuid,
  deny_requested_at timestamptz,
  deny_command_id   uuid,
  closed_at         timestamptz,
  close_reason      text CHECK (close_reason IN ('gone','denied_from_desk','expired','workstation_removed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS workstation_holds_open ON workstation_holds (workstation_id, hold_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS workstation_holds_user_open ON workstation_holds (user_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS workstation_holds_card_open ON workstation_holds (card_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS workstation_holds_org_open ON workstation_holds (org_id, held_at) WHERE closed_at IS NULL;
