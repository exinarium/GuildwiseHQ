-- The structured reason a runner turned a shift away (ShiftRejectReason: busy, worktree_failed, ...), next to the
-- free-text rejection_reason ("reason: detail"). Projection of ShiftEnded.rejectionCode. The rejection-storm detector
-- and the floor report read it, so a busy refusal (a computer at full capacity) is never a storm.
ALTER TABLE shifts ADD COLUMN rejection_code text;

-- One-off conversion of the rows the detector (30 minutes) and the floor report (24 hours) still look at, written in
-- the server's own "reason: detail" format.
UPDATE shifts
   SET rejection_code = split_part(rejection_reason, ':', 1)
 WHERE outcome = 'rejected'
   AND rejection_reason IS NOT NULL
   AND ended_at > now() - interval '24 hours'
   AND split_part(rejection_reason, ':', 1) IN (
     'busy', 'runtime_unavailable', 'repo_missing', 'worktree_failed', 'rebase_conflict', 'environment_not_ready',
     'auth_expired', 'usage_limited', 'devops_blocked', 'internal'
   );
