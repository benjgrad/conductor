import type { TicketStatus, WorktreeStatusPayload } from '@conductor/shared';
import type { Db } from '../main.js';

// 07 §Worktree cleanup: the answer to a daemon's `worktree_status_request`. Read-only.

/** A session's status for the cleanup pass; scoped to `accountId`, unknown ids are left out. */
export async function worktreeStatus(
  db: Db,
  accountId: string,
  sessionIds: readonly string[],
): Promise<WorktreeStatusPayload['sessions']> {
  if (sessionIds.length === 0) return [];
  const r = await db.query<{ id: string; status: TicketStatus; active: boolean }>(
    `SELECT s.id, t.status,
            EXISTS (SELECT 1 FROM session s2
                     WHERE s2.ticket_id = t.id
                       AND s2.status NOT IN ('done', 'failed', 'lost')) AS active
       FROM session s
       JOIN ticket t ON t.id = s.ticket_id
      WHERE s.id = ANY($1::uuid[]) AND t.account_id = $2`,
    [sessionIds, accountId],
  );
  return r.rows.map((row) => ({
    session_id: row.id,
    ticket_status: row.status,
    active: row.active,
  }));
}
