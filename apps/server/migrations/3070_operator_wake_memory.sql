-- What the operator loop last told Ada about a condition (GWP-601): a condition she already knows does not wake her
-- again until it changes, it clears and comes back, or a deadline falls due.
ALTER TABLE ceo_operator_log
  ADD COLUMN IF NOT EXISTS wake_state   text,
  ADD COLUMN IF NOT EXISTS wake_members jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS woke_at      timestamptz;

-- Wakes per reason and hour: woken (a wake was written) or held (a pass or a dedupe kept it back). Plain table, no
-- foreign keys: it measures how often Ada is woken.
CREATE TABLE IF NOT EXISTS ceo_wake_counts (
  org_id  uuid        NOT NULL,
  hour    timestamptz NOT NULL,
  reason  text        NOT NULL,
  outcome text        NOT NULL CHECK (outcome IN ('woken', 'held')),
  n       integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, hour, reason, outcome)
);
