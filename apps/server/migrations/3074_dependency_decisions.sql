-- A card another card depends on was cancelled: one row per (dependent card, cancelled card). While the row is open, or
-- its branch rebuild is pending, the dependent card waits at every stage and may not land. `built_on_sha`: the cancelled
-- card's commit the dependent card's branch carries (built ahead on it); it never lands through that card, whatever the
-- state. An exclusion-only row (state 'superseded' from the start) records such a commit for a card with no edge to the
-- cancelled card. Existing cards: no rows, nothing changes for them.
CREATE TABLE IF NOT EXISTS dependency_decisions (
  id                   uuid PRIMARY KEY,
  org_id               uuid NOT NULL,
  project_id           uuid NOT NULL,
  card_id              uuid NOT NULL REFERENCES cards(id),
  cancelled_card_id    uuid NOT NULL REFERENCES cards(id),
  dep_kind             text NOT NULL,
  built_on_sha         text,
  via_card_id          uuid REFERENCES cards(id),
  state                text NOT NULL DEFAULT 'open',
  choice               text,
  replacement_card_id  uuid REFERENCES cards(id),
  decided_by           jsonb,
  opened_at            timestamptz NOT NULL,
  decided_at           timestamptz,
  rebuild_state        text,
  rebuild_requested_at timestamptz,
  rebuild_result       jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS dependency_decisions_open ON dependency_decisions (card_id, cancelled_card_id)
  WHERE state = 'open';
CREATE INDEX IF NOT EXISTS dependency_decisions_card ON dependency_decisions (card_id);
