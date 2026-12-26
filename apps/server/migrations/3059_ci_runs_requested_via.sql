-- A CI run asked for under a computer's maintenance permission ('maintenance:<workstation>:<shift>:<org>'), so its result
-- is written to that DevOps log too. NULL for every other run. Log marker only: a projection rebuild leaves it NULL.
ALTER TABLE ci_runs ADD COLUMN IF NOT EXISTS requested_via text;
