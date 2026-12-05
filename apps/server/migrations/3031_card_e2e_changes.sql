-- "E2E change required": changes to existing E2E specs a card needs, made by the tester in the Test stage. Projection of
-- the E2eChangeRequired and E2eChangeResolved events (an array of entries, oldest first).
ALTER TABLE cards ADD COLUMN IF NOT EXISTS e2e_changes jsonb NOT NULL DEFAULT '[]'::jsonb;
