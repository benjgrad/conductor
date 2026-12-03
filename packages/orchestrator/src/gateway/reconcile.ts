import type { SessionStatus } from '@conductor/shared';
import type { EngineService } from '../contracts.js';
import type { Db } from '../main.js';
import { SLOT_SESSION_SQL } from './claim.js';

// Reconnect reconciliation (10-contracts §Lost machines, `daemon_restarted`). A daemon that
// restarted (a crash, Ctrl-C, taskkill) comes back with none of its old processes, while the
// orchestrator still has their sessions `assigned` / `running` (or parked with a live process).
// Those rows held the machine's slots forever and their tickets stayed "Conductor is checking".
//
// The first heartbeat after `register` is the daemon's full live list (every session with a live
// or starting agent, or a command, parked agents included), and it is safe to compare against:
// the daemon sends it right after replaying its event buffer and before it can ack any command
// the register re-sends, and the gateway handles one connection's frames in order. So every
// replayed event has been applied, and every command the daemon hasn't acked yet is still
// `pending` / `sent` in the outbox: such a session isn't lost (the daemon will receive it).

export interface ReconcileScope {
  machineId: string;
  accountId: string;
  /** The display name for the question (`machine.name`, else the hostname). */
  machineName: string;
}

export interface ReconciledSession {
  sessionId: string;
  before: SessionStatus;
  /** The status after `machine.lost`, or null when it was ignored or failed. */
  after: SessionStatus | null;
}

/**
 * The machine's sessions that hold a slot (SLOT_SESSION_SQL) but that the daemon's heartbeat
 * doesn't list and that have no undelivered command: each gets `machine.lost {reason:
 * 'daemon_restarted'}`, in its own transaction (apply decides: a gate step's checks are re-run,
 * other work parks for a human, a parked process is marked gone). A failure on one session is
 * logged and the rest go on.
 */
export async function reconcileOnReconnect(
  db: Db,
  engine: EngineService,
  scope: ReconcileScope,
  listedSessionIds: readonly string[],
  log: (msg: string) => void,
): Promise<ReconciledSession[]> {
  const candidates = await db.query<{ id: string; status: SessionStatus }>(
    `SELECT s.id, s.status FROM session s
      WHERE s.machine_id = $1 AND s.account_id = $2
        AND ${SLOT_SESSION_SQL}
        AND NOT (s.id = ANY($3::uuid[]))
        -- A command still to be delivered (the register re-sends them): not lost yet. Connector
        -- rows count too (they run in the orchestrator); push rows (user:) don't.
        AND NOT EXISTS (SELECT 1 FROM outbox o
                         WHERE o.session_id = s.id AND o.status IN ('pending', 'sent')
                           AND o.target NOT LIKE 'user:%')
      ORDER BY s.created_at, s.id`,
    [scope.machineId, scope.accountId, [...listedSessionIds]],
  );
  const out: ReconciledSession[] = [];
  for (const c of candidates.rows) {
    try {
      const res = await engine.applyEvent(c.id, {
        type: 'machine.lost',
        machine_id: scope.machineId,
        reason: 'daemon_restarted',
        machine_name: scope.machineName,
      });
      const after = res.status === 'applied' ? res.snapshot.status : null;
      const outcome =
        res.status === 'applied' ? res.snapshot.status : `${res.status} ${res.reason}`;
      log(
        `${scope.machineName}: session ${c.id} ${c.status} → ${outcome} ` +
          '(the daemon restarted without its process)',
      );
      out.push({ sessionId: c.id, before: c.status, after });
    } catch (err) {
      log(`${scope.machineName}: session ${c.id}: machine.lost failed: ${String(err)}`);
      out.push({ sessionId: c.id, before: c.status, after: null });
    }
  }
  return out;
}
