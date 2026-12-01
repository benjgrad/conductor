import { describe, expect, it } from 'vitest';
import { CONDUCTOR_V2_DRAFT_DEF } from '../workflow/fixtures.js';
import { apply } from './apply.js';
import { Harness, referenceWorkflow } from './apply.testkit.js';
import { SNAPSHOT_V2_CONDITIONS_FIXTURE } from './fixtures.js';
import { pausedMarkOf, PAUSE_KILL_REASON, RESUME_TEXT, resumeAnswer } from './pause.js';
import {
  PAUSED_CONTEXT_KEY,
  PausedMarkSchema,
  type Effect,
  type EngineEvent,
  type SessionSnapshot,
} from './types.js';

// ADR-0048: `operator.pause` / `operator.resume`, from every non-terminal status, and what a
// paused session refuses.

const MBP = 'mbp-ben';
const PAUSE: EngineEvent = { type: 'operator.pause', reason: 'make room' };
const RESUME: EngineEvent = { type: 'operator.resume' };

const of = <T extends Effect['type']>(effects: Effect[], type: T) =>
  effects.filter((e): e is Extract<Effect, { type: T }> => e.type === type);

function expectIgnored(h: Harness, e: EngineEvent, reason: string): void {
  const before = h.snap;
  expect(apply(h.def, before, e, h.now)).toEqual({
    snapshot: before,
    effects: [],
    ignored: reason,
  });
}

const running = () => new Harness(referenceWorkflow('m1_basic')).claimAndStart(MBP);

/** m1_basic parked in needs_input after an ask_user, its process still live (ADR-0007). */
function asking(): Harness {
  const h = running();
  h.run({ type: 'agent.ask_user', question: 'which?' });
  return h;
}

describe('operator.pause', () => {
  it('running agent → paused: one kill, deadline cleared, wall time banked, mark recorded', () => {
    const h = running();
    h.run({ type: 'agent.claude_session_id', claude_session_id: 'claude-1' });
    h.advance(120);
    const r = h.run(PAUSE);
    expect(r.ignored).toBeNull();
    expect(r.snapshot).toMatchObject({
      status: 'paused',
      machine_id: MBP,
      agent_command_id: null,
      agent_process_live: false,
      state_deadline: null,
      workflow_state: 'implement',
      claude_session_id: 'claude-1',
    });
    expect(r.snapshot.wall_seconds).toBe(120);
    expect(of(r.effects, 'kill')).toEqual([{ type: 'kill', reason: PAUSE_KILL_REASON }]);
    expect(of(r.effects, 'session_status')).toEqual([
      { type: 'session_status', from: 'running', to: 'paused' },
    ]);
    expect(pausedMarkOf(r.snapshot.context)).toEqual({
      state: 'implement',
      status: 'running',
      machine_id: MBP,
      at: h.now.toISOString(),
      reason: 'make room',
      resumed: false,
      step: null,
    });
  });

  it('a queued session → paused with no kill; its ticket leaves `ready`', () => {
    const h = new Harness(referenceWorkflow('m1_basic'));
    const r = h.run(PAUSE);
    expect(r.snapshot.status).toBe('paused');
    expect(of(r.effects, 'kill')).toEqual([]);
    expect(of(r.effects, 'ticket_status')).toEqual([{ type: 'ticket_status', to: 'in_progress' }]);
  });

  it('needs_input with a live parked process: killed, no new question', () => {
    const h = asking();
    expect(h.snap.agent_process_live).toBe(true);
    const r = h.run(PAUSE);
    expect(r.snapshot).toMatchObject({ status: 'paused', workflow_state: 'needs_input' });
    expect(of(r.effects, 'kill')).toHaveLength(1);
    expect(of(r.effects, 'create_input_request')).toEqual([]);
  });

  it('inside a gate step: the step ends, back in its source state', () => {
    const h = new Harness(CONDUCTOR_V2_DRAFT_DEF, structuredClone(SNAPSHOT_V2_CONDITIONS_FIXTURE));
    h.now = new Date('2026-10-26T12:03:00.000Z');
    const r = h.run(PAUSE);
    expect(r.ignored).toBeNull();
    expect(r.snapshot).toMatchObject({
      status: 'paused',
      step: null,
      workflow_state: 'implementing',
      state_deadline: null,
    });
    expect(pausedMarkOf(r.snapshot.context)).toMatchObject({
      state: 'implementing',
      status: 'waiting_external',
      step: 'move',
    });
  });

  it('already paused → wrong_status; terminal → session_terminal', () => {
    const h = running();
    h.run(PAUSE);
    expectIgnored(h, PAUSE, 'wrong_status');
    const done: SessionSnapshot = { ...h.snap, status: 'done' };
    expect(apply(h.def, done, PAUSE, h.now).ignored).toBe('session_terminal');
  });
});

describe('while paused', () => {
  it('answers, moves, messages, timers and budget trips are ignored; a late outcome too', () => {
    const h = asking();
    h.run(PAUSE);
    expectIgnored(
      h,
      {
        type: 'input.provided',
        input_request_id: '00000000-0000-4000-8000-0000000000aa',
        answer: 'x',
      },
      'wrong_status',
    );
    expectIgnored(
      h,
      { type: 'human.transition', name: 'answer', text: null, actor: 'ben' },
      'wrong_status',
    );
    expectIgnored(h, { type: 'operator.message', text: 'hi' }, 'wrong_status');
    expectIgnored(
      h,
      { type: 'timer.fired', state: 'needs_input', deadline: h.now.toISOString() },
      'stale_timer',
    );
    expectIgnored(
      h,
      { type: 'budget.exceeded', dimension: 'usd', spent: 9, limit: 2 },
      'wrong_status',
    );
    expectIgnored(h, { type: 'agent.complete_state', result: {} }, 'wrong_status');
    expectIgnored(h, { type: 'session.assigned', machine_id: MBP }, 'wrong_status');
  });

  it('cancel works: failed, ticket cancelled, no pause mark left', () => {
    const h = running();
    h.run(PAUSE);
    const r = h.run({ type: 'operator.cancel' });
    expect(r.snapshot.status).toBe('failed');
    expect(of(r.effects, 'ticket_status')).toEqual([{ type: 'ticket_status', to: 'cancelled' }]);
    expect(r.snapshot.context[PAUSED_CONTEXT_KEY]).toBeUndefined();
  });

  it('a revoke of its machine parks it (Cancel only); a lapsed lease is ignored', () => {
    const h = running();
    h.run(PAUSE);
    expectIgnored(
      h,
      { type: 'machine.lost', machine_id: MBP, reason: 'lease_expired' },
      'wrong_status',
    );
    const r = h.run({ type: 'machine.lost', machine_id: MBP, reason: 'revoked' });
    expect(r.snapshot.status).toBe('needs_input');
    expect(r.snapshot.context[PAUSED_CONTEXT_KEY]).toBeUndefined();
  });
});

describe('operator.resume', () => {
  it('an agent state → queued, pinned, resumes its conversation with the resume text', () => {
    const h = running();
    h.run({ type: 'agent.claude_session_id', claude_session_id: 'claude-1' });
    h.run(PAUSE);
    h.advance(3600);
    const r = h.run(RESUME);
    expect(r.ignored).toBeNull();
    expect(r.snapshot).toMatchObject({
      status: 'queued',
      machine_id: null,
      wall_seconds: 0,
      pending_answer: { input_request_id: null, answer: RESUME_TEXT },
    });
    expect(of(r.effects, 'ticket_status')).toEqual([{ type: 'ticket_status', to: 'ready' }]);
    expect(pausedMarkOf(r.snapshot.context)).toMatchObject({ machine_id: MBP, resumed: true });

    // The claim (pinned to mbp-ben) resumes the Claude session; `started` uses the pin up.
    const a = h.run({ type: 'session.assigned', machine_id: MBP });
    const start = of(a.effects, 'start_session')[0]!;
    expect(start.resume_claude_session_id).toBe('claude-1');
    expect(start.prompt).toContain(RESUME_TEXT);
    const s = h.started();
    expect(s.snapshot.status).toBe('running');
    expect(s.snapshot.context[PAUSED_CONTEXT_KEY]).toBeUndefined();
  });

  it('an earlier unread answer comes first', () => {
    expect(resumeAnswer('use v2')).toContain('use v2');
    expect(resumeAnswer('use v2').endsWith(RESUME_TEXT)).toBe(true);
    expect(resumeAnswer(null)).toBe(RESUME_TEXT);
  });

  it('a command state → queued; the claim re-runs it', () => {
    const h = running();
    h.complete();
    expect(h.snap.workflow_state).toBe('build');
    h.run(PAUSE);
    const r = h.run(RESUME);
    expect(r.snapshot.status).toBe('queued');
    expect(r.snapshot.pending_answer).toBeNull();
    const a = h.run({ type: 'session.assigned', machine_id: MBP });
    expect(of(a.effects, 'run_cmd')).toHaveLength(1);
    expect(a.snapshot.context[PAUSED_CONTEXT_KEY]).toBeUndefined();
  });

  it('a human state → needs_input, its open question untouched', () => {
    const h = asking();
    h.run(PAUSE);
    const r = h.run(RESUME);
    expect(r.snapshot).toMatchObject({ status: 'needs_input', workflow_state: 'needs_input' });
    expect(of(r.effects, 'create_input_request')).toEqual([]);
    expect(r.snapshot.context[PAUSED_CONTEXT_KEY]).toBeUndefined();
    // The question can be answered again.
    const a = h.run({
      type: 'input.provided',
      input_request_id: '00000000-0000-4000-8000-0000000000aa',
      answer: 'go',
    });
    expect(a.ignored).toBeNull();
  });

  it('an event state → waiting_external with its deadline re-armed', () => {
    const def = referenceWorkflow('pr_flow');
    const snap: SessionSnapshot = {
      ...new Harness(def).snap,
      machine_id: MBP,
      workflow_state: 'await_approval',
      status: 'waiting_external',
      state_visits: { await_approval: 1 },
    };
    const h = new Harness(def, snap);
    h.run(PAUSE);
    const r = h.run(RESUME);
    expect(r.snapshot.status).toBe('waiting_external');
    expect(r.snapshot.state_deadline).not.toBeNull();
  });

  it('a session that is not paused → wrong_status', () => {
    expectIgnored(running(), RESUME, 'wrong_status');
  });
});

describe('PausedMarkSchema', () => {
  it('parses a mark and refuses a bad status', () => {
    const mark = {
      state: 'implement',
      status: 'running',
      machine_id: MBP,
      at: '2026-10-22T12:00:00.000Z',
      reason: null,
      resumed: false,
      step: null,
    };
    expect(PausedMarkSchema.parse(mark)).toEqual(mark);
    expect(PausedMarkSchema.safeParse({ ...mark, status: 'done' }).success).toBe(false);
    expect(pausedMarkOf({ [PAUSED_CONTEXT_KEY]: { nope: 1 } })).toBeNull();
  });
});
