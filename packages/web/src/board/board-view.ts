import type { BoardCard, TicketKind } from '@conductor/shared';

// 11-web-ui §Board filters, sort and paging: what the board shows of each column. Pure, so the
// rules are tested without rendering; the board's own column queries (board.ts) stay unfiltered,
// so counts that mean "work waiting" (attention, the phone's default column) never shrink.

/** Default = each column's own order (06 §Kanban columns); the rest override it for the view. */
export const BOARD_SORTS = ['default', 'time_in_column', 'priority', 'updated', 'newest'] as const;
export type BoardSort = (typeof BOARD_SORTS)[number];

export const BOARD_SORT_LABELS: Record<BoardSort, string> = {
  default: 'Column order',
  time_in_column: 'Time in column',
  priority: 'Priority',
  updated: 'Recently updated',
  newest: 'Newest ticket',
};

export function isBoardSort(v: unknown): v is BoardSort {
  return typeof v === 'string' && (BOARD_SORTS as readonly string[]).includes(v);
}

export interface BoardFilter {
  /** Words to find in the title, external ref or repo; case-insensitive, trimmed. */
  text: string;
  kind: TicketKind | 'all';
  /** A repo, or `'all'`. */
  repo: string;
  priority: number | 'all';
}

export const EMPTY_FILTER: BoardFilter = { text: '', kind: 'all', repo: 'all', priority: 'all' };

/** Cards a column shows at first, and how many more each "Show more" adds. */
export const BOARD_PAGE_SIZE = 25;

export function isFiltering(f: BoardFilter): boolean {
  return f.text.trim() !== '' || f.kind !== 'all' || f.repo !== 'all' || f.priority !== 'all';
}

/** Every word of `f.text` must appear in the title, the external ref or the repo. */
export function matchesFilter(card: BoardCard, f: BoardFilter): boolean {
  if (f.kind !== 'all' && card.kind !== f.kind) return false;
  if (f.repo !== 'all' && card.repo !== f.repo) return false;
  if (f.priority !== 'all' && card.priority !== f.priority) return false;
  const words = f.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [card.title, card.external_ref ?? '', card.repo].join('\n').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** When the card entered its column; an older server's card: its last update. */
export function enteredAt(card: BoardCard): string {
  return card.column_entered_at ?? card.updated_at;
}

const ms = (t: string) => Date.parse(t);
/** Oldest ticket first; the id makes the order total. */
const byAge = (a: BoardCard, b: BoardCard) =>
  ms(a.created_at) - ms(b.created_at) || a.ticket_id.localeCompare(b.ticket_id);

const SORTS: Record<Exclude<BoardSort, 'default'>, (a: BoardCard, b: BoardCard) => number> = {
  // Longest in the column first.
  time_in_column: (a, b) => ms(enteredAt(a)) - ms(enteredAt(b)) || byAge(a, b),
  // Most urgent (lowest number) first.
  priority: (a, b) => a.priority - b.priority || byAge(a, b),
  updated: (a, b) => ms(b.updated_at) - ms(a.updated_at) || byAge(a, b),
  newest: (a, b) => byAge(b, a),
};

/** `cards` in `sort` order; `default` keeps the given order. Never mutates `cards`. */
export function sortCards(cards: readonly BoardCard[], sort: BoardSort): BoardCard[] {
  return sort === 'default' ? [...cards] : [...cards].sort(SORTS[sort]);
}

/** What a column shows: its cards that match `f`, in `sort` order. */
export function viewColumn(
  cards: readonly BoardCard[],
  f: BoardFilter,
  sort: BoardSort,
): BoardCard[] {
  return sortCards(isFiltering(f) ? cards.filter((c) => matchesFilter(c, f)) : cards, sort);
}

/** The repos on the board, for the Repo filter: unique, sorted. */
export function boardRepos(cards: Iterable<BoardCard>): string[] {
  return [...new Set([...cards].map((c) => c.repo))].sort((a, b) => a.localeCompare(b));
}

/** A repo's short label: `github.com/acme/app` → `acme/app`. */
export function repoLabel(repo: string): string {
  const parts = repo.split('/');
  return parts.length >= 3 ? parts.slice(1).join('/') : repo;
}
