-- The capacity limit that turned a shift away (ShiftRejected.atLimit: shifts, disk; 'unreported' for a busy from a
-- runner that does not name it), next to rejection_code. The rejection-storm detector skips these rows: a full
-- workstation is not a fault.
ALTER TABLE shifts ADD COLUMN rejection_limit text;

-- Busy refusals written before this column keep the exemption they had (the detector looks back 30 minutes).
UPDATE shifts SET rejection_limit = 'unreported'
 WHERE outcome = 'rejected' AND rejection_code = 'busy' AND ended_at > now() - interval '24 hours';
