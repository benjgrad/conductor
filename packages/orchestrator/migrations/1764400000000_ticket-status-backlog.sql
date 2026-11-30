-- 06 §Backlog: the `backlog` ticket status. A backlog ticket is on the board (the Backlog column,
-- left of Queued) but no machine claims it: the claim takes only `ready` tickets. A person moves a
-- session-less ticket between `ready` and `backlog`. Additive. docs/design/02-data-model.md.

-- Up Migration

-- Mirrors TicketStatusSchema (same order). Not used below, so it is safe inside the migration's
-- transaction.
ALTER TYPE ticket_status ADD VALUE IF NOT EXISTS 'backlog' BEFORE 'ready';

-- Down Migration

-- Postgres cannot drop an enum value: rebuild the type without it. Backlog tickets go back to the
-- queue (`ready`), which is where they were before this migration.
UPDATE ticket SET status = 'ready' WHERE status = 'backlog';
DROP INDEX ticket_ready_queue_idx;
ALTER TABLE ticket ALTER COLUMN status DROP DEFAULT;
ALTER TYPE ticket_status RENAME TO ticket_status_old;
CREATE TYPE ticket_status AS ENUM ('ready', 'claimed', 'in_progress', 'done', 'failed', 'cancelled');
ALTER TABLE ticket ALTER COLUMN status TYPE ticket_status USING status::text::ticket_status;
ALTER TABLE ticket ALTER COLUMN status SET DEFAULT 'ready';
DROP TYPE ticket_status_old;
CREATE INDEX ticket_ready_queue_idx ON ticket (account_id, queue_position, priority, created_at)
  WHERE status = 'ready';
