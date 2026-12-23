-- The way back the owner accepted when correcting a decision that cannot be undone (GW2-07 4.3): one row per
-- compensating thing, so accepting again from any entry point creates nothing new.
CREATE TABLE IF NOT EXISTS ceo_compensations (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('revert_card','previous_release','hire_again')),
  status text NOT NULL CHECK (status IN ('pending','done','failed')),
  by_user_id uuid NOT NULL,
  action_id uuid,
  involvement_decision_id uuid,
  desk_item_id uuid,
  correction_id uuid,
  review_id uuid,
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  message text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  settled_at timestamptz,
  UNIQUE (org_id, key)
);
CREATE INDEX IF NOT EXISTS ceo_compensations_action ON ceo_compensations (action_id) WHERE action_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ceo_compensations_decision ON ceo_compensations (involvement_decision_id) WHERE involvement_decision_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ceo_compensations_desk ON ceo_compensations (desk_item_id) WHERE desk_item_id IS NOT NULL;
