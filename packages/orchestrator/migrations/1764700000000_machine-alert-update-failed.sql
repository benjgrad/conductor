-- ADR-0021 §3 (M2-T18d): a daemon's `alert {kind: 'update_failed'}` is stored as a machine-level
-- machine_alert row (session_id NULL) and listed as MachineRow.update_alerts. Additive: widens the
-- kind CHECK. docs/design/10-contracts.md §Daemon auto-update.

-- Up Migration

ALTER TABLE machine_alert DROP CONSTRAINT machine_alert_kind_check;
ALTER TABLE machine_alert ADD CONSTRAINT machine_alert_kind_check
  CHECK (kind IN ('git_tamper', 'update_failed'));

-- Down Migration

DELETE FROM machine_alert WHERE kind = 'update_failed';
ALTER TABLE machine_alert DROP CONSTRAINT machine_alert_kind_check;
ALTER TABLE machine_alert ADD CONSTRAINT machine_alert_kind_check CHECK (kind IN ('git_tamper'));
