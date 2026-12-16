-- ADR-0050: a machine whose Claude account hit a usage limit (a time window) is given no work until
-- the window has reset. Set by the engine wrapper when an `agent.usage_limited` pauses a session on
-- it (only ever moved later); the claim skips the machine while it is in the future. Additive.

-- Up Migration

ALTER TABLE machine ADD COLUMN usage_limited_until timestamptz NULL;

-- Down Migration

ALTER TABLE machine DROP COLUMN usage_limited_until;
