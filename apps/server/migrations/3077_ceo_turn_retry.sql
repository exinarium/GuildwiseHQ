-- A chat turn cut off without an answer is retried once, else marked not answered (additive).
-- retry_of: this turn is the automatic retry of that one; retried_by: this turn was retried by that one;
-- acted_at: the first state-changing request of the turn (recorded before it ran); local_tools: the turn may change
-- the machine with local tools (NULL: unknown, counts as true); not_answered: the turn ended without an answer for good.
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS retry_of uuid;
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS retried_by uuid;
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS acted_at timestamptz;
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS local_tools boolean;
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS not_answered boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS ceo_turns_retry_of ON ceo_turns (retry_of) WHERE retry_of IS NOT NULL;
