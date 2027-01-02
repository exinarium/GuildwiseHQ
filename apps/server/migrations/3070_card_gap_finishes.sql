-- Every required item a card was finished without (a requirement gap the owner or the CEO decided "finish"), one row per
-- item. Projection of RequirementGapAccepted (items with a gapId). The daily report lists the rows of the last 24 hours
-- under "Finished with a gap". The CEO may finish only with reason class real_device or runs_elsewhere; the owner's own
-- decision has no reason class.
CREATE TABLE IF NOT EXISTS card_gap_finishes (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid,
  card_id uuid NOT NULL,
  desk_item_id uuid NOT NULL,
  item_kind text NOT NULL CHECK (item_kind IN ('requirement', 'acceptance')),
  item_text text NOT NULL,
  reason_class text CHECK (reason_class IN ('real_device', 'runs_elsewhere')),
  reason text NOT NULL,
  security boolean NOT NULL DEFAULT false,
  never_ran boolean NOT NULL DEFAULT false,
  check_run_id text,
  check_run_status text,
  decided_by text NOT NULL CHECK (decided_by IN ('owner', 'ceo')),
  decided_by_agent_id uuid,
  backlog_item_id uuid,
  created_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS card_gap_finishes_org_created_idx ON card_gap_finishes (org_id, created_at);
