import type { BoardCard, InputRequestDto, SessionDetail } from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import {
  STATUS_REPORT_MAX,
  lastAssistantText,
  statusLine,
  statusReport,
  waitingOn,
  type CardLike,
} from './status.js';

const SID = '00000000-0000-4000-8000-000000000001';

const card = (over: Partial<BoardCard> = {}): CardLike & Pick<BoardCard, 'workflow_state'> => ({
  status: 'running',
  input_request: null,
  human_transitions: [],
  checking: null,
  workflow_state: 'implementing',
  ...over,
});

const question = (kind: InputRequestDto['kind'], text = 'Which colour?'): InputRequestDto => ({
  id: '00000000-0000-4000-8000-000000000002',
  session_id: SID,
  kind,
  question: text,
  created_at: '2026-11-03T10:00:00.000Z',
  answer: null,
  answered_by: null,
  answered_at: null,
});

const button = (name: string) => ({ name, title: name, goto: 'x', needs_text: false });

describe('waitingOn', () => {
  it('a running agent, and a running agent after its question was answered, wait on the agent', () => {
    expect(waitingOn(card())).toBe('agent');
  });

  it('an open question of any kind waits on you', () => {
    for (const kind of ['agent_question', 'budget_exceeded', 'machine_lost'] as const) {
      expect(waitingOn(card({ status: 'needs_input', input_request: question(kind) }))).toBe('you');
    }
  });

  it('a permission prompt waits on you on the board, even with buttons', () => {
    const permission = {
      request_id: SID,
      tool: 'Bash' as const,
      summary: 'rm -rf dist',
      expires_at: '2026-11-03T10:05:00.000Z',
      pending_count: 1,
    };
    expect(waitingOn(card({ permission }))).toBe('you_on_board');
  });

  it('buttons wait on you, unless every one needs a board approval', () => {
    const c = card({ status: 'needs_input', human_transitions: [button('merge'), button('back')] });
    expect(waitingOn(c)).toBe('you');
    expect(waitingOn(c, { gated: new Set(['merge']) })).toBe('you');
    expect(waitingOn(c, { gated: new Set(['merge', 'back']) })).toBe('you_on_board');
  });

  it('checks and outside events wait on checks', () => {
    const checking = { to: 'review', title: 'Review', phase: 'checks' as const };
    expect(waitingOn(card({ checking }))).toBe('checks');
    expect(waitingOn(card({ status: 'waiting_external' }))).toBe('checks');
  });

  it('queued, assigned and lost wait on a machine; done and failed on nobody', () => {
    expect(waitingOn(card({ status: null }))).toBe('machine');
    expect(waitingOn(card({ status: 'assigned' }))).toBe('machine');
    expect(waitingOn(card({ status: 'lost' }))).toBe('machine');
    expect(waitingOn(card({ status: 'done' }))).toBe('nobody');
    expect(waitingOn(card({ status: 'failed' }))).toBe('nobody');
    expect(waitingOn(card({ status: null }), { ticketStatus: 'cancelled' })).toBe('nobody');
  });

  it('06 §Backlog: a backlog ticket waits on nobody, and says how to queue it', () => {
    const c = card({ status: null });
    expect(waitingOn(c, { ticketStatus: 'backlog' })).toBe('nobody');
    expect(statusLine({ card: c, waiting: 'nobody', ticketStatus: 'backlog' })).toBe(
      'In the backlog: no agent picks it up until move_ticket sends it to the queue.',
    );
  });

  it('ADR-0048: a paused ticket waits on nobody, and names resume_ticket', () => {
    const c = card({ status: 'paused' });
    expect(waitingOn(c, { ticketStatus: 'in_progress' })).toBe('nobody');
    expect(statusLine({ card: c, waiting: 'nobody', ticketStatus: 'in_progress' })).toContain(
      'resume_ticket',
    );
  });

  it('ADR-0050: a usage-limit pause says when conductor resumes it, or that it waits for you', () => {
    const at = '2026-12-16T20:01:00.000Z';
    const limited = card({
      status: 'paused',
      paused: { reason: 'Claude usage limit reached', usage_limit: true, resumes_at: at },
    });
    expect(waitingOn(limited, { ticketStatus: 'in_progress' })).toBe('nobody');
    const line = statusLine({ card: limited, waiting: 'nobody', ticketStatus: 'in_progress' });
    expect(line).toContain('usage limit');
    expect(line).toContain(`automatically at ${at}`);
    expect(line).toContain('resume_ticket');
    const stuck = card({
      status: 'paused',
      paused: { reason: null, usage_limit: true, resumes_at: null },
    });
    expect(statusLine({ card: stuck, waiting: 'nobody', ticketStatus: 'in_progress' })).toContain(
      'waits for you',
    );
  });
});

describe('statusLine', () => {
  it('quotes the question, names the buttons, and gives the agent’s time in state', () => {
    const asked = card({ status: 'needs_input', input_request: question('agent_question') });
    expect(statusLine({ card: asked, waiting: 'you' })).toBe(
      'Waiting on you: the agent asks: "Which colour?"',
    );
    // A PR-ready summary through a question: true gate is a hand-off, not a question.
    const done = card({
      status: 'needs_input',
      input_request: question('agent_question', 'I fixed the only failing test.'),
    });
    expect(statusLine({ card: done, waiting: 'you', handoff: true })).toBe(
      'Waiting on you: the agent reports: "I fixed the only failing test."',
    );
    // ADR-0037 P8: a `handoff` request reads as ready for review, flag or no flag.
    const handedOff = card({
      status: 'needs_input',
      input_request: question('handoff', 'Added /health. Look at the route first.'),
    });
    expect(statusLine({ card: handedOff, waiting: 'you' })).toBe(
      'Ready for review: "Added /health. Look at the route first."',
    );
    // A setup that fails on the base branch too: the summary line, the source and the fix.
    const config = card({
      status: 'needs_input',
      input_request: question(
        'check_config',
        'Setup failed before any check ran: `git fetch -q origin` (from the repo checks override for github.com/x/app).\nIt failed (exit code 128)…',
      ),
    });
    expect(statusLine({ card: config, waiting: 'you' })).toBe(
      "Waiting on you: conductor's check config failed (not the branch). Setup failed before any " +
        'check ran: `git fetch -q origin` (from the repo checks override for github.com/x/app). ' +
        "Fix it with set_repo_checks (or the board's repo checks); the checks then re-run (or take_transition $retry_checks).",
    );
    // A cancel ends the session `failed`; the ticket says it was cancelled.
    expect(
      statusLine({
        card: card({ status: 'failed' }),
        waiting: 'nobody',
        ticketStatus: 'cancelled',
      }),
    ).toBe('Cancelled: nothing runs. reopen_ticket sends it back to the agent.');
    const stop = card({ status: 'needs_input', input_request: question('timeout', 'Timed out') });
    expect(statusLine({ card: stop, waiting: 'you', handoff: true })).toBe(
      'Waiting on you: a step timed out: "Timed out"',
    );
    const buttons = card({ status: 'needs_input', human_transitions: [button('approve')] });
    expect(statusLine({ card: buttons, waiting: 'you', stateTitle: 'Review' })).toContain(
      'Review: take one of approve',
    );
    expect(
      statusLine({
        card: card(),
        waiting: 'agent',
        stateTitle: 'Implementing',
        minutesInState: 12.4,
      }),
    ).toBe('The agent is working in Implementing (12 min so far).');
    expect(statusLine({ card: card({ status: 'failed' }), waiting: 'nobody' })).toContain(
      'reopen_ticket',
    );
  });
});

const detail = (over: Partial<SessionDetail> = {}): Parameters<typeof statusReport>[0] => ({
  card: {
    title: 'Laser helm sign-off',
    pr_url: 'https://github.com/acme/app/pull/7',
  } as BoardCard,
  context: { planning: { plan: '1. Draft the memo\n2. Send it', summary: 'Draft and send.' } },
  return_to: null,
  moves: [
    { at: '', from: null, to: 'planning', transition: null, reason: null, actor: null },
    {
      at: '',
      from: 'planning',
      to: 'implementing',
      transition: 'plan_ready',
      reason: null,
      actor: null,
    },
  ],
  spend_usd: 1.5,
  recent_output: [
    { session_id: SID, seq: 1, stream: 'assistant', text: 'Writing the memo now.', ts: '' },
    { session_id: SID, seq: 2, stream: 'tool_use', text: 'Edit memo.md', ts: '' },
  ],
  ...over,
});

describe('statusReport', () => {
  it('carries the status, plan summary, plan, moves, PR, spend and last words', () => {
    const r = statusReport(detail(), 'The agent is working in Implementing.');
    expect(r).toContain('Laser helm sign-off: The agent is working in Implementing.');
    expect(r).toContain('Plan summary: Draft and send.');
    expect(r).toContain('Plan: 1. Draft the memo 2. Send it');
    expect(r).toContain('planning → implementing (plan_ready)');
    expect(r).toContain('PR: https://github.com/acme/app/pull/7');
    expect(r).toContain('Spent $1.50.');
    expect(r).toContain('Agent last said: Writing the memo now.');
    expect(r).not.toContain('Edit memo.md');
  });

  it('stays within its cap and keeps the status first', () => {
    const long = 'x'.repeat(5000);
    const r = statusReport(
      detail({
        context: { planning: { plan: long, summary: long } },
        recent_output: [{ session_id: SID, seq: 1, stream: 'assistant', text: long, ts: '' }],
      }),
      'Waiting on you: the agent asks: "Ship it?"',
    );
    expect(r.length).toBeLessThanOrEqual(STATUS_REPORT_MAX);
    expect(r.startsWith('Laser helm sign-off: Waiting on you')).toBe(true);
  });

  it('lastAssistantText keeps the end', () => {
    const chunks = [
      { session_id: SID, seq: 1, stream: 'assistant' as const, text: 'abcdef', ts: '' },
    ];
    expect(lastAssistantText(chunks, 4)).toBe('…def');
    expect(lastAssistantText([])).toBeNull();
  });
});

describe('the hand-off brief (ticket "Improved handoff")', () => {
  it('a conductor-raised request leads with why it stopped, then quotes conductor', () => {
    const c = card({
      status: 'needs_input',
      input_request: question('retries_exhausted', '"implementing" failed (exit code 1). Retry?'),
    });
    expect(
      statusLine({ card: c, waiting: 'you', why: 'It kept failing after 3 tries: Tests pass.' }),
    ).toBe(
      `Waiting on you: It kept failing after 3 tries: Tests pass. Conductor's note: ""implementing" failed (exit code 1). Retry?"`,
    );
  });

  it("an agent's own question keeps its wording", () => {
    const c = card({
      status: 'needs_input',
      input_request: question('agent_question', 'Blue or red?'),
    });
    expect(
      statusLine({ card: c, waiting: 'you', why: 'The agent stopped to ask you a question.' }),
    ).toBe('Waiting on you: the agent asks: "Blue or red?"');
  });

  it('the report carries why and what was done, without repeating the last words', () => {
    const r = statusReport(detail(), 'Waiting on you: x', {
      why: 'It ran out of budget, so conductor paused it.',
      summary: 'Writing the memo now.',
    });
    expect(r).toContain('Why it stopped: It ran out of budget, so conductor paused it.');
    expect(r).toContain('What was done: Writing the memo now.');
    expect(r).not.toContain('Agent last said');
    expect(r.indexOf('Why it stopped')).toBeLessThan(r.indexOf('Plan summary'));
  });
});
