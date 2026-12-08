-- GWP-114: the requirement checklist the finalize gate reads, and the requirements the owner agreed to finish without.
ALTER TABLE cards
  ADD COLUMN requirement_checklist  jsonb,
  ADD COLUMN requirement_agreements jsonb NOT NULL DEFAULT '[]'::jsonb;
