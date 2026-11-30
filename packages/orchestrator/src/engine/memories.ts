import {
  DAEMON_FEATURE_MEMORY,
  MEMORIES_PER_ACCOUNT_MAX,
  renderMemoriesSection,
  type ApiErrorCode,
  type JsonObject,
  type Memory,
  type SaveMemoryRequest,
} from '@conductor/shared';
import type { Queryable } from '../contracts.js';
import { withTransaction } from '../db/index.js';
import type { UserMemoryRow } from '../db/types.js';
import type { Db } from '../main.js';

// ADR-0047: user-level agent memories. The daemon's `save_memory` stores one per call
// (`saveMemory`, for the session's account: never an account named by the request); every agent
// `start_session` of the account carries them in its prompt (`withUserMemories`). Personal
// accounts (U-051) make the account the ticket owner's user. Nothing is written on a machine, so
// the edit guard stays as it is.

/** The session a memory is saved for (resolved by the route from its id and the machine). */
export interface MemorySession {
  ticket_id: string;
  account_id: string;
}

export type MemoryRefusal = { ok: false; status: number; code: ApiErrorCode; message: string };

/**
 * Save `req` for the session's account: the same name replaces the entry (and refreshes
 * `updated_at`, so it moves to the top of the prompt); a new name past MEMORIES_PER_ACCOUNT_MAX is
 * refused. Counted under a lock on the account row, so two saves can't both pass the limit.
 */
export async function saveMemory(
  db: Db,
  session: MemorySession,
  req: SaveMemoryRequest,
  now: Date,
): Promise<{ ok: true; row: UserMemoryRow; updated: boolean } | MemoryRefusal> {
  return withTransaction(db, async (tx) => {
    await tx.query('SELECT 1 FROM account WHERE id = $1 FOR UPDATE', [session.account_id]);
    const existing = await tx.query<{ id: string }>(
      'SELECT id FROM user_memory WHERE account_id = $1 AND name = $2',
      [session.account_id, req.name],
    );
    if (existing.rows.length === 0) {
      const n = await tx.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM user_memory WHERE account_id = $1',
        [session.account_id],
      );
      if ((n.rows[0]?.n ?? 0) >= MEMORIES_PER_ACCOUNT_MAX) {
        return {
          ok: false as const,
          status: 409,
          code: 'memory_limit' as const,
          message:
            `this user already has ${MEMORIES_PER_ACCOUNT_MAX} memories; update one by its ` +
            'name instead, or ask the human to delete some',
        };
      }
    }
    const r = await tx.query<UserMemoryRow>(
      'INSERT INTO user_memory (account_id, name, description, body, source_ticket_id, ' +
        'created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7) ' +
        'ON CONFLICT (account_id, name) DO UPDATE SET description = EXCLUDED.description, ' +
        'body = EXCLUDED.body, source_ticket_id = EXCLUDED.source_ticket_id, ' +
        'created_by = EXCLUDED.created_by, updated_at = EXCLUDED.updated_at RETURNING *',
      [
        session.account_id,
        req.name,
        req.description,
        req.body,
        session.ticket_id,
        `agent:${session.ticket_id.slice(0, 8)}`,
        now,
      ],
    );
    return { ok: true as const, row: r.rows[0]!, updated: existing.rows.length > 0 };
  });
}

/** The account's memories, newest updated first. */
export async function listMemories(q: Queryable, accountId: string): Promise<UserMemoryRow[]> {
  const r = await q.query<UserMemoryRow>(
    'SELECT * FROM user_memory WHERE account_id = $1 ORDER BY updated_at DESC, name',
    [accountId],
  );
  return r.rows;
}

/** Delete one of the account's memories; false when it isn't there (or is another account's). */
export async function deleteMemory(q: Queryable, accountId: string, id: string): Promise<boolean> {
  const r = await q.query('DELETE FROM user_memory WHERE id = $1 AND account_id = $2', [
    id,
    accountId,
  ]);
  return (r.rowCount ?? 0) > 0;
}

export function memoryDto(row: UserMemoryRow): Memory {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    body: row.body,
    source_ticket_id: row.source_ticket_id,
    created_by: row.created_by,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * The `start_session` payload with the account's memories appended to its prompt (every agent
 * session: worker, reviewer, QA, triage), so a memory one agent saved reaches the user's later
 * agents on any ticket and machine. Unchanged when the account has none.
 */
export async function withUserMemories(
  q: Queryable,
  payload: JsonObject,
  accountId: string,
): Promise<JsonObject> {
  const section = renderMemoriesSection(await listMemories(q, accountId));
  if (section === '') return payload;
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  return { ...payload, prompt: prompt + section };
}

/** For a machine without DAEMON_FEATURE_MEMORY: the paragraph appended to the prompt. */
export const MEMORY_FALLBACK_NOTE =
  "\n\nThis machine's conductor daemon can't save memories (`save_memory` is not available). " +
  'If the human asks you to remember something for later, say so in your result instead.';

/**
 * The `start_session` payload for `target` (`machine:<id>`): unchanged unless its `tools` has
 * `memory` and the machine doesn't advertise DAEMON_FEATURE_MEMORY, whose tool policy would refuse
 * the unknown alias. Then `memory` is dropped and the prompt says so (as `withPagesFeature`).
 */
export async function withMemoryFeature(
  q: Queryable,
  payload: JsonObject,
  target: string,
): Promise<JsonObject> {
  const tools = payload.tools;
  if (!Array.isArray(tools) || !tools.includes('memory')) return payload;
  const machineId = target.startsWith('machine:') ? target.slice('machine:'.length) : null;
  const m =
    machineId === null
      ? undefined
      : (
          await q.query<{ features: string[] }>('SELECT features FROM machine WHERE id = $1', [
            machineId,
          ])
        ).rows[0];
  if (m?.features.includes(DAEMON_FEATURE_MEMORY) === true) return payload;
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  return {
    ...payload,
    tools: tools.filter((t) => t !== 'memory'),
    prompt: prompt + MEMORY_FALLBACK_NOTE,
  };
}
