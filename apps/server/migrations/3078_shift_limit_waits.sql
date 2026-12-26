-- Why a queued DevOps request / an open question routed to an agent waits ('shift_limit': it is next to start and its
-- workstation is at its shift limit) and since when. Set by the dispatcher through events, as ba_tasks.wait_reason.
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS wait_reason text;
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS wait_since timestamptz;
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS wait_reason text;
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS wait_since timestamptz;
