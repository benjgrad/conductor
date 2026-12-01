-- ADR-0048: the `paused` session status. A paused session runs nothing, holds no machine slot
-- (the claim's SLOT_STATUSES leave it out) and is never claimed; `operator.resume` puts it back.
-- Additive. docs/design/02-data-model.md.

-- Up Migration

-- Mirrors SessionStatusSchema (same order). Not used below, so it is safe inside the migration's
-- transaction.
ALTER TYPE session_status ADD VALUE IF NOT EXISTS 'paused' AFTER 'waiting_external';

-- Down Migration

-- Postgres cannot drop an enum value: rebuild the type without it. A paused session goes back to
-- the queue (its ticket to `ready`), which is what a resume of an agent state does.
UPDATE ticket SET status = 'ready'
 WHERE id IN (SELECT ticket_id FROM session WHERE status = 'paused');
UPDATE session SET status = 'queued', machine_id = NULL WHERE status = 'paused';
DROP INDEX session_one_live_per_ticket;
ALTER TABLE session ALTER COLUMN status DROP DEFAULT;
ALTER TYPE session_status RENAME TO session_status_old;
CREATE TYPE session_status AS ENUM (
  'queued', 'assigned', 'running', 'needs_input', 'waiting_external', 'done', 'failed', 'lost'
);
ALTER TABLE session ALTER COLUMN status TYPE session_status USING status::text::session_status;
ALTER TABLE session ALTER COLUMN status SET DEFAULT 'queued';
DROP TYPE session_status_old;
CREATE UNIQUE INDEX session_one_live_per_ticket ON session (ticket_id)
  WHERE status NOT IN ('done', 'failed', 'lost');
