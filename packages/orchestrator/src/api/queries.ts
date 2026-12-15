import {
  BOARD_TERMINAL_PAGE_SIZE,
  compareQueued,
  compareTerminal,
  pageOfColumn,
  type BoardColumnPage,
  type BoardCursor,
  QUEUED_COLUMN_ID,
  CONDUCTOR_WORKFLOW_ID,
  ticketBaseOf,
  toBoardCard,
  type BoardCard,
  type BoardColumnInfo,
  type BoardResponse,
  type MachineDto,
  type TicketDto,
  type WorkflowDetail,
  type WorkflowSummary,
  WorkflowDefinitionSchema,
} from '@conductor/shared';
import type { Queryable } from '../contracts.js';
import { CardViews, MachineCardFields } from '../engine/board-view.js';
import { PROPOSALS_COLUMN } from '../engine/proposals.js';
import {
  OPEN_INPUT_SELECT,
  TICKET_SELECT,
  type OpenInputRow,
  type TicketCardRow,
} from '../engine/rows.js';
import { SLOT_SESSION_SQL } from '../gateway/claim.js';
import type { Db } from '../main.js';
import { readCardPermissions, withPermission } from '../permissions/store.js';
import type { MachineRow, SessionRow, TicketRow, WorkflowDefinitionRow } from '../db/types.js';
import { maxBoardEventId } from '../stream/board.js';

// Read models for the REST API (M1-T08). Cards always come from `toBoardCard` (10-contracts).

/** Run `fn` in a read-only REPEATABLE READ transaction (one consistent snapshot). */
async function withSnapshot<T>(db: Db, fn: (q: Queryable) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const ms = (t: string): number => Date.parse(t);

/** 06 §Kanban columns sort order, by the column's kind (ADR-0010). */
function sortColumn(kind: BoardColumnInfo['kind'], cards: BoardCard[]): BoardCard[] {
  // Ticket age, oldest first; ticket_id breaks ties (the web client sorts the same way).
  const byCreated = (a: BoardCard, b: BoardCard) =>
    ms(a.created_at) - ms(b.created_at) || a.ticket_id.localeCompare(b.ticket_id);
  switch (kind) {
    case 'backlog':
    // 06 §Backlog: no hand order (a move clears queue_position): priority, then age.
    // falls through
    case 'queued':
      // 06 §Queue order: hand order, then priority, then age (the claim's order).
      return cards.sort(compareQueued);
    case 'agent':
    case 'command':
    case 'connector':
      // A stable key: status and check events bump updated_at and must not reshuffle the column.
      return cards.sort(byCreated);
    case 'human':
      // Oldest open input_request first; a card without one (shouldn't happen) goes last.
      return cards.sort((a, b) => {
        const ta = a.input_request ? ms(a.input_request.created_at) : Infinity;
        const tb = b.input_request ? ms(b.input_request.created_at) : Infinity;
        return ta - tb || byCreated(a, b);
      });
    case 'event':
      return cards.sort(byCreated);
    case 'terminal':
      // Most recent first, ticket id on a tie: the keyset order the column's pages are cut in.
      return cards.sort(compareTerminal);
  }
}

interface BuiltBoard {
  columns: { id: string; title: string; kind: BoardColumnInfo['kind']; cards: BoardCard[] }[];
  lastEventId: number;
}

/**
 * Every card of the account's board, in its column, sorted (06 §Kanban columns). One snapshot
 * transaction, so `lastEventId` matches the cards exactly: board rows are written in the same
 * transaction as the state they describe and commit in id order, so the snapshot contains
 * precisely the board events ≤ last_event_id.
 * TD-223: every ticket row is read and carded even when only a page of the terminal
 * column is sent; placement (`placeCard`) is computed here, not in SQL.
 */
async function buildBoard(q: Queryable, accountId: string): Promise<BuiltBoard> {
  // M2-T21: one account's board only (ADR-0012 §Tenancy).
  const tickets = await q.query<TicketCardRow>(
    TICKET_SELECT + 'WHERE t.account_id = $1 ORDER BY t.created_at',
    [accountId],
  );
  const sessions = await q.query<SessionRow>(
    'SELECT DISTINCT ON (ticket_id) * FROM session WHERE account_id = $1 ' +
      'ORDER BY ticket_id, created_at DESC',
    [accountId],
  );
  const inputs = await q.query<OpenInputRow>(
    OPEN_INPUT_SELECT.replace('SELECT ', 'SELECT DISTINCT ON (ir.session_id) ') +
      'WHERE ir.answer IS NULL AND ir.account_id = $1 ORDER BY ir.session_id, ir.created_at DESC',
    [accountId],
  );
  const permissions = await readCardPermissions(q);
  const lastEventId = await maxBoardEventId(q);

  const sessionByTicket = new Map(sessions.rows.map((s) => [s.ticket_id, s]));
  const inputBySession = new Map(inputs.rows.map((i) => [i.session_id, i]));
  const views = new CardViews(q, accountId);
  const machineFields = new MachineCardFields(q);
  await machineFields.preloadAlerts();
  // Only a Needs input card shows a proposal count: preload the sessions that can be there.
  await machineFields.preloadProposals(
    sessions.rows.filter(
      (s) => s.workflow_state === PROPOSALS_COLUMN || s.status === 'needs_input',
    ),
  );
  const layout = await views.boardColumns();
  const cards = new Map<string, BoardCard[]>(layout.map((c) => [c.id, []]));
  for (const ticket of tickets.rows) {
    const session = sessionByTicket.get(ticket.id) ?? null;
    const view = await views.view(
      session?.workflow_id ?? ticket.workflow_id,
      session?.workflow_version ?? ticket.workflow_version,
    );
    const card = await machineFields.apply(
      withPermission(
        toBoardCard(
          ticket,
          session,
          session ? (inputBySession.get(session.id) ?? null) : null,
          view,
        ),
        session ? (permissions.get(session.id) ?? null) : null,
      ),
      ticket,
    );
    // placeCard only returns ids of `layout`; anything else would be a bug, shown in Queued.
    (cards.get(card.column) ?? cards.get(QUEUED_COLUMN_ID)!).push(card);
  }
  const columns = layout.map((c) => ({
    id: c.id,
    title: c.title,
    kind: c.kind,
    cards: sortColumn(c.kind, cards.get(c.id)!),
  }));
  return { columns, lastEventId };
}

/**
 * GET /api/board (`pageTerminal`) and the MCP tools (the whole board). With `pageTerminal`, each
 * terminal column (Done only grows: 11-web-ui §Board filters, sort and paging) carries its first
 * BOARD_TERMINAL_PAGE_SIZE cards with `total` and `next_cursor`; every other column is whole.
 */
export function loadBoard(
  db: Db,
  accountId: string,
  opts: { pageTerminal?: boolean } = {},
): Promise<BoardResponse> {
  return withSnapshot(db, async (q) => {
    const { columns, lastEventId } = await buildBoard(q, accountId);
    return {
      columns: columns.map((c) => {
        if (!opts.pageTerminal || c.kind !== 'terminal') return c;
        const page = pageOfColumn(c.cards, null, BOARD_TERMINAL_PAGE_SIZE);
        return { ...c, cards: page.cards, total: page.total, next_cursor: page.next_cursor };
      }),
      last_event_id: lastEventId,
    };
  });
}

/**
 * GET /api/board/columns/:id: the page of a terminal column after `cursor` (null = the first).
 * null = no such column on the board, or one that isn't paged.
 */
export function loadBoardColumnPage(
  db: Db,
  accountId: string,
  columnId: string,
  cursor: BoardCursor | null,
  limit: number,
): Promise<BoardColumnPage | null> {
  return withSnapshot(db, async (q) => {
    const { columns, lastEventId } = await buildBoard(q, accountId);
    const col = columns.find((c) => c.id === columnId);
    if (!col || col.kind !== 'terminal') return null;
    return {
      column: col.id,
      ...pageOfColumn(col.cards, cursor, limit),
      last_event_id: lastEventId,
    };
  });
}

/** `agentName`: UX-13a, the ticket's teammate (null = not assigned yet). */
export function toTicketDto(
  row: TicketRow & { schedule_name?: string | null },
  agentName: string | null = null,
): TicketDto {
  return {
    id: row.id,
    external_ref: row.external_ref,
    repo: row.repo,
    title: row.title,
    body: row.body,
    workflow_id: row.workflow_id,
    workflow_version: row.workflow_version,
    required_tags: row.required_tags,
    repo_allow_machines: row.repo_allow_machines,
    status: row.status,
    priority: row.priority,
    created_at: row.created_at.toISOString(),
    kind: row.kind,
    size: row.size ?? null,
    base: ticketBaseOf(row.base),
    agent_name: agentName,
    // ADR-0032: the schedule's name is joined by TICKET_SELECT; a bare row only knows the id.
    schedule:
      row.schedule_id != null ? { id: row.schedule_id, name: row.schedule_name ?? '' } : null,
    scheduled_for: row.scheduled_for?.toISOString() ?? null,
  };
}

/**
 * Latest version of each workflow id. ADR-0010: only `conductor` unless `all` (older workflows
 * stay in the database so their tickets still render, but nothing offers them any more).
 */
export async function listWorkflows(
  db: Queryable,
  accountId: string,
  all = false,
): Promise<WorkflowSummary[]> {
  const res = await db.query<WorkflowDefinitionRow>(
    'SELECT DISTINCT ON (id) * FROM workflow_definition ' +
      'WHERE account_id = $3 AND ($1::boolean OR id = $2) ORDER BY id, version DESC',
    [all, CONDUCTOR_WORKFLOW_ID, accountId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    version: r.version,
    start: r.definition.start,
    state_count: Object.keys(r.definition.states).length,
    created_at: r.created_at.toISOString(),
  }));
}

/**
 * GET /api/workflows/:id[?version=N] (ADR-0009): that version (default the latest) of the
 * account's workflow and its saved versions, with who saved each and their note (UXR-70).
 * null = unknown id or version. M2-T12: another account's workflows are never read.
 */
export async function loadWorkflowDetail(
  db: Queryable,
  id: string,
  version: number | null,
  accountId: string,
): Promise<WorkflowDetail | null> {
  const res = await db.query<WorkflowDefinitionRow>(
    'SELECT * FROM workflow_definition WHERE account_id = $3 AND id = $1 ' +
      'AND ($2::int IS NULL OR version = $2::int) ORDER BY version DESC LIMIT 1',
    [id, version, accountId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const versions = await db.query<
    Pick<WorkflowDefinitionRow, 'version' | 'created_at' | 'created_by' | 'note'>
  >(
    'SELECT version, created_at, created_by, note FROM workflow_definition ' +
      'WHERE account_id = $2 AND id = $1 ORDER BY version',
    [id, accountId],
  );
  return {
    id: row.id,
    version: row.version,
    created_at: row.created_at.toISOString(),
    created_by: row.created_by,
    note: row.note,
    // Stored definitions were parsed on save; parsing again applies defaults to older rows.
    definition: WorkflowDefinitionSchema.parse(row.definition),
    versions: versions.rows.map((r) => r.version),
    // UXR-70: the version history (who, when, note).
    history: versions.rows.map((r) => ({
      version: r.version,
      created_at: r.created_at.toISOString(),
      created_by: r.created_by,
      note: r.note,
    })),
  };
}

export async function listMachines(db: Queryable): Promise<MachineDto[]> {
  const res = await db.query<MachineRow & { running_sessions: number }>(
    'SELECT m.*, (SELECT count(*)::int FROM session s ' +
      `WHERE s.machine_id = m.id AND ${SLOT_SESSION_SQL}) AS running_sessions ` +
      'FROM machine m ORDER BY m.id',
  );
  return res.rows.map((m) => ({
    id: m.id,
    hostname: m.hostname,
    status: m.status,
    tags: m.tags,
    last_heartbeat_at: m.last_heartbeat_at ? m.last_heartbeat_at.toISOString() : null,
    max_sessions: m.max_sessions,
    running_sessions: m.running_sessions,
    cpu_free: m.cpu_free,
    mem_free_mb: m.mem_free_mb,
  }));
}
