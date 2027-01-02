-- PR review findings carry a kind (defect, criteria, scope, bloat, test); rows and events from before kinds are defects.
-- No CHECK constraint: this is a projection column, and an unknown value must not break a rebuild.
ALTER TABLE pr_review_findings ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'defect';
-- What the reviewer said besides its findings: criteria met or not, file roles, leaner note, tests. NULL from older runners.
ALTER TABLE pr_review_runs ADD COLUMN IF NOT EXISTS assessment jsonb;
