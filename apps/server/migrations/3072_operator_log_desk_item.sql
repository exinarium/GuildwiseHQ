-- The Desk item an operator-log row is about, whatever its subject (a card, a project): the daily report lists each
-- owner item once, also when the question clock and the operator pass both wrote a row for it.
ALTER TABLE ceo_operator_log ADD COLUMN IF NOT EXISTS desk_item_id uuid NULL;
CREATE INDEX IF NOT EXISTS ceo_operator_log_desk_item ON ceo_operator_log (org_id, desk_item_id)
  WHERE desk_item_id IS NOT NULL;
