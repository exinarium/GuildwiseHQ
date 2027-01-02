-- Card text written through the public API (an organization API key) is outside content too: briefs render it in an
-- untrusted block labelled with the key's name. `key_id` names the key that first wrote to the card.
ALTER TABLE card_untrusted DROP CONSTRAINT IF EXISTS card_untrusted_source_check;
ALTER TABLE card_untrusted ADD CONSTRAINT card_untrusted_source_check CHECK (source IN ('webhook', 'api_key'));
ALTER TABLE card_untrusted ADD COLUMN key_id uuid;
