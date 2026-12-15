import { z } from 'zod';
import { BoardCardSchema, type BoardCard } from './rest.js';

// 11-web-ui §Board filters, sort and paging; 10-contracts §Board paging. A terminal column (Done:
// finished, cancelled, failed and lost tickets) only grows, so GET /api/board sends its first
// page and GET /api/board/columns/:id the next ones. Order: most recent activity first
// (`updated_at` desc), ticket id ascending on a tie. The cursor is the last card's key (keyset), so
// cards that change or arrive at the top never shift the pages after it.

/** Cards per server page of a terminal column (GET /api/board and the column page's default). */
export const BOARD_TERMINAL_PAGE_SIZE = 50;
/** The most a column page request may ask for. */
export const BOARD_COLUMN_PAGE_MAX = 200;

/** A card's place in a terminal column. */
export interface BoardCursor {
  updated_at: string;
  ticket_id: string;
}

const CURSOR_SEP = '~';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The cursor after `card` (opaque to clients: pass it back as `?cursor=`). */
export function encodeBoardCursor(card: Pick<BoardCard, 'updated_at' | 'ticket_id'>): string {
  return `${card.updated_at}${CURSOR_SEP}${card.ticket_id}`;
}

/** The key of a cursor, or null when it isn't one. */
export function decodeBoardCursor(raw: string): BoardCursor | null {
  const at = raw.lastIndexOf(CURSOR_SEP);
  if (at <= 0) return null;
  const updated_at = raw.slice(0, at);
  const ticket_id = raw.slice(at + 1);
  if (!UUID_RE.test(ticket_id) || Number.isNaN(Date.parse(updated_at))) return null;
  return { updated_at: new Date(updated_at).toISOString(), ticket_id };
}

const ms = (t: string) => Date.parse(t);

/** Terminal column order: most recent activity first, then ticket id (a total order). */
export function compareTerminal(
  a: Pick<BoardCard, 'updated_at' | 'ticket_id'>,
  b: Pick<BoardCard, 'updated_at' | 'ticket_id'>,
): number {
  return (
    ms(b.updated_at) - ms(a.updated_at) ||
    (a.ticket_id < b.ticket_id ? -1 : a.ticket_id > b.ticket_id ? 1 : 0)
  );
}

/** `card` comes after the cursor in terminal order. */
export function afterCursor(
  card: Pick<BoardCard, 'updated_at' | 'ticket_id'>,
  cursor: BoardCursor,
): boolean {
  return compareTerminal(cursor, card) < 0;
}

/**
 * One page of a terminal column, cut from `sorted` (in `compareTerminal` order) after `cursor`
 * (null = the first page). `remaining`: cards after this page.
 */
export function pageOfColumn<T extends Pick<BoardCard, 'updated_at' | 'ticket_id'>>(
  sorted: readonly T[],
  cursor: BoardCursor | null,
  limit: number,
): { cards: T[]; next_cursor: string | null; total: number; remaining: number } {
  const rest = cursor === null ? sorted : sorted.filter((c) => afterCursor(c, cursor));
  const cards = rest.slice(0, limit);
  const remaining = rest.length - cards.length;
  const last = cards.at(-1);
  return {
    cards,
    next_cursor: remaining > 0 && last ? encodeBoardCursor(last) : null,
    total: sorted.length,
    remaining,
  };
}

/** GET /api/board/columns/:id?cursor=&limit= (a terminal column's next page). */
export const BoardColumnPageSchema = z.object({
  column: z.string().min(1),
  cards: z.array(BoardCardSchema),
  /** Pass back as `?cursor=` for the page after; null = this page ends the column. */
  next_cursor: z.string().nullable(),
  /** Every card in the column, at this page's snapshot. */
  total: z.number().int().nonnegative(),
  /** Cards after this page, at this page's snapshot. */
  remaining: z.number().int().nonnegative(),
  /** The board event id of the snapshot (events at or below it are already in the page). */
  last_event_id: z.number().int().nonnegative(),
});
export type BoardColumnPage = z.infer<typeof BoardColumnPageSchema>;
