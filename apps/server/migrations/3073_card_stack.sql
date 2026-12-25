-- Build ahead on 'needs the code': a card built on another card's branch (its base card) that passed review but has not
-- landed. The base card, the base commit and the chain of base cards below it (for several open dependencies on one
-- chain); since when; a requested update that has not answered; the target of an update that hit a conflict; and the
-- request time of the last update onto the working branch that left the tree as it was (it counts as a verification).
-- Existing cards: all NULL (not stacked), nothing changes for them.
ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS stack_base_card_id uuid REFERENCES cards(id),
  ADD COLUMN IF NOT EXISTS stack_base_sha text,
  ADD COLUMN IF NOT EXISTS stack_chain uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS stacked_at timestamptz,
  ADD COLUMN IF NOT EXISTS stack_restack_pending_at timestamptz,
  ADD COLUMN IF NOT EXISTS stack_conflict_onto text,
  ADD COLUMN IF NOT EXISTS stack_verified_at timestamptz;
CREATE INDEX IF NOT EXISTS cards_stack_base_idx ON cards (stack_base_card_id) WHERE stack_base_card_id IS NOT NULL;
