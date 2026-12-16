import { z } from 'zod';
import {
  DEFAULT_TICKET_PRIORITY,
  IsoDateTimeSchema,
  TicketPrioritySchema,
  TicketStatusSchema,
  UuidSchema,
} from '../domain.js';
import { DEFAULT_SCHEDULE_TIMEZONE } from '../schedule/cron.js';
import { ROUTINE_WORKFLOW_ID } from '../workflow/routine.js';
import { DurationSchema, parseDuration, TicketKindSchema } from '../workflow/schema.js';

// ADR-0032: recurring tickets. The REST routes (/api/schedules) and the MCP tools
// (list/save/delete/run_schedule_now) share these shapes; 10-contracts §Schedules.

/** How many upcoming runs a ScheduleDto previews. */
export const SCHEDULE_PREVIEW_RUNS = 3;

export const SCHEDULE_NAME_MAX = 100;
export const SCHEDULE_TITLE_MAX = 200;
export const SCHEDULE_BODY_MAX = 20_000;
export const SCHEDULE_MACHINES_MAX = 10;

/** Why the last due run made no ticket. */
export const ScheduleSkipReasonSchema = z.enum([
  'previous_run_open',
  'invalid_schedule',
  /** ADR-0050: the pre-check ran and found nothing to do (exit 0, empty output). */
  'precheck_nothing',
  /** ADR-0050: the pre-check found the same thing the last run that made a ticket was given. */
  'precheck_unchanged',
  /** ADR-0050: the pre-check failed (non-zero exit, timeout, refused…): `last_precheck_error`. */
  'precheck_failed',
  /** ADR-0050: no machine that can run the pre-check was online. */
  'precheck_no_machine',
]);
export type ScheduleSkipReason = z.infer<typeof ScheduleSkipReasonSchema>;

// ADR-0050: schedule pre-checks. A shell command the daemon runs on one of the schedule's
// machines when a run is due, with no model call. Exit 0 with empty output: nothing to do, no
// ticket. Exit 0 with output: a ticket, with the output in its body. Anything else: failed.

/** Cap on the pre-check's output (findings) the daemon returns. */
export const PRECHECK_OUTPUT_MAX = 16 * 1024;
/** Cap on `precheck.timeout`. */
export const PRECHECK_TIMEOUT_MAX_MS = 120_000;
export const PRECHECK_DEFAULT_TIMEOUT = '60s';
export const PRECHECK_CMD_MAX = 4_000;
/** After this many failed pre-checks in a row, the due run fires as a normal ticket. */
export const PRECHECK_FAIL_OPEN_AFTER = 3;
/** Cap on `last_precheck_error`. */
export const PRECHECK_ERROR_MAX = 500;

export const PrecheckSchema = z.strictObject({
  /** Run with `sh -c` in an empty private directory on the machine. */
  cmd: z.string().trim().min(1).max(PRECHECK_CMD_MAX),
  timeout: DurationSchema.refine(
    (d) => {
      try {
        return parseDuration(d) <= PRECHECK_TIMEOUT_MAX_MS;
      } catch {
        return false;
      }
    },
    { message: `at most ${PRECHECK_TIMEOUT_MAX_MS / 1000}s` },
  ).default(PRECHECK_DEFAULT_TIMEOUT),
  /** Skip a run whose findings equal those of the last run that made a ticket. */
  dedupe: z.boolean().default(true),
});
export type Precheck = z.infer<typeof PrecheckSchema>;
export type PrecheckInput = z.input<typeof PrecheckSchema>;

/** Warnings on a save: the template can't run anywhere yet (it is saved anyway). */
export const ScheduleWarningSchema = z.enum([
  'no_machine_has_repo',
  'machine_lacks_repo',
  'pinned_machine_revoked',
]);
export type ScheduleWarning = z.infer<typeof ScheduleWarningSchema>;

export const ScheduleDtoSchema = z.object({
  id: UuidSchema,
  name: z.string(),
  cron: z.string(),
  timezone: z.string(),
  enabled: z.boolean(),
  title: z.string(),
  body: z.string(),
  repo: z.string(),
  workflow_id: z.string(),
  kind: TicketKindSchema,
  priority: z.number().int(),
  required_tags: z.array(z.string()),
  /** Machine ids each run is pinned to (`ticket.repo_allow_machines`); null = any machine. */
  machine_ids: z.array(z.string()).nullable(),
  /** The model each run's agent starts on (`ticket.model`); null = the default. */
  model: z.string().nullable(),
  /** null while disabled. */
  next_run_at: IsoDateTimeSchema.nullable(),
  /** The next SCHEDULE_PREVIEW_RUNS run times ([] while disabled). */
  next_runs: z.array(IsoDateTimeSchema),
  last_run_at: IsoDateTimeSchema.nullable(),
  /** The ticket of the last run, as it is now; null = never ran (or the ticket is gone). */
  last_ticket: z.object({ id: UuidSchema, status: TicketStatusSchema }).nullable(),
  last_skipped_at: IsoDateTimeSchema.nullable(),
  last_skip_reason: ScheduleSkipReasonSchema.nullable(),
  /** ADR-0050: the deterministic check run before each due run; null = none (fires as always). */
  precheck: PrecheckSchema.nullable(),
  /** When the last pre-check finished (any outcome). */
  last_precheck_at: IsoDateTimeSchema.nullable(),
  /** The last failed pre-check's error; null after a pre-check that worked. */
  last_precheck_error: z.string().nullable(),
  /** Failed pre-checks in a row (PRECHECK_FAIL_OPEN_AFTER fires the run anyway). */
  precheck_failures: z.number().int().nonnegative(),
  /** Present when something keeps the runs from being claimed; absent ≡ none. */
  warnings: z.array(ScheduleWarningSchema).optional(),
  created_by: z.string().nullable(),
  created_at: IsoDateTimeSchema,
  /** PATCH's `expected_updated_at`. */
  updated_at: IsoDateTimeSchema,
});
export type ScheduleDto = z.infer<typeof ScheduleDtoSchema>;

export const ScheduleListResponseSchema = z.object({ schedules: z.array(ScheduleDtoSchema) });
export type ScheduleListResponse = z.infer<typeof ScheduleListResponseSchema>;

const nameField = z.string().trim().min(1).max(SCHEDULE_NAME_MAX);
const machinesField = z
  .array(z.string().trim().min(1).max(200))
  .max(SCHEDULE_MACHINES_MAX)
  .nullable()
  .describe('Machine ids or names; null / [] = any machine');

export const SCHEDULE_MODEL_MAX = 100;
/** Model names the schedule editor suggests; any model id the Claude CLI takes is accepted. */
export const SCHEDULE_MODEL_SUGGESTIONS = ['haiku', 'sonnet', 'opus'] as const;

const modelField = z
  .string()
  .trim()
  .min(1)
  .max(SCHEDULE_MODEL_MAX)
  .nullable()
  .describe(
    "Claude model each run's agent starts on (haiku, sonnet, opus or a full id); null = the default",
  );

/** POST /api/schedules → 201 ScheduleDto. */
export const CreateScheduleRequestSchema = z.object({
  name: nameField,
  cron: z.string().trim().min(1).max(100),
  timezone: z.string().trim().min(1).max(100).default(DEFAULT_SCHEDULE_TIMEZONE),
  enabled: z.boolean().default(true),
  title: z.string().trim().min(1).max(SCHEDULE_TITLE_MAX),
  body: z.string().max(SCHEDULE_BODY_MAX).default(''),
  repo: z.string().trim().min(1).max(200),
  workflow_id: z.string().min(1).max(100).default(ROUTINE_WORKFLOW_ID),
  kind: TicketKindSchema,
  priority: TicketPrioritySchema.default(DEFAULT_TICKET_PRIORITY),
  required_tags: z.array(z.string().min(1).max(100)).max(20).default([]),
  machines: machinesField.default(null),
  precheck: PrecheckSchema.nullable().default(null),
  model: modelField.default(null),
});
export type CreateScheduleRequest = z.input<typeof CreateScheduleRequestSchema>;

/** PATCH /api/schedules/:id → ScheduleDto. Every field optional; `expected_updated_at` guards. */
export const UpdateScheduleRequestSchema = z.object({
  expected_updated_at: IsoDateTimeSchema.optional(),
  name: nameField.optional(),
  cron: z.string().trim().min(1).max(100).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
  title: z.string().trim().min(1).max(SCHEDULE_TITLE_MAX).optional(),
  body: z.string().max(SCHEDULE_BODY_MAX).optional(),
  repo: z.string().trim().min(1).max(200).optional(),
  workflow_id: z.string().min(1).max(100).optional(),
  kind: TicketKindSchema.optional(),
  priority: TicketPrioritySchema.optional(),
  required_tags: z.array(z.string().min(1).max(100)).max(20).optional(),
  machines: machinesField.optional(),
  /** null removes the pre-check. */
  precheck: PrecheckSchema.nullable().optional(),
  model: modelField.optional(),
});
export type UpdateScheduleRequest = z.input<typeof UpdateScheduleRequestSchema>;

/** POST /api/schedules/:id/run `{force?}` → 201 RunScheduleResponse. */
export const RunScheduleRequestSchema = z.object({ force: z.boolean().default(false) });

export const RunScheduleResponseSchema = z.object({
  ticket_id: UuidSchema,
  schedule: ScheduleDtoSchema,
});
export type RunScheduleResponse = z.infer<typeof RunScheduleResponseSchema>;
