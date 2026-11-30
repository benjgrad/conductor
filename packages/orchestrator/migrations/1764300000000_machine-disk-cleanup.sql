-- 07 §Worktree cleanup: the daemon's `heartbeat.disk`. `disk_total_mb` is the size of the disk
-- under its root, `disk_low` = free space is below its `cleanup.disk_low_percent` (the Machines
-- page shows "Low disk"), `last_cleanup` its last cleanup pass (a CleanupReport). null = not
-- reported (an older daemon, or no heartbeat since this migration).

-- Up Migration

ALTER TABLE machine
  ADD COLUMN disk_total_mb integer,
  ADD COLUMN disk_low boolean,
  ADD COLUMN last_cleanup jsonb;

-- Down Migration

ALTER TABLE machine
  DROP COLUMN last_cleanup,
  DROP COLUMN disk_low,
  DROP COLUMN disk_total_mb;
