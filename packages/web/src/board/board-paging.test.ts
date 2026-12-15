// 11-web-ui §Board filters, sort and paging: the Done column comes a page at a time. Merging a
// page, the column total, and the stream events that touch cards not loaded yet.
import {
  BOARD_CARD_FIXTURE,
  BOARD_SSE_FIXTURES,
  type BoardCard,
  type BoardColumnPage,
  type BoardResponse,
} from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import {
  applyBoardEvent,
  applyColumnPage,
  boardColumns,
  boardFromResponse,
  unloadedCount,
  type BoardState,
} from './board.js';

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

function card(over: Partial<BoardCard> = {}): BoardCard {
  return { ...BOARD_CARD_FIXTURE, ticket_id: uuid(), session_id: null, ...over };
}
const done = (minute: number, over: Partial<BoardCard> = {}) =>
  card({
    column: 'done',
    status: 'done',
    updated_at: `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    ...over,
  });

/** A board whose Done column sent `first` of `total` cards. */
function pagedBoard(first: BoardCard[], total: number, others: BoardCard[] = []): BoardState {
  const res: BoardResponse = {
    columns: [
      { id: 'queued', title: 'Queued', kind: 'queued', cards: [] },
      { id: 'implementing', title: 'Implementing', kind: 'agent', cards: others },
      {
        id: 'done',
        title: 'Done',
        kind: 'terminal',
        cards: first,
        total,
        next_cursor: total > first.length ? 'c1' : null,
      },
    ],
    last_event_id: 10,
  };
  return boardFromResponse(res);
}

const doneCol = (s: BoardState) => boardColumns(s).find((c) => c.id === 'done')!;
const ids = (cards: BoardCard[]) => cards.map((c) => c.ticket_id);

describe('a paged Done column', () => {
  it('counts the cards still on the server in its total', () => {
    const s = pagedBoard([done(5), done(4)], 7);
    expect(doneCol(s)).toMatchObject({ total: 7, more: true });
    expect(doneCol(s).cards).toHaveLength(2);
    expect(unloadedCount(s)).toBe(5);
    expect(boardColumns(s).find((c) => c.id === 'queued')).toMatchObject({ total: 0, more: false });
  });

  it('a whole column (no next_cursor) has no paging', () => {
    const res: BoardResponse = {
      columns: [{ id: 'done', title: 'Done', kind: 'terminal', cards: [done(1)] }],
      last_event_id: 1,
    };
    expect(boardFromResponse(res).paging).toBeUndefined();
  });

  it('merges a page after the loaded cards, without replacing the ones it has', () => {
    const a = done(5);
    const b = done(4);
    const s = pagedBoard([a, b], 4);
    const fresher = { ...b, title: 'newer from the stream' };
    const withEvent = { ...s, cards: new Map(s.cards).set(b.ticket_id, fresher) };
    const c = done(3);
    const page: BoardColumnPage = {
      column: 'done',
      cards: [{ ...b, title: 'stale copy' }, c, done(2)],
      next_cursor: null,
      total: 4,
      remaining: 0,
      last_event_id: 12,
    };
    const next = applyColumnPage(withEvent, page);
    expect(next.cards.get(b.ticket_id)!.title).toBe('newer from the stream');
    expect(ids(doneCol(next).cards)).toEqual([
      a.ticket_id,
      b.ticket_id,
      c.ticket_id,
      page.cards[2]!.ticket_id,
    ]);
    expect(doneCol(next)).toMatchObject({ total: 4, more: false });
    expect(next.paging!.get('done')).toEqual({ cursor: null, remaining: 0, asOf: 12 });
  });

  it('drops a page for a board that has no such paged column (a reload)', () => {
    const s = pagedBoard([done(5)], 1);
    const page: BoardColumnPage = {
      column: 'other',
      cards: [done(1)],
      next_cursor: null,
      total: 1,
      remaining: 0,
      last_event_id: 3,
    };
    expect(applyColumnPage(s, page)).toBe(s);
  });

  it('a ticket finishing while the board is open goes to the top of Done; the total counts it', () => {
    const live = card({
      column: 'implementing',
      status: 'running',
      updated_at: '2026-12-01T09:00:00.000Z',
    });
    const s = pagedBoard([done(5), done(4)], 9, [live]);
    const moved = applyBoardEvent(s, {
      ...BOARD_SSE_FIXTURES['card.moved'],
      id: 11,
      ts: '2026-12-01T11:00:00.000Z',
      ticket_id: live.ticket_id,
      from: 'implementing',
      to: 'done',
    });
    expect(doneCol(moved).cards[0]!.ticket_id).toBe(live.ticket_id);
    expect(doneCol(moved).total).toBe(10);
    // Its card.upserted after the move: no duplicate, still counted once.
    const upserted = applyBoardEvent(moved, {
      ...BOARD_SSE_FIXTURES['card.upserted'],
      id: 12,
      ticket_id: live.ticket_id,
      card: { ...live, column: 'done', status: 'done', updated_at: '2026-12-01T11:00:00.000Z' },
    });
    expect(doneCol(upserted).total).toBe(10);
    expect(doneCol(upserted).cards.filter((c) => c.ticket_id === live.ticket_id)).toHaveLength(1);
  });

  it('an unloaded Done card that changes comes out of the unloaded count', () => {
    const s = pagedBoard([done(5)], 4);
    const old = done(1, { updated_at: '2026-12-02T10:00:00.000Z' });
    const next = applyBoardEvent(s, {
      ...BOARD_SSE_FIXTURES['card.upserted'],
      id: 11,
      ticket_id: old.ticket_id,
      card: old,
    });
    expect(doneCol(next)).toMatchObject({ total: 4 });
    expect(doneCol(next).cards[0]!.ticket_id).toBe(old.ticket_id);
    expect(next.paging!.get('done')!.remaining).toBe(2);
  });

  it('an unloaded Done card that is reopened leaves the column', () => {
    const s = pagedBoard([done(5)], 4);
    const id = uuid();
    const moved = applyBoardEvent(s, {
      ...BOARD_SSE_FIXTURES['card.moved'],
      id: 11,
      ticket_id: id,
      from: 'done',
      to: 'implementing',
    });
    expect(doneCol(moved).total).toBe(3);
    const upserted = applyBoardEvent(moved, {
      ...BOARD_SSE_FIXTURES['card.upserted'],
      id: 12,
      ticket_id: id,
      card: card({ ticket_id: id, column: 'implementing', status: 'running' }),
    });
    expect(doneCol(upserted).total).toBe(3);
    expect(boardColumns(upserted).find((c) => c.id === 'implementing')!.total).toBe(1);
  });

  it('an event the page already counted (at or below its snapshot) is not counted twice', () => {
    const s = pagedBoard([done(5)], 4);
    const paged = applyColumnPage(s, {
      column: 'done',
      cards: [done(4)],
      next_cursor: 'c2',
      total: 4,
      remaining: 1,
      last_event_id: 20,
    });
    const old = done(1);
    const next = applyBoardEvent(paged, {
      ...BOARD_SSE_FIXTURES['card.upserted'],
      id: 15,
      ticket_id: old.ticket_id,
      card: old,
    });
    expect(next.paging!.get('done')!.remaining).toBe(1);
    expect(next.cards.has(old.ticket_id)).toBe(true);
  });

  it('breaks a tie in Done by ticket id, as the server pages it', () => {
    const at = '2026-12-01T10:00:00.000Z';
    const b = card({
      ticket_id: '00000000-0000-4000-8000-00000000000b',
      column: 'done',
      updated_at: at,
    });
    const a = card({
      ticket_id: '00000000-0000-4000-8000-00000000000a',
      column: 'done',
      updated_at: at,
    });
    const s = pagedBoard([b, a], 2);
    expect(ids(doneCol(s).cards)).toEqual([a.ticket_id, b.ticket_id]);
  });
});
