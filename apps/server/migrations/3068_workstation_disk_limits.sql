-- Low disk space limits chosen by the workstation's owner on Settings > Computers (GB; NULL: not chosen, the runner's
-- config or the default 15 / 5 applies). Projection of WorkstationDiskLimitsSet. `low_disk_since`: when the current
-- low-disk episode began (one Desk notice per episode); NULL while the disk is fine or unknown.
ALTER TABLE workstations
  ADD COLUMN disk_warn_gb   double precision CHECK (disk_warn_gb IS NULL OR disk_warn_gb > 0),
  ADD COLUMN disk_stop_gb   double precision CHECK (disk_stop_gb IS NULL OR disk_stop_gb >= 1),
  ADD COLUMN low_disk_since timestamptz;
