import { createHash, randomUUID } from 'node:crypto';
import {
  DAEMON_FEATURE_PRECHECK_JOB,
  PRECHECK_ERROR_MAX,
  PRECHECK_FAIL_OPEN_AFTER,
  PrecheckJobPayloadSchema,
  PrecheckSchema,
  parseDuration,
  type BoardSseEvent,
  type Precheck,
  type PrecheckResultPayload,
} from '@conductor/shared';
import type { BoardBus, Queryable } from '../contracts.js';
import { withTransaction } from '../db/index.js';
import type { SchedulePrecheckRow, TicketScheduleRow } from '../db/types.js';
import { SCRUBBED_PAYLOAD_SQL } from '../engine/outbox.js';
import type { Db } from '../main.js';
import { fireSchedule, nextAfter, type FireResult } from './fire.js';

// ADR-0050: schedule pre-checks. A due schedule with a `precheck` sends its command to one
// machine as a ticketless `precheck_job` (no model call); the run fires only when the command
// prints something to act on. The pre-check never blocks a schedule for long: a run whose
// pre-check fails PRECHECK_FAIL_OPEN_AFTER times in a row fires anyway, with a note.

/** How long past its own timeout an unanswered pre-check is given before it counts as failed. */
export const PRECHECK_EXPIRY_GRACE_MS = 60_000;
/** Finished pre-check rows are kept this long (debugging), then deleted. */
export const PRECHECK_RETENTION_DAYS = 7;

const DAY_MS = 86_400_000;

const clip = (s: string, n = PRECHECK_ERROR_MAX) => (s.length <= n ? s : s.slice(0, n - 1) + '…');

/** The schedule's pre-check, or null (none, or a stored value that no longer parses). */
export function precheckOf(row: Pick<TicketScheduleRow, 'precheck'>): Precheck | null {
  if (row.precheck === null || row.precheck === undefined) return null;
  const p = PrecheckSchema.safeParse(row.precheck);
  return p.success ? p.data : null;
}

/** Hash of a pre-check's findings, for `dedupe` (trailing whitespace is not a change). */
export function findingsHash(stdout: string): string {
  return createHash('sha256').update(stdout.trimEnd()).digest('hex');
}

export type PrecheckDecision =
  | { kind: 'nothing' }
  | { kind: 'unchanged'; hash: string }
  | { kind: 'work'; findings: string; hash: string }
  | { kind: 'failed'; error: string };

/**
 * What a pre-check's result means for its run (pure). Exit 0 with only whitespace: nothing to
 * do. Exit 0 with output: work, unless `dedupe` and it is the output that made the last ticket.
 * Anything else (non-zero exit, timeout, spawn failure, too much output): failed.
 */
export function decidePrecheck(
  payload: PrecheckResultPayload,
  dedupe: boolean,
  handledHash: string | null,
): PrecheckDecision {
  if ('error' in payload) {
    return {
      kind: 'failed',
      error: clip(payload.detail ? `${payload.error}: ${payload.detail}` : payload.error),
    };
  }
  if (payload.exit_code !== 0) {
    const tail = payload.stderr_tail?.trim();
    return {
      kind: 'failed',
      error: clip(`exit ${payload.exit_code}${tail ? `: ${tail}` : ''}`),
    };
  }
  if (payload.stdout.trim() === '') return { kind: 'nothing' };
  const hash = findingsHash(payload.stdout);
  if (dedupe && hash === handledHash) return { kind: 'unchanged', hash };
  return { kind: 'work', findings: payload.stdout, hash };
}

/**
 * The machine a schedule's pre-check runs on: online, not revoked, advertising `precheck_job`,
 * and one of the schedule's `machine_ids` when it names any. Least loaded first: no open
 * pre-check, then fewest running sessions.
 */
export async function pickPrecheckMachine(
  tx: Queryable,
  row: TicketScheduleRow,
): Promise<string | null> {
  const r = await tx.query<{ id: string }>(
    `SELECT m.id FROM machine m
      WHERE m.account_id = $1 AND m.status = 'online' AND m.revoked_at IS NULL
        AND $2 = ANY (m.features)
        AND ($3::text[] IS NULL OR m.id = ANY ($3::text[]))
      ORDER BY (SELECT count(*) FROM schedule_precheck p
                 WHERE p.machine_id = m.id AND p.status IN ('queued', 'sent')),
               (SELECT count(*) FROM session s
                 WHERE s.machine_id = m.id AND s.status IN ('assigned', 'running', 'needs_input', 'waiting_external')),
               m.id
      LIMIT 1`,
    [row.account_id, DAEMON_FEATURE_PRECHECK_JOB, row.machine_ids],
  );
  return r.rows[0]?.id ?? null;
}

/** Whether the schedule has a pre-check on a machine that has not answered yet. */
export async function openPrecheck(tx: Queryable, scheduleId: string): Promise<boolean> {
  const r = await tx.query(
    "SELECT 1 FROM schedule_precheck WHERE schedule_id = $1 AND status IN ('queued', 'sent')",
    [scheduleId],
  );
  return r.rows.length > 0;
}

/**
 * Send the pre-check of `row` (locked by the caller) for the run at `scheduledFor` to `machineId`:
 * a schedule_precheck row and its machine-level `precheck_job` outbox row, in the caller's
 * transaction. The run's `next_run_at` stays put until the result decides the run.
 */
export async function sendPrecheck(
  tx: Queryable,
  row: TicketScheduleRow,
  pc: Precheck,
  machineId: string,
  scheduledFor: Date,
  now: Date,
): Promise<boolean> {
  const jobId = randomUUID();
  const commandId = randomUUID();
  const timeoutMs = parseDuration(pc.timeout);
  const ins = await tx.query(
    `INSERT INTO schedule_precheck (id, account_id, schedule_id, scheduled_for, machine_id,
                                    command_id, timeout_ms, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (schedule_id) WHERE status IN ('queued', 'sent') DO NOTHING`,
    [jobId, row.account_id, row.id, scheduledFor, machineId, commandId, timeoutMs, now],
  );
  if (ins.rowCount !== 1) return false;
  const payload = PrecheckJobPayloadSchema.parse({
    command_id: commandId,
    job_id: jobId,
    cmd: pc.cmd,
    timeout_ms: timeoutMs,
    env: {
      CONDUCTOR_SCHEDULE_ID: row.id,
      CONDUCTOR_SCHEDULED_FOR: scheduledFor.toISOString(),
      ...(row.last_run_at !== null ? { CONDUCTOR_LAST_RUN_AT: row.last_run_at.toISOString() } : {}),
    },
  });
  // Machine-level: no session_id, so neither the fencing check nor the engine ever sees it.
  await tx.query(
    `INSERT INTO outbox (command_id, target, kind, session_id, payload, idempotency_key,
                         account_id, next_attempt_at, created_at)
     VALUES ($1, $2, 'precheck_job', NULL, $3::jsonb, $4, $5, $6, $6)`,
    [
      commandId,
      `machine:${machineId}`,
      JSON.stringify(payload),
      `precheck:${jobId}`,
      row.account_id,
      now,
    ],
  );
  return true;
}

/**
 * A pre-check that failed (or found no machine) for the run at `scheduledFor` of `row` (locked).
 * Below PRECHECK_FAIL_OPEN_AFTER failures in a row the run is skipped with `reason`; at it, the
 * run fires without the pre-check, with a note in its body, so a broken pre-check never silently
 * stops a schedule. The count resets only when a pre-check works.
 */
export async function recordPrecheckFailure(
  tx: Queryable,
  row: TicketScheduleRow,
  scheduledFor: Date,
  now: Date,
  reason: 'precheck_failed' | 'precheck_no_machine',
  error: string,
): Promise<FireResult> {
  const failures = row.precheck_failures + 1;
  const msg = clip(error);
  if (failures >= PRECHECK_FAIL_OPEN_AFTER) {
    await tx.query(
      'UPDATE ticket_schedule SET precheck_failures = $2, last_precheck_at = $3, ' +
        'last_precheck_error = $4 WHERE id = $1',
      [row.id, failures, now, msg],
    );
    return fireSchedule(tx, { ...row, precheck_failures: failures }, scheduledFor, now, {
      manual: false,
      failureNote:
        `the pre-check failed ${failures} times in a row (last: ${msg}), so this run started ` +
        'without it. Check whether there is anything to do, and fix the pre-check.',
    });
  }
  await tx.query(
    'UPDATE ticket_schedule SET precheck_failures = $2, last_precheck_at = $3, ' +
      'last_precheck_error = $4, last_skipped_at = $3, last_skip_reason = $5, next_run_at = $6 ' +
      'WHERE id = $1',
    [row.id, failures, now, msg, reason, nextAfter(row, now)],
  );
  return { outcome: { status: 'skipped', reason }, events: [] };
}

/** Lock a pre-check's schedule, if it is still enabled with a pre-check. */
async function lockSchedule(
  tx: Queryable,
  scheduleId: string,
): Promise<{ row: TicketScheduleRow; pc: Precheck } | null> {
  const s = await tx.query<TicketScheduleRow>(
    'SELECT * FROM ticket_schedule WHERE id = $1 FOR UPDATE',
    [scheduleId],
  );
  const row = s.rows[0];
  if (!row || !row.enabled) return null;
  const pc = precheckOf(row);
  return pc === null ? null : { row, pc };
}

/**
 * A pre-check row that ended without a result (refused, ack timeout, expired): mark it failed
 * and count the failure against its run. The schedule row is locked first.
 */
async function failOpenRow(
  tx: Queryable,
  p: Pick<SchedulePrecheckRow, 'id' | 'schedule_id' | 'scheduled_for'>,
  error: string,
  now: Date,
): Promise<BoardSseEvent[]> {
  const sch = await lockSchedule(tx, p.schedule_id);
  const u = await tx.query(
    `UPDATE schedule_precheck SET status = 'failed', error = $2, finished_at = $3
      WHERE id = $1 AND status IN ('queued', 'sent')`,
    [p.id, clip(error), now],
  );
  if (u.rowCount !== 1 || sch === null) return [];
  const res = await recordPrecheckFailure(
    tx,
    sch.row,
    p.scheduled_for,
    now,
    'precheck_failed',
    error,
  );
  return res.events;
}

/** A command_ack for a `precheck_job` row (gateway, in the ack's transaction). */
export async function onPrecheckAck(
  tx: Queryable,
  commandId: string,
  accepted: boolean,
  reason: string | null,
  now: Date,
): Promise<BoardSseEvent[]> {
  if (accepted) {
    await tx.query(
      "UPDATE schedule_precheck SET status = 'sent' WHERE command_id = $1 AND status = 'queued'",
      [commandId],
    );
    return [];
  }
  const p = await tx.query<SchedulePrecheckRow>(
    "SELECT * FROM schedule_precheck WHERE command_id = $1 AND status IN ('queued', 'sent')",
    [commandId],
  );
  const row = p.rows[0];
  return row ? failOpenRow(tx, row, `refused: ${reason ?? 'refused'}`, now) : [];
}

/** The dispatcher's ack timeout for a `precheck_job` row (in its transaction). */
export async function onPrecheckAckTimeout(
  tx: Queryable,
  commandId: string,
  now: Date,
): Promise<BoardSseEvent[]> {
  const p = await tx.query<SchedulePrecheckRow>(
    "SELECT * FROM schedule_precheck WHERE command_id = $1 AND status IN ('queued', 'sent')",
    [commandId],
  );
  const row = p.rows[0];
  return row ? failOpenRow(tx, row, 'ack_timeout: the machine never took the pre-check', now) : [];
}

export type PrecheckResultOutcome =
  | 'duplicate'
  | 'unknown'
  /** The schedule was disabled, deleted or lost its pre-check meanwhile: nothing fired. */
  | 'dropped'
  | 'nothing'
  | 'unchanged'
  | 'fired'
  | 'skipped'
  | 'failed';

export interface PrecheckResultDeps {
  db: Db;
  boardBus: BoardBus;
  now: () => Date;
}

/**
 * A `precheck_result` (durable: deduped on the machine's `last_seq`, like `assistant_result`).
 * Accepted only from the machine the pre-check was sent to; decides its run.
 */
export async function handlePrecheckResult(
  deps: PrecheckResultDeps,
  scope: { machineId: string; accountId: string },
  seq: number,
  payload: PrecheckResultPayload,
): Promise<PrecheckResultOutcome> {
  const now = deps.now();
  const res = await withTransaction(
    deps.db,
    async (tx): Promise<{ outcome: PrecheckResultOutcome; events: BoardSseEvent[] }> => {
      const fresh = await tx.query(
        `UPDATE machine SET last_seq = $2
          WHERE id = $1 AND account_id = $3 AND revoked_at IS NULL
            AND (last_seq IS NULL OR last_seq < $2)`,
        [scope.machineId, seq, scope.accountId],
      );
      if (fresh.rowCount === 0) return { outcome: 'duplicate', events: [] };
      const found = await tx.query<SchedulePrecheckRow>(
        `SELECT * FROM schedule_precheck
          WHERE id = $1 AND command_id = $2 AND machine_id = $3 AND account_id = $4
            AND status IN ('queued', 'sent')`,
        [payload.job_id, payload.command_id, scope.machineId, scope.accountId],
      );
      const p = found.rows[0];
      if (!p) return { outcome: 'unknown', events: [] };
      // The result implies the command arrived, even if its ack was lost. Lock order: outbox,
      // then schedule (as the dispatcher's ack timeout and the gateway's ack do).
      await tx.query(
        `UPDATE outbox SET status = 'acked', payload = ${SCRUBBED_PAYLOAD_SQL}
          WHERE command_id = $1 AND status IN ('pending', 'sent')`,
        [payload.command_id],
      );
      const sch = await lockSchedule(tx, p.schedule_id);
      const decision = decidePrecheck(
        payload,
        sch?.pc.dedupe ?? true,
        sch?.row.precheck_handled_hash ?? null,
      );
      const u = await tx.query(
        `UPDATE schedule_precheck SET status = $2, exit_code = $3, error = $4, finished_at = $5
          WHERE id = $1 AND status IN ('queued', 'sent')`,
        [
          p.id,
          decision.kind === 'failed' ? 'failed' : 'done',
          'exit_code' in payload ? payload.exit_code : null,
          decision.kind === 'failed' ? decision.error : null,
          now,
        ],
      );
      if (u.rowCount !== 1) return { outcome: 'unknown', events: [] };
      if (sch === null) return { outcome: 'dropped', events: [] };
      const { row } = sch;
      switch (decision.kind) {
        case 'failed': {
          const r = await recordPrecheckFailure(
            tx,
            row,
            p.scheduled_for,
            now,
            'precheck_failed',
            decision.error,
          );
          return { outcome: r.outcome.status === 'created' ? 'fired' : 'failed', events: r.events };
        }
        case 'nothing':
        case 'unchanged':
          // Nothing found clears the hash: the same findings coming back later are new again.
          await tx.query(
            'UPDATE ticket_schedule SET precheck_failures = 0, last_precheck_at = $2, ' +
              'last_precheck_error = NULL, last_skipped_at = $2, last_skip_reason = $3, ' +
              'next_run_at = $4, precheck_handled_hash = $5 WHERE id = $1',
            [
              row.id,
              now,
              decision.kind === 'nothing' ? 'precheck_nothing' : 'precheck_unchanged',
              nextAfter(row, now),
              decision.kind === 'nothing' ? null : decision.hash,
            ],
          );
          return { outcome: decision.kind, events: [] };
        case 'work': {
          await tx.query(
            'UPDATE ticket_schedule SET precheck_failures = 0, last_precheck_at = $2, ' +
              'last_precheck_error = NULL WHERE id = $1',
            [row.id, now],
          );
          const r = await fireSchedule(tx, row, p.scheduled_for, now, {
            manual: false,
            findings: decision.findings,
          });
          if (r.outcome.status === 'created') {
            await tx.query('UPDATE ticket_schedule SET precheck_handled_hash = $2 WHERE id = $1', [
              row.id,
              decision.hash,
            ]);
            return { outcome: 'fired', events: r.events };
          }
          return { outcome: 'skipped', events: r.events };
        }
      }
    },
  );
  for (const ev of res.events) deps.boardBus.publish(ev);
  return res.outcome;
}

export interface PrecheckSweepStats {
  expired: number;
  deleted: number;
}

/**
 * Fail pre-checks a machine never answered (their timeout plus PRECHECK_EXPIRY_GRACE_MS: the
 * machine went away mid-run), each counted against its run, and delete finished rows past
 * PRECHECK_RETENTION_DAYS. Run by the schedule sweep before it fires anything.
 */
export async function expirePrechecks(
  db: Db,
  boardBus: BoardBus,
  now: Date,
): Promise<PrecheckSweepStats> {
  const stale = await db.query<SchedulePrecheckRow>(
    `SELECT * FROM schedule_precheck
      WHERE status IN ('queued', 'sent')
        AND created_at + make_interval(secs => (timeout_ms + $2) / 1000.0) < $1`,
    [now, PRECHECK_EXPIRY_GRACE_MS],
  );
  let expired = 0;
  for (const p of stale.rows) {
    const events = await withTransaction(db, async (tx) => {
      await tx.query(
        `UPDATE outbox SET status = 'failed', last_error = 'expired', payload = ${SCRUBBED_PAYLOAD_SQL}
          WHERE command_id = $1 AND status IN ('pending', 'sent')`,
        [p.command_id],
      );
      return failOpenRow(tx, p, 'expired: the machine never answered', now);
    });
    expired++;
    for (const ev of events) boardBus.publish(ev);
  }
  const del = await db.query(
    "DELETE FROM schedule_precheck WHERE created_at < $1 AND status NOT IN ('queued', 'sent')",
    [new Date(now.getTime() - PRECHECK_RETENTION_DAYS * DAY_MS)],
  );
  return { expired, deleted: del.rowCount ?? 0 };
}
