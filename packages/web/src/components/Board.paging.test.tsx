// @vitest-environment jsdom
// 11-web-ui §Board filters, sort and paging: the Done column comes from the server a page at a
// time. useBoard + Board against a fake server that pages like the orchestrator (`pageOfColumn`):
// the heading counts every Done ticket, Show more reveals the loaded cards and then fetches the
// next page, and the walk reaches every card once.
import {
  BOARD_CARD_FIXTURE,
  compareTerminal,
  decodeBoardCursor,
  pageOfColumn,
  type BoardCard,
  type BoardResponse,
} from '@conductor/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.js';
import { useBoard } from '../board/hooks.js';
import { Board } from './Board.js';

beforeEach(() => localStorage.clear());
afterEach(cleanup);

function card(n: number): BoardCard {
  const hex = n.toString(16).padStart(12, '0');
  return {
    ...BOARD_CARD_FIXTURE,
    ticket_id: `a1000000-0000-4000-8000-${hex}`,
    session_id: `b2000000-0000-4000-8000-${hex}`,
    status: 'done',
    column: 'done',
    title: `Card ${n}`,
    // Pairs share a timestamp: the ticket id breaks the tie, on both sides.
    updated_at: new Date(Date.UTC(2026, 0, 2, 0, Math.floor(n / 2))).toISOString(),
  };
}

const PAGE = 50;

function fakeServer(total: number) {
  const done = Array.from({ length: total }, (_, i) => card(i + 1)).sort(compareTerminal);
  const pageCalls: string[] = [];
  const api = {
    getBoard: () => {
      const first = pageOfColumn(done, null, PAGE);
      const res: BoardResponse = {
        columns: [
          { id: 'queued', title: 'Queued', kind: 'queued', cards: [] },
          {
            id: 'done',
            title: 'Done',
            kind: 'terminal',
            cards: first.cards,
            total: first.total,
            next_cursor: first.next_cursor,
          },
        ],
        last_event_id: 1,
      };
      return Promise.resolve(res);
    },
    streamBoard: () => () => {},
    getBoardColumnPage: vi.fn((column: string, cursor: string) => {
      pageCalls.push(cursor);
      const page = pageOfColumn(done, decodeBoardCursor(cursor), PAGE);
      return Promise.resolve({ column, ...page, last_event_id: 1 });
    }),
  } as unknown as ApiClient;
  return { api, done, pageCalls };
}

function Harness({ api }: { api: ApiClient }) {
  const { board, loadMore, loading } = useBoard(api);
  return (
    <Board
      board={board}
      selectedSessionId={null}
      onSelect={() => {}}
      loadMore={loadMore}
      loading={loading}
    />
  );
}

const column = () => document.querySelector('[data-column="done"]') as HTMLElement;
const titles = () => [...column().querySelectorAll('.card-title')].map((e) => e.textContent);
const count = () => column().querySelector('h2 .count')!.textContent;
const more = () => screen.queryByRole('button', { name: /^Show \d+ more/ });

describe('a server-paged Done column', () => {
  it('counts every ticket, fetches pages on demand, and walks them all once', async () => {
    const { api, done, pageCalls } = fakeServer(120);
    render(<Harness api={api} />);
    await waitFor(() => expect(titles()).toHaveLength(25));
    expect(count()).toBe('120');
    expect(titles()[0]).toBe(done[0]!.title);

    // 50 are loaded: the next 25 are shown without a request.
    fireEvent.click(screen.getByRole('button', { name: 'Show 25 more (95 left)' }));
    expect(titles()).toHaveLength(50);
    expect(pageCalls).toHaveLength(0);

    // The loaded cards ran out: the next page is fetched.
    await act(() =>
      Promise.resolve(
        fireEvent.click(screen.getByRole('button', { name: 'Show 25 more (70 left)' })),
      ),
    );
    await waitFor(() => expect(titles()).toHaveLength(75));
    expect(pageCalls).toHaveLength(1);

    while (more()) {
      await act(() => Promise.resolve(fireEvent.click(more()!)));
    }
    await waitFor(() => expect(titles()).toHaveLength(120));
    expect(titles()).toEqual(done.map((c) => c.title));
    expect(new Set(titles()).size).toBe(120);
    expect(pageCalls).toHaveLength(2);
    expect(count()).toBe('120');
  });

  it('a Done column that fits in one page needs no request', async () => {
    const { api, pageCalls } = fakeServer(30);
    render(<Harness api={api} />);
    await waitFor(() => expect(count()).toBe('30'));
    fireEvent.click(screen.getByRole('button', { name: 'Show 5 more (5 left)' }));
    expect(titles()).toHaveLength(30);
    expect(more()).toBeNull();
    expect(pageCalls).toHaveLength(0);
  });
});
