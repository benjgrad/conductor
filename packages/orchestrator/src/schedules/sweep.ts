import { validateSchedule } from '@conductor/shared';
import type { BoardBus } from '../contracts.js';
import { withTransaction } from '../db/index.js';
import type { TicketScheduleRow } from '../db/types.js';
import type { Db } from '../main.js';
import { fireSchedule, previousRunOpen, type FireResult } from './fire.js';
import {
  expirePrechecks,
  openPrecheck,
  pickPrecheckMachine,
  precheckOf,
  recordPrecheckFailure,
  sendPrecheck,
} from './precheck.js';

// ADR-0032: the schedule sweep. Every due, enabled schedule fires once per pass, each in its own
// transaction (one bad row never rolls back the others), locked FOR UPDATE SKIP LOCKED so two
// sweeps (or a second replica) never fire the same run twice.

export const SCHEDULE_SWEEP_BATCH = 50;

/** How often the orchestrator's schedule loop runs: cron has minute precision. */
export const SCHEDULE_SWEEP_INTERVAL_MS = 30_000;

export interface ScheduleSweepDeps {
  db: Db;
  boardBus: BoardBus;
  now: () => Date;
}

export interface ScheduleSweepStats {
  due: number;
  created: number;
  skipped: number;
  /** Already had its ticket, or another sweep took it. */
  duplicate: number;
  /** Disabled because its cron or timezone no longer parses. */
  disabled: number;
  /** ADR-0050: pre-checks sent to a machine (the run is decided by its result). */
  prechecks: number;
  /** ADR-0050: due runs still waiting on a pre-check sent earlier. */
  waiting: number;
  /** ADR-0050: pre-checks failed because no machine answered in time. */
  expired: number;
  errors: number;
}

type Fired =
  | FireResult
  | { outcome: { status: 'gone' | 'disabled' | 'precheck_sent' | 'waiting' }; events: [] };

export async function sweepSchedulesOnce(deps: ScheduleSweepDeps): Promise<ScheduleSweepStats> {
  const stats: ScheduleSweepStats = {
    due: 0,
    created: 0,
    skipped: 0,
    duplicate: 0,
    disabled: 0,
    prechecks: 0,
    waiting: 0,
    expired: 0,
    errors: 0,
  };
  const now = deps.now();
  try {
    stats.expired = (await expirePrechecks(deps.db, deps.boardBus, now)).expired;
  } catch (err) {
    stats.errors++;
    console.error('[schedules] pre-check expiry:', err instanceof Error ? err.message : err);
  }
  const due = await deps.db.query<{ id: string }>(
    'SELECT id FROM ticket_schedule WHERE enabled AND next_run_at <= $1 ' +
      'ORDER BY next_run_at LIMIT $2',
    [now, SCHEDULE_SWEEP_BATCH],
  );
  for (const { id } of due.rows) {
    stats.due++;
    try {
      const res = await withTransaction(deps.db, async (tx): Promise<Fired> => {
        const r = await tx.query<TicketScheduleRow>(
          'SELECT * FROM ticket_schedule WHERE id = $1 AND enabled AND next_run_at <= $2 ' +
            'FOR UPDATE SKIP LOCKED',
          [id, now],
        );
        const row = r.rows[0];
        if (row === undefined) return { outcome: { status: 'gone' }, events: [] };
        const invalid = validateSchedule(row.cron, row.timezone, now);
        if (invalid !== null && invalid.code !== 'schedule_too_frequent') {
          // Never re-fired on every tick: off until a person fixes it.
          await tx.query(
            'UPDATE ticket_schedule SET enabled = false, next_run_at = NULL, ' +
              "last_skipped_at = $2, last_skip_reason = 'invalid_schedule' WHERE id = $1",
            [row.id, now],
          );
          console.error(`[schedules] ${row.id} disabled: ${invalid.message}`);
          return { outcome: { status: 'disabled' }, events: [] };
        }
        const scheduledFor = row.next_run_at!;
        // ADR-0050: a pre-check decides the run, unless the run would be skipped anyway.
        const pc = precheckOf(row);
        if (pc !== null && !(await previousRunOpen(tx, row))) {
          if (await openPrecheck(tx, row.id)) return { outcome: { status: 'waiting' }, events: [] };
          const machine = await pickPrecheckMachine(tx, row);
          if (machine === null) {
            return recordPrecheckFailure(
              tx,
              row,
              scheduledFor,
              now,
              'precheck_no_machine',
              'no online machine can run pre-checks (needs a daemon with precheck_job)',
            );
          }
          const sent = await sendPrecheck(tx, row, pc, machine, scheduledFor, now);
          return { outcome: { status: sent ? 'precheck_sent' : 'waiting' }, events: [] };
        }
        return fireSchedule(tx, row, scheduledFor, now, { manual: false });
      });
      for (const ev of res.events) deps.boardBus.publish(ev);
      switch (res.outcome.status) {
        case 'created':
          stats.created++;
          break;
        case 'skipped':
          stats.skipped++;
          break;
        case 'disabled':
          stats.disabled++;
          break;
        case 'precheck_sent':
          stats.prechecks++;
          break;
        case 'waiting':
          stats.waiting++;
          break;
        default:
          stats.duplicate++;
      }
    } catch (err) {
      stats.errors++;
      console.error(`[schedules] ${id}:`, err instanceof Error ? err.message : err);
    }
  }
  return stats;
}
