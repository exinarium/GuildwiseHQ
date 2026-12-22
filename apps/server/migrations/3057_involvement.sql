-- The decisions taken for the owner because of the involvement level, a switch or "go with your recommendations": what was
-- decided, why, and enough to show the change. Projected from InvolvementDecisionTaken; the daily report reads them.
CREATE TABLE IF NOT EXISTS involvement_decisions (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid,
  card_id uuid,
  section text NOT NULL CHECK (section IN ('decided','handled')),
  matter text NOT NULL,
  basis text NOT NULL CHECK (basis IN ('level','switch','go_with_recommendations','handover')),
  level text NOT NULL CHECK (level IN ('hands_off','check_ins','hands_on')),
  what text NOT NULL,
  why text NOT NULL,
  subject jsonb NOT NULL DEFAULT '{}'::jsonb,
  action_id uuid,
  desk_item_id uuid,
  change jsonb,
  reversible boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS involvement_decisions_org_created ON involvement_decisions (org_id, created_at);
