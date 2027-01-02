-- A group an agent asks for waits for Ada's approval; without a decision it falls back to a two-party consultation with
-- the first colleague named. Written only by the projection of the Consultation* events.
ALTER TABLE consultations
  ADD COLUMN approval jsonb,
  ADD COLUMN approval_status text CHECK (approval_status IN ('pending','approved','refused','fallback')),
  ADD COLUMN approval_deadline_at timestamptz,
  ADD COLUMN fallback_of uuid REFERENCES consultations(id);
CREATE INDEX consultations_approval_pending
  ON consultations (approval_deadline_at) WHERE approval_status = 'pending';
-- A group falls back at most once.
CREATE UNIQUE INDEX consultations_fallback_once ON consultations (fallback_of) WHERE fallback_of IS NOT NULL;
