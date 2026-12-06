-- Desk items "Waiting on you" / "For your information". Additive only: `blocking` keeps its meaning; these columns record
-- that what an item held has moved on (the item stays open as For your information) and the item's attention trail.
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS released_at timestamptz;
-- {at, reason: 'merged'|'done'|'cancelled', cardId, cardRef, eventSeq, source: 'event'|'backfill'}
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS released jsonb;
-- append-only: [{at, kind: 'released'|'closed'|'waiting_again', note, cardId?, eventSeq?}]
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS attention_trail jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS desk_items_open_held_cards ON desk_items USING gin (affected_card_ids) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS desk_items_open_card ON desk_items (card_id) WHERE status = 'open';
