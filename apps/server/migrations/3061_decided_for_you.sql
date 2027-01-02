-- "Decided for you": which decisions a daily report listed, the correction recorded against a decision, and the basis
-- "policy" (a decision the owner would have been asked about at their own level).
ALTER TABLE involvement_decisions ADD COLUMN IF NOT EXISTS reported_in uuid;
ALTER TABLE involvement_decisions ADD COLUMN IF NOT EXISTS correction_id uuid;
ALTER TABLE involvement_decisions DROP CONSTRAINT IF EXISTS involvement_decisions_basis_check;
ALTER TABLE involvement_decisions ADD CONSTRAINT involvement_decisions_basis_check
  CHECK (basis IN ('level','switch','go_with_recommendations','handover','policy'));
CREATE INDEX IF NOT EXISTS involvement_decisions_unreported
  ON involvement_decisions (org_id, created_at) WHERE reported_in IS NULL;
