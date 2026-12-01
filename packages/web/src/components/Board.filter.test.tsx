// @vitest-environment jsdom
// 11-web-ui §Board filters, sort and paging: long titles are clamped (the full one is the title
// tooltip), long columns page by BOARD_PAGE_SIZE, and one toolbar filters and sorts every column.
import { BOARD_CARD_FIXTURE, type BoardCard } from '@conductor/shared';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.js';
import type { BoardState } from '../board/board.js';
import { BOARD_PAGE_SIZE } from '../board/board-view.js';
import { mockViewport, type MockViewport } from '../test/match-media.js';
import { Board } from './Board.js';
import { boardSortKey, readSort, writeSort } from './board-layout.js';

beforeEach(() => localStorage.clear());
afterEach(cleanup);

function card(n: number, over: Partial<BoardCard> = {}): BoardCard {
  const hex = n.toString(16).padStart(12, '0');
  return {
    ...BOARD_CARD_FIXTURE,
    ticket_id: `a1000000-0000-4000-8000-${hex}`,
    session_id: `b2000000-0000-4000-8000-${hex}`,
    status: 'done',
    column: 'done',
    title: `Card ${n}`,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 0, 2, 0, n)).toISOString(),
    column_entered_at: new Date(Date.UTC(2026, 0, 2, 0, n)).toISOString(),
    ...over,
  };
}

const board = (cards: BoardCard[]): BoardState => ({
  cards: new Map(cards.map((c) => [c.ticket_id, c])),
  lastEventId: 0,
});

const renderBoard = (cards: BoardCard[], api?: ApiClient) =>
  render(
    <Board
      board={board(cards)}
      selectedSessionId={null}
      onSelect={() => {}}
      {...(api ? { api } : {})}
    />,
  );

const column = (id: string) => document.querySelector(`[data-column="${id}"]`) as HTMLElement;
const titles = (id: string) =>
  [...column(id).querySelectorAll('.card-title')].map((e) => e.textContent);
const count = (id: string) => column(id).querySelector('h2 .count')!.textContent;

describe('card titles (no sideways scroll)', () => {
  it('the card button carries the full title as its tooltip', () => {
    const long = `Fix ${'x'.repeat(300)}`;
    renderBoard([card(1, { title: long })]);
    const button = screen.getByText(long).closest('button')!;
    expect(button.getAttribute('title')).toBe(long);
    expect(button.querySelector('.card-title')).not.toBeNull();
  });
});

describe('paging', () => {
  it('a 60-card column shows 25, then 25 more, then the last 10', () => {
    const cards = Array.from({ length: 60 }, (_, i) => card(i + 1));
    renderBoard(cards);
    expect(titles('done')).toHaveLength(BOARD_PAGE_SIZE);
    // Done is most recent first: the newest card leads.
    expect(titles('done')[0]).toBe('Card 60');
    expect(count('done')).toBe('60');
    fireEvent.click(screen.getByRole('button', { name: 'Show 25 more (35 left)' }));
    expect(titles('done')).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: 'Show 10 more (10 left)' }));
    expect(titles('done')).toHaveLength(60);
    expect(screen.queryByRole('button', { name: /^Show \d+ more/ })).toBeNull();
  });

  it('a new filter starts over at the first page', () => {
    renderBoard(Array.from({ length: 60 }, (_, i) => card(i + 1)));
    fireEvent.click(screen.getByRole('button', { name: 'Show 25 more (35 left)' }));
    expect(titles('done')).toHaveLength(50);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter cards' }), {
      target: { value: 'card' },
    });
    expect(titles('done')).toHaveLength(25);
  });
});

describe('filters', () => {
  const cards = () => [
    card(1, { title: 'Fix login', kind: 'work', repo: 'github.com/acme/app', priority: 1 }),
    card(2, { title: 'Plan holiday', kind: 'personal', repo: 'github.com/me/life', priority: 3 }),
    card(3, {
      title: 'Fix logout',
      kind: 'work',
      repo: 'github.com/acme/api',
      priority: 3,
      external_ref: 'PROJ-7',
    }),
  ];

  it('the keyword filter hides what does not match; the heading says n/total; Clear restores', () => {
    renderBoard(cards());
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter cards' }), {
      target: { value: 'FIX' },
    });
    expect(titles('done').sort()).toEqual(['Fix login', 'Fix logout']);
    expect(count('done')).toContain('2/3');
    expect(within(column('done')).getByText('2 of 3 shown')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Showing 2 of 3');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter cards' }), {
      target: { value: 'proj-7' },
    });
    expect(titles('done')).toEqual(['Fix logout']);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(titles('done')).toHaveLength(3);
    expect(count('done')).toBe('3');
  });

  it('kind, repo and priority filter', () => {
    renderBoard(cards());
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by kind' }), {
      target: { value: 'personal' },
    });
    expect(titles('done')).toEqual(['Plan holiday']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by kind' }), {
      target: { value: 'all' },
    });
    const repo = screen.getByRole('combobox', { name: 'Filter by repo' });
    expect(
      within(repo)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All', 'acme/api', 'acme/app', 'me/life']);
    fireEvent.change(repo, { target: { value: 'github.com/acme/app' } });
    expect(titles('done')).toEqual(['Fix login']);
    fireEvent.change(repo, { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by priority' }), {
      target: { value: '3' },
    });
    expect(titles('done').sort()).toEqual(['Fix logout', 'Plan holiday']);
  });

  it('a column with cards but no match says so', () => {
    renderBoard(cards());
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter cards' }), {
      target: { value: 'nothing-like-this' },
    });
    expect(within(column('done')).getByText('No cards match the filters')).toBeTruthy();
  });
});

describe('sort', () => {
  it('Priority orders every column most urgent first, and is remembered per workflow', () => {
    renderBoard([
      card(1, { priority: 4, title: 'Low' }),
      card(2, { priority: 1, title: 'Urgent' }),
      card(3, { priority: 2, title: 'High' }),
    ]);
    expect(titles('done')).toEqual(['High', 'Urgent', 'Low']); // most recent first
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort cards' }), {
      target: { value: 'priority' },
    });
    expect(titles('done')).toEqual(['Urgent', 'High', 'Low']);
    expect(readSort('conductor')).toBe('priority');
    cleanup();
    renderBoard([
      card(1, { priority: 4, title: 'Low' }),
      card(2, { priority: 1, title: 'Urgent' }),
    ]);
    expect(titles('done')).toEqual(['Urgent', 'Low']);
  });

  it('Time in column puts the longest-waiting card first', () => {
    renderBoard([
      card(1, { title: 'Recent', column_entered_at: '2026-03-01T00:00:00.000Z' }),
      card(2, { title: 'Old', column_entered_at: '2026-01-01T00:00:00.000Z' }),
    ]);
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort cards' }), {
      target: { value: 'time_in_column' },
    });
    expect(titles('done')).toEqual(['Old', 'Recent']);
  });

  it('readSort ignores an unknown stored value; writeSort forgets the default', () => {
    localStorage.setItem(boardSortKey('conductor'), 'bogus');
    expect(readSort('conductor')).toBe('default');
    writeSort('conductor', 'newest');
    expect(readSort('conductor')).toBe('newest');
    writeSort('conductor', 'default');
    expect(localStorage.getItem(boardSortKey('conductor'))).toBeNull();
  });
});

describe('queue reordering while the view is filtered or sorted', () => {
  const queued = (n: number) =>
    card(n, { column: 'queued', session_id: null, status: null, title: `Q${n}` });
  const fakeApi = () => {
    const resetQueueOrder = vi.fn(() => Promise.resolve({ ticket_ids: [], skipped: [] }));
    const api = {
      reorderQueue: vi.fn(() => Promise.resolve({ ticket_ids: [], skipped: [] })),
      resetQueueOrder,
    } as unknown as ApiClient;
    return { api, resetQueueOrder };
  };

  it('has no reorder handles and says why; back to column order, they return', () => {
    renderBoard([queued(1), queued(2)], fakeApi().api);
    expect(screen.getAllByRole('button', { name: /^Reorder: / })).toHaveLength(2);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter cards' }), {
      target: { value: 'Q' },
    });
    expect(screen.queryAllByRole('button', { name: /^Reorder: / })).toHaveLength(0);
    expect(within(column('queued')).getByText(/to reorder the queue/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort cards' }), {
      target: { value: 'newest' },
    });
    expect(screen.queryAllByRole('button', { name: /^Reorder: / })).toHaveLength(0);
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort cards' }), {
      target: { value: 'default' },
    });
    expect(screen.getAllByRole('button', { name: /^Reorder: / })).toHaveLength(2);
  });

  it('Reset to priority order still works while filtered', () => {
    const a = fakeApi();
    renderBoard([{ ...queued(1), queue_position: 1 }, queued(2)], a.api);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter cards' }), {
      target: { value: 'Q1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reset to priority order' }));
    expect(a.resetQueueOrder).toHaveBeenCalledOnce();
  });
});

describe('phone', () => {
  let viewport: MockViewport;
  beforeEach(() => {
    viewport = mockViewport(375);
  });
  afterEach(() => viewport.restore());

  it('folds the toolbar into "Filter & sort"; the filter applies to the visible column', () => {
    renderBoard([card(1, { title: 'Alpha' }), card(2, { title: 'Beta' })]);
    const search = screen.getByRole('searchbox', { name: 'Filter cards' });
    expect(search.closest('details')?.querySelector('summary')?.textContent).toContain(
      'Filter & sort',
    );
    fireEvent.change(search, { target: { value: 'beta' } });
    expect(titles('done')).toEqual(['Beta']);
    // The switcher keeps the column's real count.
    expect(screen.getByRole('tab', { selected: true }).textContent).toContain('2');
  });
});
