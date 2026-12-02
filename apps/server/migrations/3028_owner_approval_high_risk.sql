-- Owner approval for high-risk cards (default on; projection of ProjectHighRiskApprovalChanged, which records who
-- changed it and when). No backfill: every existing project keeps the approval on.
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS owner_approval_high_risk            boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS owner_approval_high_risk_changed_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS owner_approval_high_risk_changed_at timestamptz;
