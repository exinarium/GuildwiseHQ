-- Named test files an agent ran for its own card through the merge-check service (`aom test run`): proof on the card.
CREATE TABLE card_test_runs (
  id uuid PRIMARY KEY,
  card_id uuid NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  shift_id uuid,
  agent_id uuid,
  workstation_id uuid,
  files jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  place int,
  reason text,
  head_sha text NOT NULL,
  base_sha text,
  tested_sha text,
  requested_at timestamptz NOT NULL,
  started_at timestamptz,
  finished_at timestamptz,
  duration_ms bigint,
  result jsonb,
  log_attachment_ids jsonb,
  event_seq bigint
);
CREATE INDEX card_test_runs_card ON card_test_runs (card_id, requested_at DESC);
CREATE INDEX card_test_runs_open ON card_test_runs (card_id) WHERE status IN ('queued', 'running');
