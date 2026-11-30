import {
  API_PATHS,
  DAEMON_AUTH_HEADER,
  SaveMemoryRequestSchema,
  UuidSchema,
  parseDaemonAuthHeader,
  type Memory,
  type SaveMemoryResponse,
} from '@conductor/shared';
import type { FastifyPluginAsync } from 'fastify';
import type { AuthConfig } from '../auth/config.js';
import {
  deleteMemory,
  listMemories,
  memoryDto,
  saveMemory,
  type MemorySession,
} from '../engine/memories.js';
import { authenticateMachine } from '../gateway/auth.js';
import type { Db } from '../main.js';
import { pathString, sendError } from './errors.js';

// ADR-0047: user-level agent memories (10-contracts §Memories).
// - POST API_PATHS.daemonSessionMemories: the daemon saves its agent's `save_memory` (machine
//   credential, as publish_page). The account is the session's, never the body's.
// - GET API_PATHS.memories / DELETE API_PATHS.memory: the signed-in account lists and deletes its
//   own memories (another account's id is 404, like a missing one).

export interface MemoryRoutesOptions {
  db: Db;
  auth: AuthConfig;
  now: () => Date;
}

type IdParams = { Params: { id: string } };

export const registerMemoryRoutes: FastifyPluginAsync<MemoryRoutesOptions> = (
  app,
  { db, auth, now },
) => {
  /**
   * An agent saves a memory. Password mode: the machine credential, and the session must be live
   * and on that machine (else 404). Local mode (loopback only, ADR-0017 §Modes): any live session.
   */
  app.post<IdParams>(API_PATHS.daemonSessionMemories(':id'), async (req, reply) => {
    const id = req.params.id;
    let machineId: string | null = null;
    if (auth.mode === 'password') {
      const credential = parseDaemonAuthHeader(req.headers[DAEMON_AUTH_HEADER]);
      const machine = credential === null ? null : await authenticateMachine(db, credential);
      if (machine === null) {
        return sendError(reply, 401, 'unauthorized', 'machine credential required');
      }
      machineId = machine.machineId;
    }
    const noSession = () => sendError(reply, 404, 'not_found', `session ${id} not found`);
    if (!UuidSchema.safeParse(id).success) return noSession();
    const body = SaveMemoryRequestSchema.safeParse(req.body);
    if (!body.success) {
      return sendError(
        reply,
        400,
        'bad_request',
        'expected {name, description, body}',
        body.error.issues.map((i) => ({ path: pathString(i.path), message: i.message })),
      );
    }
    const s = await db.query<MemorySession>(
      'SELECT ticket_id, account_id FROM session WHERE id = $1 ' +
        "AND status NOT IN ('done', 'failed', 'lost') " +
        'AND ($2::text IS NULL OR machine_id = $2)',
      [id, machineId],
    );
    const session = s.rows[0];
    if (!session) return noSession();
    const res = await saveMemory(db, session, body.data, now());
    if (!res.ok) return sendError(reply, res.status, res.code, res.message);
    const out: SaveMemoryResponse = { id: res.row.id, name: res.row.name, updated: res.updated };
    return reply.code(201).send(out);
  });

  app.get(API_PATHS.memories, async (req): Promise<Memory[]> => {
    const rows = await listMemories(db, req.auth!.scope.account_id);
    return rows.map(memoryDto);
  });

  app.delete<IdParams>(API_PATHS.memory(':id'), async (req, reply) => {
    const id = req.params.id;
    const missing = () => sendError(reply, 404, 'not_found', `memory ${id} not found`);
    if (!UuidSchema.safeParse(id).success) return missing();
    if (!(await deleteMemory(db, req.auth!.scope.account_id, id))) return missing();
    return reply.code(204).send();
  });
  return Promise.resolve();
};
