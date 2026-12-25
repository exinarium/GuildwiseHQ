-- Why a merge-check lane is paused (NULL: not paused, or paused by an event that did not say).
ALTER TABLE merge_check_lanes ADD COLUMN IF NOT EXISTS pause_cause text;

-- The last time anything happened to an entry (queued, sent, started, finished, requeued, landing): the stall guard
-- reports an open entry whose lane made no progress for a long time.
ALTER TABLE merge_check_entries ADD COLUMN IF NOT EXISTS progress_at timestamptz;
UPDATE merge_check_entries SET progress_at = COALESCE(finished_at, started_at, queued_at) WHERE progress_at IS NULL;
