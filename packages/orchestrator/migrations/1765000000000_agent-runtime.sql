-- ADR-0050: Codex as a second agent runtime, chosen per agent conversation by usage.
-- - ticket.agent_runtime: a hard pin (`claude` | `codex`); NULL = the machine's default.
-- - machine.agent_runtime_default: `auto` (prefer Claude, Codex when Claude's usage is high or
--   limited), `claude` or `codex`.
-- - machine.agent_usage / agent_usage_at: the latest per-runtime usage windows the daemon reported
--   in its heartbeat (`heartbeat.agent_usage`), as JSON.
-- - session.agent_runtime: the runtime of the session's current conversation; NULL = claude (every
--   existing row). A resume always keeps it.
-- - machine_capability.kind also takes `codex` (the `codex` capability).
-- Additive: existing rows keep today's behaviour.

-- Up Migration

ALTER TABLE ticket ADD COLUMN agent_runtime text NULL
  CHECK (agent_runtime IS NULL OR agent_runtime IN ('claude', 'codex'));
ALTER TABLE machine ADD COLUMN agent_runtime_default text NOT NULL DEFAULT 'auto'
  CHECK (agent_runtime_default IN ('auto', 'claude', 'codex'));
ALTER TABLE machine ADD COLUMN agent_usage jsonb NULL;
ALTER TABLE machine ADD COLUMN agent_usage_at timestamptz NULL;
ALTER TABLE session ADD COLUMN agent_runtime text NULL
  CHECK (agent_runtime IS NULL OR agent_runtime IN ('claude', 'codex'));

ALTER TABLE machine_capability DROP CONSTRAINT machine_capability_kind_check;
ALTER TABLE machine_capability ADD CONSTRAINT machine_capability_kind_check
  CHECK (kind IN ('cli', 'mcp', 'skill', 'agent', 'claude', 'codex'));

-- Down Migration

DELETE FROM machine_capability WHERE kind = 'codex';
ALTER TABLE machine_capability DROP CONSTRAINT machine_capability_kind_check;
ALTER TABLE machine_capability ADD CONSTRAINT machine_capability_kind_check
  CHECK (kind IN ('cli', 'mcp', 'skill', 'agent', 'claude'));
ALTER TABLE session DROP COLUMN agent_runtime;
ALTER TABLE machine DROP COLUMN agent_usage_at;
ALTER TABLE machine DROP COLUMN agent_usage;
ALTER TABLE machine DROP COLUMN agent_runtime_default;
ALTER TABLE ticket DROP COLUMN agent_runtime;
