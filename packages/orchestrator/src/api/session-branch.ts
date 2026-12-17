import {
  API_PATHS,
  DAEMON_AUTH_HEADER,
  PR_CONTEXT_KEY,
  SetBranchRequestSchema,
  UuidSchema,
  parseDaemonAuthHeader,
  repoChecksKey,
  type BoardSseEvent,
  type ApiErrorCode,
  type SetBranchResponse,
} from '@conductor/shared';
import type { FastifyPluginAsync } from 'fastify';
import type { AuthConfig } from '../auth/config.js';
import type { BoardBus, Queryable } from '../contracts.js';
import { withTransaction } from '../db/index.js';
import { authenticateMachine } from '../gateway/auth.js';
import type { Db } from '../main.js';
import { cardUpserted } from '../permissions/store.js';
import { pathString, sendError } from './errors.js';

// 10-contracts §Set branch: the daemon's side of an agent's `set_branch`. The daemon has already
// renamed the git branch from `from` to `to`; this moves `session.branch` the same way (a
// compare-and-set), or refuses with 409 so the daemon renames it back. A branch can be renamed
// only while it is unpublished: no PR opened for the session, and no earlier session of the ticket
// on it (a reopen carries a branch that may be on origin). The new name must not be another live
// session's branch on the same repo. Auth as run_gate: the machine credential in password mode,
// and the session must be live and on that machine.

export interface SessionBranchRoutesOptions {
  db: Db;
  auth: AuthConfig;
  boardBus: BoardBus;
}

type IdParams = { Params: { id: string } };

interface BranchSession {
  id: string;
  ticket_id: string;
  branch: string | null;
  repo: string;
  pr_url: string | null;
}

export type SetBranchResult =
  | { ok: true; branch: string; events: BoardSseEvent[] }
  | { ok: false; status: 404 | 409; code: ApiErrorCode; message: string };

/**
 * The compare-and-set itself, in one transaction (exported for tests). `machineId` null = any
 * machine (local mode).
 */
export async function setSessionBranch(
  db: Db,
  p: { sessionId: string; machineId: string | null; from: string; to: string },
): Promise<SetBranchResult> {
  return withTransaction(db, async (tx): Promise<SetBranchResult> => {
    const r = await tx.query<BranchSession>(
      'SELECT s.id, s.ticket_id, s.branch, t.repo, s.context -> $3 ->> $4 AS pr_url ' +
        'FROM session s JOIN ticket t ON t.id = s.ticket_id WHERE s.id = $1 ' +
        "AND s.status NOT IN ('done', 'failed', 'lost') " +
        'AND ($2::text IS NULL OR s.machine_id = $2) FOR UPDATE OF s',
      [p.sessionId, p.machineId, PR_CONTEXT_KEY, 'pr_url'],
    );
    const s = r.rows[0];
    if (!s) {
      return {
        ok: false,
        status: 404,
        code: 'not_found',
        message: `session ${p.sessionId} not found`,
      };
    }
    const conflict = (code: ApiErrorCode, message: string): SetBranchResult => ({
      ok: false,
      status: 409,
      code,
      message,
    });
    if (s.branch !== p.from) {
      return conflict(
        'branch_changed',
        `the session's branch is ${s.branch ?? '(none)'}, not ${p.from}`,
      );
    }
    if (p.to === p.from) return { ok: true, branch: p.to, events: [] };
    if (s.pr_url !== null && s.pr_url !== '') {
      return conflict(
        'pr_open',
        `a pull request is already open from ${p.from} (${s.pr_url}); its branch can't be renamed`,
      );
    }
    const shared = await tx.query(
      'SELECT 1 FROM session WHERE ticket_id = $1 AND id <> $2 AND branch = $3 LIMIT 1',
      [s.ticket_id, s.id, p.from],
    );
    if (shared.rows.length > 0) {
      return conflict(
        'branch_shared',
        `${p.from} carries an earlier session's work on this ticket (it may already be pushed); it can't be renamed`,
      );
    }
    if (await takenOnRepo(tx, s, p.to)) {
      return conflict('branch_taken', `another live session on ${s.repo} is on ${p.to}`);
    }
    const u = await tx.query(
      'UPDATE session SET branch = $3, updated_at = now() WHERE id = $1 AND branch = $2',
      [s.id, p.from, p.to],
    );
    if (u.rowCount !== 1) {
      return conflict('branch_changed', `the session's branch changed meanwhile`);
    }
    // Last write of the transaction (insertBoardEvents holds the board lock to COMMIT).
    const events = await cardUpserted(tx, s.id);
    return { ok: true, branch: p.to, events };
  });
}

/** Another live session on the same repo (as `repoChecksKey` compares them) is on `branch`. */
async function takenOnRepo(tx: Queryable, s: BranchSession, branch: string): Promise<boolean> {
  const r = await tx.query<{ repo: string }>(
    'SELECT t.repo FROM session x JOIN ticket t ON t.id = x.ticket_id ' +
      "WHERE x.id <> $1 AND x.branch = $2 AND x.status NOT IN ('done', 'failed', 'lost')",
    [s.id, branch],
  );
  const key = repoChecksKey(s.repo);
  return r.rows.some((row) => repoChecksKey(row.repo) === key);
}

export const registerSessionBranchRoutes: FastifyPluginAsync<SessionBranchRoutesOptions> = (
  app,
  { db, auth, boardBus },
) => {
  app.post<IdParams>(API_PATHS.daemonSessionBranch(':id'), async (req, reply) => {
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
    if (!UuidSchema.safeParse(id).success) {
      return sendError(reply, 404, 'not_found', `session ${id} not found`);
    }
    const body = SetBranchRequestSchema.safeParse(req.body);
    if (!body.success) {
      return sendError(
        reply,
        400,
        'bad_request',
        'expected {from, to} with a safe git branch name',
        body.error.issues.map((i) => ({ path: pathString(i.path), message: i.message })),
      );
    }
    const res = await setSessionBranch(db, {
      sessionId: id,
      machineId,
      from: body.data.from,
      to: body.data.to,
    });
    if (!res.ok) return sendError(reply, res.status, res.code, res.message);
    for (const ev of res.events) boardBus.publish(ev);
    const out: SetBranchResponse = { branch: res.branch };
    return reply.code(200).send(out);
  });
  return Promise.resolve();
};
