-- ADR-0047: user-level agent memories (02-data-model §user_memory). An agent's `save_memory`
-- (a state with the `memory` tool alias) stores one entry here for the session's account; every
-- later agent `start_session` of that account carries them in its prompt. Accounts are personal
-- (U-051), so the account is the user. The same name again replaces the entry. At most
-- MEMORIES_PER_ACCOUNT_MAX rows per account (checked by the route, not here).
-- Additive: no existing table changes. Row type in packages/orchestrator/src/db/types.ts.

-- Up Migration

CREATE TABLE user_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES account (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 8192),
  -- No FK: a memory outlives the ticket whose agent saved it.
  source_ticket_id uuid,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, name)
);
CREATE INDEX user_memory_account_updated_idx ON user_memory (account_id, updated_at DESC);

-- Down Migration

DROP TABLE user_memory;
