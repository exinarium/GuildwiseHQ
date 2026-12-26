-- No CHECK on the finding kind (as in 3057_pr_review_kinds.sql): it is a projection column, and an unknown value must
-- not break a rebuild.
ALTER TABLE pr_review_findings DROP CONSTRAINT IF EXISTS pr_review_findings_kind_check;
