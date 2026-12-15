-- ADR-0032 amendment: a schedule can name the Claude model its runs start on (e.g. a cheaper one
-- for short sweeps). Each run's ticket copies it, so a resumed or answered session keeps it; the
-- engine passes it as `start_session.model` for the ticket's agent states. Additive: two nullable
-- columns, no default, so existing schedules and tickets keep the default model.

-- Up Migration

ALTER TABLE ticket_schedule ADD COLUMN model text NULL
  CHECK (model IS NULL OR length(model) BETWEEN 1 AND 100);
ALTER TABLE ticket ADD COLUMN model text NULL
  CHECK (model IS NULL OR length(model) BETWEEN 1 AND 100);

-- Down Migration

ALTER TABLE ticket DROP COLUMN model;
ALTER TABLE ticket_schedule DROP COLUMN model;
