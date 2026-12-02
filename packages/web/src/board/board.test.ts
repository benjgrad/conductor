import {
  BOARD_CARD_FIXTURE,
  BOARD_SSE_FIXTURES,
  type BoardCard,
  type BoardResponse,
} from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import {
  applyBoardEvent,
  boardColumns,
  boardFromResponse,
  EMPTY_BOARD,
  NOTICES_MAX,
  type BoardState,
} from './board.js';

const SESSION = BOARD_SSE_FIXTURES['session.status'].session_id;
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

function card(over: Partial<BoardCard> = {}): BoardCard {
  return {
    ...BOARD_CARD_FIXTURE,
    ticket_id: uuid(),
    session_id: over.status ? uuid() : null,
    ...over,
  };
}

function boardOf(...cards: BoardCard[]): BoardState {
  return { ...EMPTY_BOARD, cards: new Map(cards.map((c) => [c.ticket_id, c])) };
}

const titles = (cards: BoardCard[]) => cards.map((c) => c.title);
const col = (s: BoardState, id: string) => boardColumns(s).find((c) => c.id === id)!.cards;

describe('columns (ADR-0010: the conductor states, Queued first)', () => {
  it('defaults to conductor v1’s columns, in order', () => {
    expect(boardColumns(EMPTY_BOARD).map((c) => [c.id, c.title])).toEqual([
      ['backlog', 'Backlog'],
      ['queued', 'Queued'],
      ['planning', 'Planning'],
      ['implementing', 'Implementing'],
      ['needs_input', 'Needs input'],
      ['waiting_external', 'Waiting external'],
      ['done', 'Done'],
    ]);
  });

  it('takes the columns and cards from GET /api/board', () => {
    const c = card({ status: 'running', column: 'build', title: 'x' });
    const res: BoardResponse = {
      columns: [
        { id: 'queued', title: 'Queued', kind: 'queued', cards: [] },
        { id: 'build', title: 'Build it', kind: 'agent', cards: [c] },
      ],
      last_event_id: 7,
    };
    const s = boardFromResponse(res);
    expect(boardColumns(s).map((x) => [x.id, x.title, titles(x.cards)])).toEqual([
      ['queued', 'Queued', []],
      ['build', 'Build it', ['x']],
    ]);
    expect(s.lastEventId).toBe(7);
  });

  it('every card in exactly one column; an unknown column id falls back to Queued', () => {
    const cards = [
      card({ title: 'new' }),
      card({ status: 'running', column: 'implementing', title: 'impl' }),
      card({ status: 'done', column: 'done', title: 'done', badges: ['failed'] }),
      card({ status: 'running', column: 'nope', title: 'odd' }),
    ];
    const cols = boardColumns(boardOf(...cards));
    expect(cols.reduce((sum, c) => sum + c.cards.length, 0)).toBe(cards.length);
    expect(titles(col(boardOf(...cards), 'queued'))).toEqual(['new', 'odd']);
    expect(titles(col(boardOf(...cards), 'done'))).toEqual(['done']);
  });

  it('sorts by kind: human by oldest question, queued by priority then age, agent and event by age', () => {
    const t = (h: number) => `2026-10-22T${String(h).padStart(2, '0')}:00:00.000Z`;
    const ask = (title: string, askedAt: string, createdAt: string) =>
      card({
        status: 'needs_input',
        column: 'needs_input',
        title,
        created_at: createdAt,
        input_request: {
          id: uuid(),
          session_id: uuid(),
          kind: 'agent_question',
          question: title,
          created_at: askedAt,
          answer: null,
          answered_by: null,
          answered_at: null,
        },
      });
    const s = boardOf(
      ask('b', t(12), t(9)),
      ask('a', t(11), t(10)),
      card({ title: 'q-old', created_at: t(1) }),
      card({ title: 'q-urgent', priority: 1, created_at: t(3) }),
      // Agent columns go by ticket age; a fresher updated_at must not win.
      card({
        status: 'running',
        column: 'implementing',
        title: 'r-new',
        created_at: t(5),
        updated_at: t(2),
      }),
      card({
        status: 'running',
        column: 'implementing',
        title: 'r-old',
        created_at: t(1),
        updated_at: t(9),
      }),
      card({
        status: 'waiting_external',
        column: 'waiting_external',
        title: 'w-young',
        created_at: t(4),
      }),
      card({
        status: 'waiting_external',
        column: 'waiting_external',
        title: 'w-old',
        created_at: t(2),
      }),
    );
    expect(titles(col(s, 'needs_input'))).toEqual(['a', 'b']);
    expect(titles(col(s, 'queued'))).toEqual(['q-urgent', 'q-old']);
    expect(titles(col(s, 'implementing'))).toEqual(['r-old', 'r-new']);
    expect(titles(col(s, 'waiting_external'))).toEqual(['w-old', 'w-young']);
  });

  it('done: most recent activity first', () => {
    const t = (h: number) => `2026-10-22T${String(h).padStart(2, '0')}:00:00.000Z`;
    const s = boardOf(
      card({ status: 'done', column: 'done', title: 'd-old', created_at: t(9), updated_at: t(1) }),
      card({ status: 'done', column: 'done', title: 'd-new', created_at: t(1), updated_at: t(5) }),
    );
    expect(titles(col(s, 'done'))).toEqual(['d-new', 'd-old']);
  });

  it('agent columns: equal ages fall back to ticket_id, so the order is total', () => {
    const at = '2026-10-22T10:00:00.000Z';
    const a = card({ status: 'running', column: 'implementing', title: 'a', created_at: at });
    const b = card({ status: 'running', column: 'implementing', title: 'b', created_at: at });
    const [lo, hi] = a.ticket_id < b.ticket_id ? [a, b] : [b, a];
    expect(titles(col(boardOf(hi, lo), 'implementing'))).toEqual([lo.title, hi.title]);
    expect(titles(col(boardOf(lo, hi), 'implementing'))).toEqual([lo.title, hi.title]);
  });

  it('queued: hand-ordered cards first (06 §Queue order), then priority then age', () => {
    const t = (h: number) => `2026-10-22T${String(h).padStart(2, '0')}:00:00.000Z`;
    const s = boardOf(
      card({ title: 'urgent', priority: 0, created_at: t(1) }),
      card({ title: 'second', queue_position: 2, created_at: t(2) }),
      card({ title: 'first', queue_position: 1, priority: 4, created_at: t(3) }),
    );
    expect(titles(col(s, 'queued'))).toEqual(['first', 'second', 'urgent']);
  });
});

describe('applyBoardEvent', () => {
  const running = card({
    status: 'running',
    column: 'implementing',
    session_id: SESSION,
    ticket_id: BOARD_SSE_FIXTURES['card.moved'].ticket_id,
    workflow_state: 'implementing',
  });

  it('card.upserted adds a card (the create-ticket path)', () => {
    const s = applyBoardEvent(EMPTY_BOARD, BOARD_SSE_FIXTURES['card.upserted']);
    expect(col(s, 'queued')).toEqual([BOARD_CARD_FIXTURE]);
    expect(s.lastEventId).toBe(100);
  });

  it('session.status updates status and state, not the column (status is a badge)', () => {
    const s = applyBoardEvent(boardOf(running), BOARD_SSE_FIXTURES['session.status']);
    expect(s.cards.get(running.ticket_id)).toMatchObject({
      status: 'needs_input',
      workflow_state: 'needs_input',
      column: 'implementing',
    });
  });

  it("UXR-30: session.status to a new state drops the old state's title until card.upserted", () => {
    const titled = { ...running, state_title: 'Implementing' };
    const s = applyBoardEvent(boardOf(titled), BOARD_SSE_FIXTURES['session.status']);
    expect(s.cards.get(running.ticket_id)!.state_title).toBeNull();
    const same = { ...BOARD_SSE_FIXTURES['session.status'], workflow_state: 'implementing' };
    const kept = applyBoardEvent(boardOf(titled), same);
    expect(kept.cards.get(running.ticket_id)!.state_title).toBe('Implementing');
  });

  it('card.moved sets the column', () => {
    const s = applyBoardEvent(boardOf(running), BOARD_SSE_FIXTURES['card.moved']);
    expect(col(s, 'needs_input').map((c) => c.ticket_id)).toEqual([running.ticket_id]);
    // The "Time in column" sort counts from the move.
    expect(s.cards.get(running.ticket_id)?.column_entered_at).toBe(
      BOARD_SSE_FIXTURES['card.moved'].ts,
    );
  });

  it('input.requested / input.answered set and clear the question badge', () => {
    let s = applyBoardEvent(boardOf(running), BOARD_SSE_FIXTURES['input.requested']);
    expect(s.cards.get(running.ticket_id)?.input_request).toMatchObject({
      question: 'Which DB should I target?',
      kind: 'agent_question',
    });
    s = applyBoardEvent(s, BOARD_SSE_FIXTURES['input.answered']);
    expect(s.cards.get(running.ticket_id)?.input_request).toBeNull();
  });

  it('input.requested carries the notify decision (ADR-0037 P6) only when present', () => {
    const notify = { via: 'ask_user', mode: 'once', decision: 'silent' } as const;
    const s = applyBoardEvent(boardOf(running), {
      ...BOARD_SSE_FIXTURES['input.requested'],
      notify,
    });
    expect(s.cards.get(running.ticket_id)?.input_request?.notify).toEqual(notify);
    const legacy = applyBoardEvent(boardOf(running), BOARD_SSE_FIXTURES['input.requested']);
    expect('notify' in legacy.cards.get(running.ticket_id)!.input_request!).toBe(false);
  });

  it('card.badge toggles the build-slot badge', () => {
    let s = applyBoardEvent(boardOf(running), BOARD_SSE_FIXTURES['card.badge']);
    expect(s.cards.get(running.ticket_id)?.badges).toEqual(['waiting_for_build_slot']);
    s = applyBoardEvent(s, { ...BOARD_SSE_FIXTURES['card.badge'], id: 200, on: false });
    expect(s.cards.get(running.ticket_id)?.badges).toEqual([]);
  });

  it('transition.notified keeps the last NOTICES_MAX notices, not touching cards', () => {
    const ev = BOARD_SSE_FIXTURES['transition.notified'];
    let s = applyBoardEvent(boardOf(running), ev);
    expect(s.notices).toEqual([
      {
        id: ev.id,
        session_id: ev.session_id,
        ticket_id: ev.ticket_id,
        title: ev.title,
        body: ev.body,
        tag: ev.tag,
      },
    ]);
    expect(s.cards).toEqual(boardOf(running).cards);
    expect(s.lastEventId).toBe(ev.id);
    for (let i = 1; i <= NOTICES_MAX + 5; i++) {
      s = applyBoardEvent(s, { ...ev, id: ev.id + i });
    }
    expect(s.notices).toHaveLength(NOTICES_MAX);
    expect(s.notices!.at(-1)!.id).toBe(ev.id + NOTICES_MAX + 5);
    // A later card event keeps the notices.
    s = applyBoardEvent(s, { ...BOARD_SSE_FIXTURES['card.badge'], id: 1000 });
    expect(s.notices).toHaveLength(NOTICES_MAX);
    // A replay is dropped.
    expect(applyBoardEvent(s, ev)).toBe(s);
  });

  it('activity on a card (status, upsert) does not reorder an agent column', () => {
    const t = (h: number) => `2026-10-22T${String(h).padStart(2, '0')}:00:00.000Z`;
    const older = card({
      status: 'running',
      column: 'implementing',
      workflow_state: 'implementing',
      session_id: SESSION,
      title: 'older',
      created_at: t(1),
      updated_at: t(1),
    });
    const newer = card({
      status: 'running',
      column: 'implementing',
      workflow_state: 'implementing',
      title: 'newer',
      created_at: t(2),
      updated_at: t(2),
    });
    let s = boardOf(newer, older);
    expect(titles(col(s, 'implementing'))).toEqual(['older', 'newer']);
    s = applyBoardEvent(s, {
      ...BOARD_SSE_FIXTURES['session.status'],
      id: 500,
      session_id: SESSION,
      to: 'running',
      workflow_state: 'implementing',
      ts: t(20),
    });
    expect(s.cards.get(older.ticket_id)!.updated_at).toBe(t(20));
    expect(titles(col(s, 'implementing'))).toEqual(['older', 'newer']);
    s = applyBoardEvent(s, {
      ...BOARD_SSE_FIXTURES['card.upserted'],
      id: 501,
      ticket_id: older.ticket_id,
      card: { ...older, updated_at: t(21), badges: ['waiting_for_build_slot'] },
    });
    expect(titles(col(s, 'implementing'))).toEqual(['older', 'newer']);
  });

  it('drops replayed events at or below lastEventId', () => {
    const s = { ...boardOf(running), lastEventId: 102 };
    expect(applyBoardEvent(s, BOARD_SSE_FIXTURES['session.status'])).toBe(s);
  });
});
