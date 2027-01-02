-- Advisory review output: finding kinds, the second-look flag, the inline comment of each posted finding, findings a
-- later round found fixed, and follow-up rounds (the head each round reviewed and how many earlier findings it closed).
ALTER TABLE pr_review_findings
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'defect',
  ADD COLUMN IF NOT EXISTS second_opinion boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS second_opinion_area text,
  ADD COLUMN IF NOT EXISTS second_opinion_reason text,
  ADD COLUMN IF NOT EXISTS comment_id bigint,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS fixed_round_id uuid,
  ADD COLUMN IF NOT EXISTS fixed_at timestamptz,
  ADD COLUMN IF NOT EXISTS fixed_note text;

ALTER TABLE pr_review_findings DROP CONSTRAINT IF EXISTS pr_review_findings_kind_check;
ALTER TABLE pr_review_findings ADD CONSTRAINT pr_review_findings_kind_check
  CHECK (kind IN ('defect', 'criteria', 'scope', 'bloat', 'test'));
ALTER TABLE pr_review_findings DROP CONSTRAINT IF EXISTS pr_review_findings_status_check;
ALTER TABLE pr_review_findings ADD CONSTRAINT pr_review_findings_status_check CHECK (status IN ('open', 'fixed'));

ALTER TABLE pr_review_rounds
  ADD COLUMN IF NOT EXISTS head_sha text,
  ADD COLUMN IF NOT EXISTS follow_up_of_round_id uuid,
  ADD COLUMN IF NOT EXISTS since_sha text,
  ADD COLUMN IF NOT EXISTS closed_count int;

-- Follow-up runs: the earlier findings the reviewer found fixed, and whether the history was rewritten.
ALTER TABLE pr_review_runs
  ADD COLUMN IF NOT EXISTS resolved jsonb,
  ADD COLUMN IF NOT EXISTS follow_up_rewritten boolean;
