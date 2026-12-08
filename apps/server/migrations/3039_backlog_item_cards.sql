-- Links between backlog items and the cards that will close them (BacklogItemLinked/Unlinked projection).
-- No foreign keys into projection tables (a rebuild truncates them). Additive: existing items and cards are unchanged.
CREATE TABLE IF NOT EXISTS backlog_item_cards (
  item_id    uuid NOT NULL,
  card_id    uuid NOT NULL,
  org_id     uuid NOT NULL,
  project_id uuid NOT NULL,
  card_ref   text NOT NULL,
  linked_at  timestamptz NOT NULL,
  PRIMARY KEY (item_id, card_id)
);
CREATE INDEX IF NOT EXISTS backlog_item_cards_card ON backlog_item_cards (card_id);
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS dropped_by_card_id uuid;
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS dropped_by_card_ref text;
