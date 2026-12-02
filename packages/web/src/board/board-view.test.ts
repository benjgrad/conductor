import { BOARD_CARD_FIXTURE, type BoardCard } from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import {
  boardRepos,
  EMPTY_FILTER,
  enteredAt,
  isBoardSort,
  isFiltering,
  matchesFilter,
  repoLabel,
  sortCards,
  viewColumn,
  type BoardFilter,
} from './board-view.js';

const card = (id: string, over: Partial<BoardCard> = {}): BoardCard => ({
  ...BOARD_CARD_FIXTURE,
  ticket_id: id,
  ...over,
});
const ids = (cards: readonly BoardCard[]) => cards.map((c) => c.ticket_id);
const f = (over: Partial<BoardFilter>): BoardFilter => ({ ...EMPTY_FILTER, ...over });

describe('isFiltering', () => {
  it('is false for the empty filter and whitespace, true for any set field', () => {
    expect(isFiltering(EMPTY_FILTER)).toBe(false);
    expect(isFiltering(f({ text: '   ' }))).toBe(false);
    expect(isFiltering(f({ text: 'x' }))).toBe(true);
    expect(isFiltering(f({ kind: 'work' }))).toBe(true);
    expect(isFiltering(f({ repo: 'r' }))).toBe(true);
    expect(isFiltering(f({ priority: 1 }))).toBe(true);
  });
});

describe('matchesFilter', () => {
  const c = card('a', {
    title: 'Add /health endpoint',
    external_ref: 'PROJ-12',
    repo: 'github.com/acme/app',
    kind: 'work',
    priority: 2,
  });

  it('matches every word, case-insensitively, in the title, external ref or repo', () => {
    expect(matchesFilter(c, f({ text: '  HEALTH  ' }))).toBe(true);
    expect(matchesFilter(c, f({ text: 'proj-12' }))).toBe(true);
    expect(matchesFilter(c, f({ text: 'acme' }))).toBe(true);
    expect(matchesFilter(c, f({ text: 'health acme' }))).toBe(true);
    expect(matchesFilter(c, f({ text: 'health billing' }))).toBe(false);
  });

  it('a card without an external ref still matches on its title', () => {
    expect(matchesFilter({ ...c, external_ref: null }, f({ text: 'add' }))).toBe(true);
    expect(matchesFilter({ ...c, external_ref: null }, f({ text: 'proj' }))).toBe(false);
  });

  it('filters by kind, repo and priority, all at once', () => {
    expect(matchesFilter(c, f({ kind: 'work' }))).toBe(true);
    expect(matchesFilter(c, f({ kind: 'personal' }))).toBe(false);
    expect(matchesFilter({ ...c, kind: null }, f({ kind: 'work' }))).toBe(false);
    expect(matchesFilter(c, f({ repo: 'github.com/acme/app' }))).toBe(true);
    expect(matchesFilter(c, f({ repo: 'github.com/acme/other' }))).toBe(false);
    expect(matchesFilter(c, f({ priority: 2 }))).toBe(true);
    expect(matchesFilter(c, f({ priority: 3 }))).toBe(false);
    expect(matchesFilter(c, f({ kind: 'work', priority: 2, text: 'health' }))).toBe(true);
    expect(matchesFilter(c, f({ kind: 'work', priority: 1, text: 'health' }))).toBe(false);
  });
});

describe('sortCards', () => {
  const a = card('a', {
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-05T00:00:00.000Z',
    column_entered_at: '2026-01-04T00:00:00.000Z',
    priority: 3,
  });
  const b = card('b', {
    created_at: '2026-01-02T00:00:00.000Z',
    updated_at: '2026-01-03T00:00:00.000Z',
    column_entered_at: '2026-01-02T00:00:00.000Z',
    priority: 1,
  });
  const c = card('c', {
    created_at: '2026-01-03T00:00:00.000Z',
    updated_at: '2026-01-04T00:00:00.000Z',
    column_entered_at: '2026-01-03T00:00:00.000Z',
    priority: 3,
  });
  const input = [c, a, b];

  it('default keeps the column order and does not mutate', () => {
    const out = sortCards(input, 'default');
    expect(ids(out)).toEqual(['c', 'a', 'b']);
    expect(out).not.toBe(input);
  });

  it('time in column: longest in the column first', () => {
    expect(ids(sortCards(input, 'time_in_column'))).toEqual(['b', 'c', 'a']);
    expect(ids(input)).toEqual(['c', 'a', 'b']);
  });

  it('priority: most urgent first, ties oldest ticket first', () => {
    expect(ids(sortCards(input, 'priority'))).toEqual(['b', 'a', 'c']);
  });

  it('recently updated and newest ticket', () => {
    expect(ids(sortCards(input, 'updated'))).toEqual(['a', 'c', 'b']);
    expect(ids(sortCards(input, 'newest'))).toEqual(['c', 'b', 'a']);
  });

  it('ties are broken by ticket id, so the order is stable', () => {
    const x = card('x', { priority: 2 });
    const y = card('y', { priority: 2 });
    expect(ids(sortCards([y, x], 'priority'))).toEqual(['x', 'y']);
    expect(ids(sortCards([x, y], 'priority'))).toEqual(['x', 'y']);
  });

  it('a card without column_entered_at (an older server) uses updated_at', () => {
    const old = card('old', { updated_at: '2025-12-01T00:00:00.000Z' });
    delete (old as Partial<BoardCard>).column_entered_at;
    expect(enteredAt(old)).toBe('2025-12-01T00:00:00.000Z');
    expect(ids(sortCards([a, old], 'time_in_column'))).toEqual(['old', 'a']);
  });
});

describe('viewColumn', () => {
  it('filters, then sorts', () => {
    const cards = [
      card('a', { priority: 3, title: 'fix login' }),
      card('b', { priority: 1, title: 'fix logout' }),
      card('c', { priority: 2, title: 'docs' }),
    ];
    expect(ids(viewColumn(cards, f({ text: 'log' }), 'priority'))).toEqual(['b', 'a']);
    expect(ids(viewColumn(cards, EMPTY_FILTER, 'default'))).toEqual(['a', 'b', 'c']);
  });
});

describe('boardRepos / repoLabel / isBoardSort', () => {
  it('lists the repos once, sorted', () => {
    const cards = [
      card('a', { repo: 'z/x/y' }),
      card('b', { repo: 'a/b/c' }),
      card('c', { repo: 'z/x/y' }),
    ];
    expect(boardRepos(cards)).toEqual(['a/b/c', 'z/x/y']);
  });

  it('drops the host from a repo label', () => {
    expect(repoLabel('github.com/acme/app')).toBe('acme/app');
    expect(repoLabel('app')).toBe('app');
  });

  it('knows its sorts', () => {
    expect(isBoardSort('priority')).toBe(true);
    expect(isBoardSort('bogus')).toBe(false);
    expect(isBoardSort(3)).toBe(false);
  });
});
