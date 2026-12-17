import type { EngineService, OutputBus } from '../contracts.js';
import type { Db } from '../main.js';

// Timeout sweep (M1-T04b; 10-contracts §Engine `timer.fired`). Finds sessions whose
// `state_deadline` has passed and feeds `timer.fired {state, deadline}` through the engine;
// apply ignores it (`stale_timer`) if the session moved on meanwhile.
// ADR-0037 P1 (T6): the same for `watch_deadline` (a watched human / event state's next check),
// fed as `watch.fired`. A merge or push on the same repo sets it to now (watch-nudge.ts), so the
// next tick checks the watch at once.
// ADR-0041: open input requests whose `default_at` passed, fed as `default.fired`: conductor
// delivers the agent's recommended answer (the wrapper closes the request, answered_by system).
// ADR-0050: paused sessions whose usage-limit pause has a `resume_at` that passed (the pause mark
// in `context.__paused`), fed as `pause.elapsed`: the limit window has reset, so they go back to work.

export const SWEEP_BATCH = 100;

export interface SweepDeps {
  db: Db;
  engine: EngineService;
  now: () => Date;
  /** ADR-0041: notes a default answer in the Messages thread (a `debug` chunk). */
  outputBus?: OutputBus;
}

export interface SweepStats {
  fired: number;
  applied: number;
  ignored: number;
  errors: number;
}

type Timer = 'state_deadline' | 'watch_deadline';

export async function sweepOnce(deps: SweepDeps): Promise<SweepStats> {
  const stats: SweepStats = { fired: 0, applied: 0, ignored: 0, errors: 0 };
  await sweepTimers(deps, 'state_deadline', stats);
  await sweepTimers(deps, 'watch_deadline', stats);
  await sweepDefaults(deps, stats);
  await sweepPauses(deps, stats);
  return stats;
}

/** The note a usage-limit resume leaves in the Messages thread (a `debug` chunk). */
export const USAGE_LIMIT_RESUMED_NOTE =
  'Conductor resumed this ticket: the Claude usage limit window has reset.';

/**
 * ADR-0050: the paused sessions whose usage-limit `resume_at` has passed, in the claim's queue
 * order (06 §Queue order): the ticket's hand-set `queue_position` first, then priority (P0, the
 * most urgent, first), then the earliest `resume_at`. When a window resets for many tickets at
 * once, the urgent ones are requeued first, and a batch cut by `limit` leaves the least urgent for
 * the next tick.
 */
export async function duePauses(
  db: Db,
  now: Date,
  limit: number,
): Promise<{ id: string; resume_at: string }[]> {
  const due = await db.query<{ id: string; resume_at: string }>(
    "SELECT s.id, s.context->'__paused'->>'resume_at' AS resume_at " +
      'FROM session s JOIN ticket t ON t.id = s.ticket_id ' +
      "WHERE s.status = 'paused' AND jsonb_typeof(s.context->'__paused'->'resume_at') = 'string' " +
      "AND (s.context->'__paused'->>'resume_at')::timestamptz <= $1 " +
      'ORDER BY t.queue_position ASC NULLS LAST, t.priority ASC, ' +
      "(s.context->'__paused'->>'resume_at')::timestamptz, t.created_at, s.id LIMIT $2",
    [now, limit],
  );
  return due.rows;
}

/**
 * ADR-0050: each usage-limit pause whose `resume_at` has passed, most urgent first (`duePauses`). apply ignores a stale one
 * (`stale_timer`: a human paused it again, or the mark changed); its `resume_at` is then cleared,
 * so it is not fired again.
 */
async function sweepPauses(deps: SweepDeps, stats: SweepStats): Promise<void> {
  for (const row of await duePauses(deps.db, deps.now(), SWEEP_BATCH)) {
    stats.fired++;
    try {
      const res = await deps.engine.applyEvent(row.id, {
        type: 'pause.elapsed',
        resume_at: new Date(row.resume_at).toISOString(),
      });
      if (res.status === 'applied') {
        stats.applied++;
        deps.outputBus?.append(row.id, 'debug', USAGE_LIMIT_RESUMED_NOTE);
        continue;
      }
      stats.ignored++;
      await deps.db.query(
        "UPDATE session SET context = jsonb_set(context, '{__paused,resume_at}', 'null') " +
          "WHERE id = $1 AND context->'__paused'->>'resume_at' = $2",
        [row.id, row.resume_at],
      );
    } catch (err) {
      stats.errors++;
      console.error(`[sweep] pause ${row.id}:`, err instanceof Error ? err.message : err);
    }
  }
}

/**
 * ADR-0041: each open request whose default is due, while its session still waits on a human.
 * apply ignores a stale one (`stale_timer`: the session moved, or a newer visit); its
 * `default_at` is then cleared, so it is not fired again.
 */
async function sweepDefaults(deps: SweepDeps, stats: SweepStats): Promise<void> {
  const due = await deps.db.query<{
    id: string;
    session_id: string;
    workflow_state: string;
    default_at: Date;
    default_answer: string | null;
  }>(
    'SELECT ir.id, ir.session_id, s.workflow_state, ir.default_at, ir.default_answer ' +
      'FROM input_request ir JOIN session s ON s.id = ir.session_id ' +
      'WHERE ir.answer IS NULL AND ir.default_at IS NOT NULL AND ir.default_at <= $1 ' +
      "AND s.workflow_state IS NOT NULL AND s.status = 'needs_input' " +
      'ORDER BY ir.default_at LIMIT $2',
    [deps.now(), SWEEP_BATCH],
  );
  for (const row of due.rows) {
    stats.fired++;
    try {
      const res = await deps.engine.applyEvent(row.session_id, {
        type: 'default.fired',
        state: row.workflow_state,
        deadline: row.default_at.toISOString(),
        input_request_id: row.id,
      });
      if (res.status === 'applied') {
        stats.applied++;
        deps.outputBus?.append(
          row.session_id,
          'debug',
          `Conductor answered for you (no human answer in time): ${row.default_answer ?? ''}`,
        );
        continue;
      }
      stats.ignored++;
      await deps.db.query(
        'UPDATE input_request SET default_at = NULL WHERE id = $1 AND default_at = $2',
        [row.id, row.default_at],
      );
    } catch (err) {
      stats.errors++;
      console.error(`[sweep] default ${row.id}:`, err instanceof Error ? err.message : err);
    }
  }
}

/** One kind of deadline: `state_deadline` → `timer.fired`, `watch_deadline` → `watch.fired`. */
async function sweepTimers(deps: SweepDeps, column: Timer, stats: SweepStats): Promise<void> {
  const due = await deps.db.query<{
    id: string;
    workflow_state: string;
    deadline: Date;
  }>(
    `SELECT id, workflow_state, ${column} AS deadline FROM session ` +
      `WHERE ${column} IS NOT NULL AND ${column} <= $1 AND workflow_state IS NOT NULL ` +
      `AND status NOT IN ('done', 'failed', 'lost') ORDER BY ${column} LIMIT $2`,
    [deps.now(), SWEEP_BATCH],
  );
  for (const row of due.rows) {
    stats.fired++;
    try {
      const deadline = row.deadline.toISOString();
      const res = await deps.engine.applyEvent(row.id, {
        type: column === 'state_deadline' ? 'timer.fired' : 'watch.fired',
        state: row.workflow_state,
        deadline,
      });
      if (res.status === 'applied') {
        stats.applied++;
        continue;
      }
      stats.ignored++;
      // An expired deadline apply won't act on (e.g. the status no longer takes timers) would be
      // re-fired on every tick. Disarm it, guarded so a deadline re-armed meanwhile survives.
      // TD: apply should clear or re-arm the deadline itself whenever it ignores a matching timer.
      await deps.db.query(
        `UPDATE session SET ${column} = NULL ` +
          `WHERE id = $1 AND workflow_state = $2 AND ${column} = $3`,
        [row.id, row.workflow_state, row.deadline],
      );
    } catch (err) {
      stats.errors++;
      console.error(`[sweep] session ${row.id}:`, err instanceof Error ? err.message : err);
    }
  }
}
