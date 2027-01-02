-- When the runner answered busy to the pending branch rebuild (a shift worked in the card's worktree); NULL: no busy
-- answer to the open request. The retry pass asks again once a shift of the card has ended since then (or after a short
-- floor); a request without any answer keeps the 30-minute rule.
ALTER TABLE dependency_decisions ADD COLUMN IF NOT EXISTS rebuild_busy_at timestamptz;
