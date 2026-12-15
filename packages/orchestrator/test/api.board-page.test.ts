// 11-web-ui §Board filters, sort and paging: GET /api/board sends the first page of the Done
// (terminal) column with its total and a cursor; GET /api/board/columns/:id the pages after it.
// The walk, the end of the list, the tie-break, bad input and the account scope. Needs `pnpm db:up`.
import {
  API_PATHS,
  BOARD_TERMINAL_PAGE_SIZE,
  BoardColumnPageSchema,
  BoardResponseSchema,
  type BoardCard,
} from '@conductor/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBoard } from '../src/api/queries.js';
import {
  HTTPS_URL,
  cookieOf,
  createUser,
  passwordAuth,
  startApi,
  type TestApi,
} from './auth/helpers.js';
import { useTestDatabase } from './db.js';

const db = useTestDatabase();
const PASSWORD = 'correct horse battery staple';
let api: TestApi | null = null;

afterEach(async () => {
  await api?.close();
  api = null;
});

async function signIn(t: TestApi) {
  const u = await createUser(db.pool, { password: PASSWORD });
  const res = await t.send('POST', API_PATHS.authLogin, {
    body: { email: u.email, password: PASSWORD },
  });
  expect(res.status).toBe(200);
  return { cookie: cookieOf(res), accountId: u.accountId };
}

/**
 * `n` finished tickets in one insert: cancelled (Done, no session) or with a failed session (Done,
 * badged). Every third shares its neighbour's `updated_at`, so the ticket id tie-break is used.
 */
async function finished(accountId: string, n: number, from = 0): Promise<string[]> {
  const r = await db.pool.query<{ id: string }>(
    'INSERT INTO ticket (account_id, repo, title, workflow_id, status, kind, updated_at) ' +
      "SELECT $1, 'github.com/acme/app', 'Old ' || g, 'conductor', 'cancelled', 'work', " +
      "timestamptz '2026-01-01' + make_interval(mins => (g / 3) * 3) " +
      'FROM generate_series($2::int, $3::int) g RETURNING id',
    [accountId, from, from + n - 1],
  );
  return r.rows.map((row) => row.id);
}

/** A live ticket (Queued: not paged). */
async function queued(accountId: string): Promise<string> {
  const r = await db.pool.query<{ id: string }>(
    'INSERT INTO ticket (account_id, repo, title, workflow_id, status, kind) ' +
      "VALUES ($1, 'github.com/acme/app', 'Live', 'conductor', 'ready', 'work') RETURNING id",
    [accountId],
  );
  return r.rows[0]!.id;
}

async function getJson(path: string, cookie: string) {
  const res = await api!.send('GET', path, { headers: { cookie } });
  return res;
}

const ids = (cards: BoardCard[]) => cards.map((c) => c.ticket_id);

describe('board paging', () => {
  it('sends the first Done page with its total, then walks every card once', async () => {
    api = await startApi({ db: db.pool, auth: passwordAuth(HTTPS_URL) });
    const a = await signIn(api);
    const all = await finished(a.accountId, 123);
    const live = await queued(a.accountId);

    const boardRes = await getJson(API_PATHS.board, a.cookie);
    expect(boardRes.status).toBe(200);
    const board = BoardResponseSchema.parse(boardRes.json);
    const done = board.columns.find((c) => c.kind === 'terminal')!;
    expect(done.cards).toHaveLength(BOARD_TERMINAL_PAGE_SIZE);
    expect(done.total).toBe(123);
    expect(done.next_cursor).toEqual(expect.any(String));
    // Other columns are whole and carry no paging fields.
    const queue = board.columns.find((c) => c.id === 'queued')!;
    expect(ids(queue.cards)).toEqual([live]);
    expect(queue.total).toBeUndefined();
    expect(queue.next_cursor).toBeUndefined();

    // Walk the rest, 40 at a time: every Done card exactly once, in the full board's order.
    const seen = ids(done.cards);
    let cursor = done.next_cursor;
    let last = null as ReturnType<typeof BoardColumnPageSchema.parse> | null;
    while (cursor) {
      const res = await getJson(
        `${API_PATHS.boardColumn(done.id)}?cursor=${encodeURIComponent(cursor)}&limit=40`,
        a.cookie,
      );
      expect(res.status).toBe(200);
      last = BoardColumnPageSchema.parse(res.json);
      expect(last.total).toBe(123);
      expect(last.remaining).toBe(123 - seen.length - last.cards.length);
      seen.push(...ids(last.cards));
      cursor = last.next_cursor;
    }
    expect(last).toMatchObject({ next_cursor: null, remaining: 0 });
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...all].sort());
    // MCP's whole board: the same order, unpaged.
    const whole = await loadBoard(db.pool, a.accountId);
    const wholeDone = whole.columns.find((c) => c.kind === 'terminal')!;
    expect(ids(wholeDone.cards)).toEqual(seen);
    expect(wholeDone.total).toBeUndefined();

    // A cursor at the very last card: an empty last page.
    const end = await getJson(
      `${API_PATHS.boardColumn(done.id)}?cursor=${encodeURIComponent(
        `${wholeDone.cards.at(-1)!.updated_at}~${wholeDone.cards.at(-1)!.ticket_id}`,
      )}`,
      a.cookie,
    );
    expect(BoardColumnPageSchema.parse(end.json)).toMatchObject({
      cards: [],
      next_cursor: null,
      remaining: 0,
      total: 123,
    });
  });

  it('a ticket finished after the first page shows above the cursor, not on a later page', async () => {
    api = await startApi({ db: db.pool, auth: passwordAuth(HTTPS_URL) });
    const a = await signIn(api);
    await finished(a.accountId, 60);
    const first = BoardResponseSchema.parse((await getJson(API_PATHS.board, a.cookie)).json);
    const done = first.columns.find((c) => c.kind === 'terminal')!;
    const fresh = await queued(a.accountId);
    await db.pool.query(
      "UPDATE ticket SET status = 'cancelled', updated_at = now() WHERE id = $1",
      [fresh],
    );
    const next = BoardColumnPageSchema.parse(
      (
        await getJson(
          `${API_PATHS.boardColumn(done.id)}?cursor=${encodeURIComponent(done.next_cursor!)}`,
          a.cookie,
        )
      ).json,
    );
    expect(next.cards).toHaveLength(10);
    expect(ids(next.cards)).not.toContain(fresh);
    expect(next.total).toBe(61);
    const again = BoardResponseSchema.parse((await getJson(API_PATHS.board, a.cookie)).json);
    expect(again.columns.find((c) => c.kind === 'terminal')!.cards[0]!.ticket_id).toBe(fresh);
  });

  it('a column that fits in one page has no cursor', async () => {
    api = await startApi({ db: db.pool, auth: passwordAuth(HTTPS_URL) });
    const a = await signIn(api);
    await finished(a.accountId, 3);
    const board = BoardResponseSchema.parse((await getJson(API_PATHS.board, a.cookie)).json);
    expect(board.columns.find((c) => c.kind === 'terminal')).toMatchObject({
      total: 3,
      next_cursor: null,
    });
  });

  it('refuses a bad cursor or limit, and a column that is unknown or not paged', async () => {
    api = await startApi({ db: db.pool, auth: passwordAuth(HTTPS_URL) });
    const a = await signIn(api);
    const done = API_PATHS.boardColumn('done');
    expect((await getJson(`${done}?cursor=nope`, a.cookie)).status).toBe(400);
    expect((await getJson(`${done}?limit=0`, a.cookie)).status).toBe(400);
    expect((await getJson(`${done}?limit=x`, a.cookie)).status).toBe(400);
    expect((await getJson(API_PATHS.boardColumn('nope'), a.cookie)).status).toBe(404);
    expect((await getJson(API_PATHS.boardColumn('queued'), a.cookie)).status).toBe(404);
    expect((await api.send('GET', done)).status).toBe(401);
  });

  it('pages only the signed-in account’s tickets', async () => {
    api = await startApi({ db: db.pool, auth: passwordAuth(HTTPS_URL) });
    const a = await signIn(api);
    const b = await signIn(api);
    await finished(a.accountId, 5);
    const mine = await finished(b.accountId, 2, 100);
    const page = BoardColumnPageSchema.parse(
      (await getJson(API_PATHS.boardColumn('done'), b.cookie)).json,
    );
    expect(page.total).toBe(2);
    expect([...ids(page.cards)].sort()).toEqual([...mine].sort());
  });
});
