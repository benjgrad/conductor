import {
  boardColumns as defaultColumns,
  compareQueued,
  compareTerminal,
  type BoardCard,
  type BoardColumnPage,
  type BoardColumnInfo,
  type BoardResponse,
  type BoardSseEvent,
} from '@conductor/shared';

// Client-side board state. The UI keeps one card per ticket_id and derives the columns as
// queries over the cards, so a stream event only has to patch one card. ADR-0010: the columns
// are the `conductor` workflow's states (ordered, from GET /api/board), Queued first; a card's
// `column` is one of their ids.

export interface BoardState {
  /** The board's columns, left to right (GET /api/board). Omitted = conductor v1's. */
  columns?: readonly BoardColumnInfo[] | undefined;
  cards: ReadonlyMap<string, BoardCard>;
  /** Highest board event id applied; replayed events at or below it are dropped. */
  lastEventId: number;
  /**
   * The latest `transition.notified` events (a transition with `notify: true` was taken), oldest
   * first, at most NOTICES_MAX. Absent ≡ none. The in-tab hook shows the new ones.
   */
  notices?: readonly TransitionNotice[] | undefined;
  /**
   * 11-web-ui §Board filters, sort and paging: the paged (terminal) columns by id. Their cards in
   * `cards` are the pages loaded so far (plus what the stream brought); the rest stays on the
   * server. Absent ≡ no paged column (every column whole).
   */
  paging?: ReadonlyMap<string, ColumnPaging> | undefined;
}

/** What a paged column has not loaded yet. */
export interface ColumnPaging {
  /** The column's `next_cursor`: the page after it; null = everything is loaded. */
  cursor: string | null;
  /** The column's cards still on the server (not in `cards`). */
  remaining: number;
  /** The board event id `remaining` is true at: older events are already counted in it. */
  asOf: number;
}

/** One `transition.notified` event, for the in-tab notification. `id`: the board event id. */
export interface TransitionNotice {
  id: number;
  session_id: string;
  ticket_id: string;
  title: string;
  body: string;
  /** The same as the push's, so a pushed device's notification replaces it. */
  tag: string;
}

/** How many notices BoardState keeps. */
export const NOTICES_MAX = 20;

/** Cards still on the server, over every paged column. */
export function unloadedCount(state: BoardState): number {
  let n = 0;
  for (const p of state.paging?.values() ?? []) n += p.remaining;
  return n;
}

/** Before the first GET /api/board: conductor v1's columns, no cards. */
export const EMPTY_BOARD: BoardState = {
  columns: defaultColumns(null),
  cards: new Map(),
  lastEventId: 0,
};

export function boardFromResponse(res: BoardResponse): BoardState {
  const cards = new Map<string, BoardCard>();
  const paging = new Map<string, ColumnPaging>();
  for (const col of res.columns) {
    for (const card of col.cards) cards.set(card.ticket_id, card);
    // A paged column (the server sent `next_cursor`): the rest is fetched on demand.
    if (col.next_cursor !== undefined) {
      paging.set(col.id, {
        cursor: col.next_cursor,
        remaining: Math.max(0, (col.total ?? col.cards.length) - col.cards.length),
        asOf: res.last_event_id,
      });
    }
  }
  return {
    columns: res.columns.map(({ id, title, kind }) => ({ id, title, kind })),
    cards,
    lastEventId: res.last_event_id,
    ...(paging.size > 0 ? { paging } : {}),
  };
}

/**
 * Merge a column page (GET /api/board/columns/:id). A card already in `cards` is kept: the stream
 * keeps it current, so the page's copy can only be older. `remaining` and the cursor are the
 * page's (true at its snapshot).
 */
export function applyColumnPage(state: BoardState, page: BoardColumnPage): BoardState {
  const was = state.paging?.get(page.column);
  // A page asked for before a reload: its cursor belongs to the old board.
  if (was === undefined) return state;
  const cards = new Map(state.cards);
  for (const card of page.cards) if (!cards.has(card.ticket_id)) cards.set(card.ticket_id, card);
  const paging = new Map(state.paging);
  paging.set(page.column, {
    cursor: page.next_cursor,
    remaining: page.remaining,
    asOf: Math.max(was.asOf, page.last_event_id),
  });
  return { ...state, cards, paging };
}

/**
 * A stream event about a ticket not in `cards` (an unloaded card of a paged column): it leaves the
 * column's unloaded part, so `remaining` drops by one. `card.upserted` into a paged column is one
 * of its unloaded cards changing (its new activity puts it at the top); `card.moved` out of one is
 * one leaving it. New tickets start in Backlog or Queued, never in a paged column. An event at or
 * below the column's `asOf` is already counted.
 */
function unloadedLeft(
  state: BoardState,
  ev: BoardSseEvent,
): ReadonlyMap<string, ColumnPaging> | undefined {
  const paging = state.paging;
  if (paging === undefined) return paging;
  let column: string | undefined;
  if (ev.type === 'card.upserted' && !state.cards.has(ev.ticket_id)) column = ev.card.column;
  if (ev.type === 'card.moved' && !state.cards.has(ev.ticket_id)) column = ev.from;
  const p = column === undefined ? undefined : paging.get(column);
  if (column === undefined || p === undefined || ev.id <= p.asOf || p.remaining === 0)
    return paging;
  const next = new Map(paging);
  next.set(column, { ...p, remaining: p.remaining - 1 });
  return next;
}

function findBySession(cards: ReadonlyMap<string, BoardCard>, sessionId: string) {
  for (const card of cards.values()) if (card.session_id === sessionId) return card;
  return undefined;
}

function patch(
  state: BoardState,
  card: BoardCard | undefined,
  next: Partial<BoardCard>,
  id: number,
): BoardState {
  const cards = new Map(state.cards);
  if (card) cards.set(card.ticket_id, { ...card, ...next });
  return { ...state, cards, lastEventId: id };
}

/** Apply one board SSE event. Pure; returns `state` unchanged for an already-seen id. */
export function applyBoardEvent(state: BoardState, ev: BoardSseEvent): BoardState {
  if (ev.id <= state.lastEventId) return state;
  const paging = unloadedLeft(state, ev);
  const next = applyCardEvent(state, ev);
  return paging === state.paging ? next : { ...next, paging };
}

function applyCardEvent(state: BoardState, ev: BoardSseEvent): BoardState {
  switch (ev.type) {
    case 'card.upserted': {
      const cards = new Map(state.cards);
      cards.set(ev.ticket_id, ev.card);
      return { ...state, cards, lastEventId: ev.id };
    }
    case 'card.moved':
      return patch(
        state,
        state.cards.get(ev.ticket_id),
        // The "Time in column" sort restarts with the move.
        { column: ev.to, updated_at: ev.ts, column_entered_at: ev.ts },
        ev.id,
      );
    case 'session.status': {
      const card = findBySession(state.cards, ev.session_id);
      // UXR-30: a new state's title arrives with the next card.upserted; never show the old one.
      const title = card?.workflow_state === ev.workflow_state ? {} : { state_title: null };
      return patch(
        state,
        card,
        // ADR-0010: status is a badge, not a column; card.moved / card.upserted move the card.
        { status: ev.to, workflow_state: ev.workflow_state, updated_at: ev.ts, ...title },
        ev.id,
      );
    }
    case 'input.requested':
      return patch(
        state,
        findBySession(state.cards, ev.session_id),
        {
          input_request: {
            id: ev.input_request_id,
            session_id: ev.session_id,
            kind: ev.kind,
            question: ev.question,
            created_at: ev.created_at,
            answer: null,
            answered_by: null,
            answered_at: null,
            ...(ev.notify !== undefined ? { notify: ev.notify } : {}),
          },
        },
        ev.id,
      );
    case 'input.answered': {
      const card = findBySession(state.cards, ev.session_id);
      const open = card?.input_request?.id === ev.input_request_id;
      return patch(state, open ? card : undefined, { input_request: null }, ev.id);
    }
    case 'card.badge': {
      const card = findBySession(state.cards, ev.session_id);
      if (!card) return { ...state, lastEventId: ev.id };
      const others = card.badges.filter((b) => b !== ev.badge);
      return patch(state, card, { badges: ev.on ? [...others, ev.badge] : others }, ev.id);
    }
    case 'transition.notified': {
      const notice: TransitionNotice = {
        id: ev.id,
        session_id: ev.session_id,
        ticket_id: ev.ticket_id,
        title: ev.title,
        body: ev.body,
        tag: ev.tag,
      };
      const notices = [...(state.notices ?? []), notice].slice(-NOTICES_MAX);
      return { ...state, notices, lastEventId: ev.id };
    }
  }
}

/** Ticket age, oldest first; ticket_id breaks ties so the order is total and stable. */
const byAge = (a: BoardCard, b: BoardCard) =>
  a.created_at.localeCompare(b.created_at) || a.ticket_id.localeCompare(b.ticket_id);
/** Done: most recent first, ticket id on a tie (the server's page order, `compareTerminal`). */
const byRecent = compareTerminal;
/** Oldest open input_request first; cards without one (stream lag) go last. */
const byOldestQuestion = (a: BoardCard, b: BoardCard) => {
  const qa = a.input_request?.created_at;
  const qb = b.input_request?.created_at;
  if (qa === undefined || qb === undefined) return qa === qb ? byAge(a, b) : qa ? -1 : 1;
  return qa.localeCompare(qb);
};

/**
 * Sort per 06 §Kanban columns, by the column's kind (ADR-0010). ISO timestamps sort as time.
 * Live (agent / command / connector) columns sort by ticket age, a key that never changes, so a
 * card stays put while status, badge and check events bump its `updated_at`.
 */
const SORT_BY_KIND: Record<BoardColumnInfo['kind'], (a: BoardCard, b: BoardCard) => number> = {
  // 06 §Backlog: priority, then age (a move to the backlog clears any hand-set place).
  backlog: compareQueued,
  // 06 §Queue order: hand order, then priority, then age (the claim's order).
  queued: compareQueued,
  agent: byAge,
  command: byAge,
  connector: byAge,
  human: byOldestQuestion,
  event: byAge,
  terminal: byRecent,
};

export interface BoardColumnView extends BoardColumnInfo {
  cards: BoardCard[];
  /** Every card of the column: `cards` plus a paged column's cards still on the server. */
  total: number;
  /** A paged column with cards still on the server (`loadMore` fetches the next page). */
  more: boolean;
}

/** The column queries: every card in exactly one column (unknown ids in Queued), sorted. */
export function boardColumns(state: BoardState): BoardColumnView[] {
  const cols = (state.columns ?? EMPTY_BOARD.columns!).map((c) => ({
    ...c,
    cards: [] as BoardCard[],
    total: 0,
    more: false,
  }));
  // Unknown ids land in Queued, not the first column: that is the Backlog (06 §Backlog).
  const fallback = cols.find((c) => c.kind === 'queued') ?? cols[0];
  for (const card of state.cards.values()) {
    (cols.find((c) => c.id === card.column) ?? fallback)?.cards.push(card);
  }
  for (const col of cols) {
    col.cards.sort(SORT_BY_KIND[col.kind]);
    const paging = state.paging?.get(col.id);
    col.total = col.cards.length + (paging?.remaining ?? 0);
    col.more = paging !== undefined && paging.cursor !== null;
  }
  return cols;
}
