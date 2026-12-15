-- ADR-0050: schedule pre-checks. docs/design/02-data-model.md describes the columns and the table;
-- the row types are in packages/orchestrator/src/db/types.ts, checked by test/schema.test.ts.
--
-- - `ticket_schedule.precheck`: `{cmd, timeout, dedupe}` (shared PrecheckSchema); null = none, the
--   schedule fires as it always did.
-- - `precheck_handled_hash`: sha256 of the findings of the last pre-check that made a ticket
--   (`dedupe` skips identical findings). `precheck_failures`: failed pre-checks in a row
--   (PRECHECK_FAIL_OPEN_AFTER fires the run anyway). `last_precheck_at` / `last_precheck_error`:
--   the last pre-check's time and, when it failed, why.
-- - `last_skip_reason` gains the four pre-check reasons (a widened CHECK; no row changes).
-- - `schedule_precheck`: one row per pre-check sent to a machine; its WS command is an `outbox`
--   row of kind `precheck_job` (session_id null). At most one open per schedule.

-- Up Migration

ALTER TYPE outbox_kind ADD VALUE IF NOT EXISTS 'precheck_job';

ALTER TABLE ticket_schedule
  ADD COLUMN precheck jsonb,
  ADD COLUMN precheck_handled_hash text,
  ADD COLUMN precheck_failures int NOT NULL DEFAULT 0,
  ADD COLUMN last_precheck_at timestamptz,
  ADD COLUMN last_precheck_error text;

ALTER TABLE ticket_schedule DROP CONSTRAINT ticket_schedule_last_skip_reason_check;
ALTER TABLE ticket_schedule ADD CONSTRAINT ticket_schedule_last_skip_reason_check
  CHECK (last_skip_reason IN ('previous_run_open', 'invalid_schedule', 'precheck_nothing',
                              'precheck_unchanged', 'precheck_failed', 'precheck_no_machine'));

CREATE TABLE schedule_precheck (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES account (id),
  schedule_id   uuid NOT NULL REFERENCES ticket_schedule (id) ON DELETE CASCADE,
  scheduled_for timestamptz NOT NULL,
  machine_id    text NOT NULL REFERENCES machine (id) ON DELETE CASCADE,
  command_id    uuid NOT NULL UNIQUE,
  timeout_ms    int NOT NULL,
  status        text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'sent', 'done', 'failed')),
  exit_code     int,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE UNIQUE INDEX schedule_precheck_open_key ON schedule_precheck (schedule_id)
  WHERE status IN ('queued', 'sent');
CREATE INDEX schedule_precheck_created_idx ON schedule_precheck (created_at);

-- Down Migration

DROP TABLE schedule_precheck;

UPDATE ticket_schedule SET last_skip_reason = NULL
 WHERE last_skip_reason NOT IN ('previous_run_open', 'invalid_schedule');
ALTER TABLE ticket_schedule DROP CONSTRAINT ticket_schedule_last_skip_reason_check;
ALTER TABLE ticket_schedule ADD CONSTRAINT ticket_schedule_last_skip_reason_check
  CHECK (last_skip_reason IN ('previous_run_open', 'invalid_schedule'));

ALTER TABLE ticket_schedule
  DROP COLUMN last_precheck_error,
  DROP COLUMN last_precheck_at,
  DROP COLUMN precheck_failures,
  DROP COLUMN precheck_handled_hash,
  DROP COLUMN precheck;

-- Postgres cannot drop an enum value: rebuild the type without it. Pre-check rows are transport.
DELETE FROM outbox WHERE kind = 'precheck_job';
ALTER TYPE outbox_kind RENAME TO outbox_kind_old;
CREATE TYPE outbox_kind AS ENUM (
  'start_session', 'send_input', 'send_message', 'run_cmd', 'run_action', 'kill',
  'connector_call', 'push_needs_input', 'assistant_job', 'push_transition'
);
ALTER TABLE outbox ALTER COLUMN kind TYPE outbox_kind USING kind::text::outbox_kind;
DROP TYPE outbox_kind_old;
