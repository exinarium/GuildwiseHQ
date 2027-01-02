-- A stand-in shift (CardClaimed.actingRole): the role the agent works the step as when nobody of the stage's role is on
-- the project (the reviewer testing for a tester). NULL: the agent's own role, as for every shift before.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS acting_role text;
