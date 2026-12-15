import { describe, expect, it } from 'vitest';
import {
  afterCursor,
  compareTerminal,
  decodeBoardCursor,
  encodeBoardCursor,
  pageOfColumn,
} from './board-page.js';
import { API_PATHS } from './rest.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const card = (n: number, at: string) => ({ ticket_id: id(n), updated_at: at });

describe('board cursor', () => {
  it('round-trips a card key', () => {
    const c = card(7, '2026-12-01T10:00:00.000Z');
    expect(decodeBoardCursor(encodeBoardCursor(c))).toEqual(c);
  });

  it('rejects what is not a cursor', () => {
    for (const raw of ['', 'x', '~' + id(1), '2026-12-01T10:00:00.000Z~nope', `soon~${id(1)}`]) {
      expect(decodeBoardCursor(raw)).toBeNull();
    }
  });

  it('puts the column id in the path (a route template keeps `:id`)', () => {
    expect(API_PATHS.boardColumn('done')).toBe('/api/board/columns/done');
    expect(API_PATHS.boardColumn(':id')).toBe('/api/board/columns/:id');
  });
});

describe('terminal order and pages', () => {
  const same = '2026-12-01T10:00:00.000Z';
  const cards = [
    card(3, same),
    card(1, same),
    card(9, '2026-12-02T10:00:00.000Z'),
    card(2, '2026-11-30T10:00:00.000Z'),
  ].sort(compareTerminal);

  it('sorts most recent first, ticket id on a tie', () => {
    expect(cards.map((c) => c.ticket_id)).toEqual([id(9), id(1), id(3), id(2)]);
  });

  it('a card at a tie is after the cursor only when its id is greater', () => {
    const cursor = decodeBoardCursor(encodeBoardCursor(card(1, same)))!;
    expect(afterCursor(card(3, same), cursor)).toBe(true);
    expect(afterCursor(card(1, same), cursor)).toBe(false);
    expect(afterCursor(card(9, '2026-12-02T10:00:00.000Z'), cursor)).toBe(false);
  });

  it('walks every card once, and the last page has no cursor', () => {
    const seen: string[] = [];
    let page = pageOfColumn(cards, null, 3);
    expect(page).toMatchObject({ total: 4, remaining: 1 });
    seen.push(...page.cards.map((c) => c.ticket_id));
    page = pageOfColumn(cards, decodeBoardCursor(page.next_cursor!), 3);
    expect(page).toMatchObject({ total: 4, remaining: 0, next_cursor: null });
    seen.push(...page.cards.map((c) => c.ticket_id));
    expect(seen).toEqual(cards.map((c) => c.ticket_id));
  });

  it('a cursor at the last card gives an empty last page', () => {
    const page = pageOfColumn(cards, decodeBoardCursor(encodeBoardCursor(cards.at(-1)!)), 3);
    expect(page).toEqual({ cards: [], next_cursor: null, total: 4, remaining: 0 });
  });

  it('a column that fits in one page has no cursor', () => {
    expect(pageOfColumn(cards, null, 4).next_cursor).toBeNull();
  });
});
