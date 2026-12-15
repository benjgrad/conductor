import { randomUUID } from 'node:crypto';
import {
  CHECK_CONFIG_KEY,
  MACHINE_LOST_CONTEXT_KEY,
  PAUSED_CONTEXT_KEY,
  sessionBranch,
  toBoardCard,
  type BoardSseEvent,
  type PendingAnswer,
  type SessionStatus,
  withoutWatch,
} from '@conductor/shared';
import { linkChatAttachments } from '../api/attachments.js';
import { insertBoardEvents } from '../contracts.js';
import { withTransaction } from '../db/index.js';
import type { SessionRow } from '../db/types.js';
import { LEASE_INTERVAL } from '../gateway/claim.js';
import { machineMayTake } from '../gateway/routing.js';
import type { Db } from '../main.js';
import { cardView, withMachineFields } from './board-view.js';
import { reopenVersion } from './repin.js';
import { readSession, splitStep, TICKET_SELECT, type TicketCardRow } from './rows.js';

// ADR-0008: reopen a finished ticket by resuming the same agent. One transaction:
//   lock ticket → lock the old session → checks (terminal, latest) → INSERT the new session
//   (queued, carrying branch, context, Claude session id, the human's text as pending answer)
//   → ticket `ready` → `operator.reopen` event row → board rows (card.moved, card.upserted)
//   → COMMIT. The claim (T11) then picks the ticket up on the old session's machine (the branch
// pin in claim.ts) and its `session.assigned` enters the workflow's start state, resuming the
// Claude conversation with the text as prompt (apply's onAssigned + §Pending answer). No outbox
// row is written here: the first command comes from the claim, through the usual path.
//
// A reopen whose old machine may no longer take the ticket (the repo rules changed: a pinned
// machine list, another machine's `repo_exclusive`) moves instead of waiting for it: see below.
//
// M2-T34: a reopen re-pins the ticket to the newest version of its workflow (`reopenVersion`,
// repin.ts), so a fix to the workflow reaches the tickets Ben sends back, not only new ones.

/** The statuses a session can be reopened from. `lost` is not one (see ADR-0008). */
export const REOPENABLE_STATUSES: ReadonlySet<SessionStatus> = new Set(['done', 'failed']);

export type ReopenResult =
  | {
      status: 'reopened';
      sessionId: string;
      boardEvents: BoardSseEvent[];
      /** 06 §Attachments (chat): the names of the files linked with the reopen, in order. */
      attachmentNames: string[];
    }
  | { status: 'not_found' }
  | { status: 'conflict'; reason: string };

export async function reopenSession(
  db: Db,
  oldSessionId: string,
  text: string,
  actor: string | null = null,
  /**
   * 06 §Attachments (chat): uploads sent with the reopen, linked to the ticket under the new
   * session in this transaction (the claim's start_session then carries them). Throws
   * AttachmentLinkError when one can't be linked (nothing is written).
   */
  attach?: { accountId: string; ids: readonly string[] },
): Promise<ReopenResult> {
  return withTransaction(db, async (tx) => {
    const peek = await tx.query<{ ticket_id: string }>(
      'SELECT ticket_id FROM session WHERE id = $1',
      [oldSessionId],
    );
    if (!peek.rows[0]) return { status: 'not_found' } as const;
    // Ticket first: serializes two reopens (and a reopen against a claim) of the same ticket.
    const t = await tx.query<TicketCardRow>(TICKET_SELECT + 'WHERE t.id = $1 FOR UPDATE OF t', [
      peek.rows[0].ticket_id,
    ]);
    const ticket = t.rows[0]!;
    // 06 §Attachments (chat): files come from the caller's account, onto its own ticket only.
    if (attach && ticket.account_id !== attach.accountId) return { status: 'not_found' } as const;
    const s = await tx.query<SessionRow>('SELECT * FROM session WHERE id = $1 FOR UPDATE', [
      oldSessionId,
    ]);
    const old = s.rows[0]!;
    if (!REOPENABLE_STATUSES.has(old.status)) {
      return { status: 'conflict', reason: `the session is ${old.status}, not done or failed` };
    }
    const latest = await tx.query<{ id: string }>(
      'SELECT id FROM session WHERE ticket_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
      [ticket.id],
    );
    if (latest.rows[0]?.id !== oldSessionId) {
      return { status: 'conflict', reason: 'not the ticket’s latest session' };
    }

    const sessionId = randomUUID();
    // The machine the ADR-0008 branch pin would wait for (the latest earlier session on the same
    // branch that ran somewhere). When the repo rules no longer let it take the ticket (a pinned
    // machine list, another machine's `repo_exclusive`, its own `repo_allow`, a revoke), the pin
    // would leave the ticket in Queued forever: the reopen moves instead, starting a new branch
    // and a new Claude conversation on whichever allowed machine claims it, with the earlier
    // state results still in its context. Work only on the old machine's branch stays there.
    const branch = old.branch ?? sessionBranch(ticket, old.id);
    const ranOn = await tx.query<{ machine_id: string }>(
      `SELECT machine_id FROM session
        WHERE ticket_id = $1 AND machine_id IS NOT NULL
          AND (id = $2 OR branch = $3)
        ORDER BY (id = $2) DESC, created_at DESC, id DESC LIMIT 1`,
      [ticket.id, old.id, branch],
    );
    const pinnedTo = ranOn.rows[0]?.machine_id ?? null;
    const move = pinnedTo !== null && !(await machineMayTake(tx, ticket, pinnedTo));
    const version = await reopenVersion(
      tx,
      ticket.account_id,
      old.workflow_id,
      old.workflow_version,
    );
    const pending: PendingAnswer = { input_request_id: null, answer: text };
    // Carried: the branch (same worktree contents on the same machine), the context (earlier
    // state results), the Claude session id (resume the same conversation) and the per-Claude-
    // session spend totals (Claude's cost is cumulative across --resume, so only new spend counts)
    // and the ADR-0037 P6 `once` transitions that already pushed.
    // Fresh: status, state, retry counters, visits, spend, wall time, deadline.
    await tx.query(
      `INSERT INTO session (id, ticket_id, workflow_id, workflow_version, status, workflow_state,
                            machine_id, agent_command_id, agent_process_live, lease_expires_at,
                            branch, claude_session_id, pending_answer, context,
                            claude_spend_totals, notified_transitions)
       VALUES ($1, $2, $3, $4, 'queued', NULL, NULL, NULL, false, now() + ${LEASE_INTERVAL},
               $5, $6, $7, $8, $9, $10)`,
      [
        sessionId,
        ticket.id,
        old.workflow_id,
        version,
        move ? sessionBranch(ticket, sessionId) : branch,
        move ? null : old.claude_session_id,
        JSON.stringify(pending),
        // ADR-0009: never carry a review step (a session that ended mid-review); the reopened
        // session starts at def.start and resumes the worker's Claude session, never a reviewer's.
        // ADR-0037 P1: nor a watch (the reopened session arms its own on entering a watched state),
        // nor a gate waiting for a check-config fix (`gate.retry` belongs to that visit only).
        // A move also drops the machine-lost and pause marks: both pin to the old machine.
        JSON.stringify(
          withoutKeys(
            withoutCheckConfig(withoutWatch(splitStep(old.context).context)),
            move ? [MACHINE_LOST_CONTEXT_KEY, PAUSED_CONTEXT_KEY] : [],
          ),
        ),
        // A new conversation's spend starts from nothing (the totals are per Claude session).
        JSON.stringify(move ? {} : old.claude_spend_totals),
        // ADR-0037 P6: `once` is per ticket, so a reopen keeps what already pushed.
        old.notified_transitions ?? [],
      ],
    );
    const linked =
      attach && attach.ids.length > 0
        ? await linkChatAttachments(tx, {
            accountId: attach.accountId,
            ticketId: ticket.id,
            sessionId,
            workflowState: null,
            ids: attach.ids,
          })
        : [];
    await tx.query(
      `UPDATE ticket SET status = 'ready', workflow_version = $2, updated_at = now() WHERE id = $1`,
      [ticket.id, version],
    );
    // The durable record of what the human asked (the output ring is in memory, U-005).
    await tx.query(
      "INSERT INTO event (session_id, type, payload) VALUES ($1, 'operator.reopen', $2)",
      [
        sessionId,
        JSON.stringify({
          text,
          reopened_from: oldSessionId,
          actor,
          ...(move ? { moved_from_machine: pinnedTo } : {}),
          ...(version !== old.workflow_version
            ? { workflow_version: { from: old.workflow_version, to: version } }
            : {}),
        }),
      ],
    );
    const fresh = await readSession(tx, sessionId);
    const t2 = await tx.query<TicketCardRow>(TICKET_SELECT + 'WHERE t.id = $1', [ticket.id]);
    const before = toBoardCard(
      ticket,
      old,
      null,
      await cardView(tx, ticket.account_id, old.workflow_id, old.workflow_version),
    );
    const after = await withMachineFields(
      tx,
      toBoardCard(
        t2.rows[0]!,
        fresh,
        null,
        await cardView(tx, ticket.account_id, old.workflow_id, version),
      ),
      t2.rows[0]!,
    );
    const boardEvents = await insertBoardEvents(tx, [
      {
        type: 'card.moved',
        session_id: sessionId,
        ticket_id: ticket.id,
        from: before.column,
        to: after.column,
      },
      { type: 'card.upserted', session_id: sessionId, ticket_id: ticket.id, card: after },
    ]);
    return {
      status: 'reopened',
      sessionId,
      boardEvents,
      attachmentNames: linked.map((a) => a.name),
    } as const;
  });
}

function withoutKeys<T extends Record<string, unknown>>(context: T, keys: readonly string[]): T {
  if (!keys.some((k) => k in context)) return context;
  const rest = { ...context };
  for (const k of keys) delete rest[k];
  return rest;
}

function withoutCheckConfig<T extends Record<string, unknown>>(context: T): T {
  if (!(CHECK_CONFIG_KEY in context)) return context;
  const rest = { ...context };
  delete rest[CHECK_CONFIG_KEY];
  return rest;
}
