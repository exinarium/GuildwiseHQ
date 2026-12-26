-- Consultation routing, the escalation chain, groups and file orders. Written only by the projection of the
-- Consultation* events, like the rest of the consultation tables.
ALTER TABLE consultations
  ADD COLUMN kind text NOT NULL DEFAULT 'advice' CHECK (kind IN ('advice','question','order','group')),
  ADD COLUMN asker_card_id uuid REFERENCES cards(id),
  ADD COLUMN desk_item_id uuid REFERENCES desk_items(id),
  ADD COLUMN escalated_desk_item_id uuid REFERENCES desk_items(id),
  ADD COLUMN subject_file text,
  ADD COLUMN proposal jsonb,
  ADD COLUMN order_applied jsonb;
CREATE INDEX consultations_desk_item ON consultations (desk_item_id) WHERE desk_item_id IS NOT NULL;
CREATE INDEX consultations_asker_card ON consultations (asker_card_id) WHERE asker_card_id IS NOT NULL;

ALTER TABLE consultation_answerers
  ADD COLUMN routing jsonb,
  ADD COLUMN stance jsonb;
