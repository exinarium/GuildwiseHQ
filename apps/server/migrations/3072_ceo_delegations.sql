-- Who does an owner's request: one row per route attempt Ada makes on a task (CeoDelegationStarted / CeoDelegationEnded).
CREATE TABLE IF NOT EXISTS ceo_delegations (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  task_id uuid NOT NULL REFERENCES ceo_tasks(id) ON DELETE CASCADE,
  attempt int NOT NULL,
  route text NOT NULL,
  who text NOT NULL,
  why text NOT NULL,
  reason text NOT NULL,
  target_kind text,
  target_id text,
  action_id uuid,
  status text NOT NULL DEFAULT 'active',
  cause text,
  result text,
  result_untrusted boolean NOT NULL DEFAULT false,
  deadline_at timestamptz,
  thread_id uuid,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  UNIQUE (task_id, attempt)
);
CREATE INDEX IF NOT EXISTS ceo_delegations_target ON ceo_delegations (org_id, target_id)
  WHERE status IN ('active', 'waiting_owner');
CREATE INDEX IF NOT EXISTS ceo_delegations_open ON ceo_delegations (org_id, status, deadline_at);
