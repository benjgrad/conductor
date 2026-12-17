import { describe, expect, it } from 'vitest';
import { apply } from './apply.js';
import { Harness, referenceWorkflow } from './apply.testkit.js';
import {
  pausedMarkOf,
  PAUSE_KILL_REASON,
  USAGE_LIMIT_BUFFER_MS,
  USAGE_LIMIT_COUNTER,
  USAGE_LIMIT_FALLBACK_MS,
  USAGE_LIMIT_MAX_AUTO_RESUMES,
  USAGE_LIMIT_MAX_WAIT_MS,
  USAGE_LIMIT_RESUME_TEXT,
  usageLimitResumeAt,
  withPausedMark,
} from './pause.js';
import { PausedMarkSchema, type Effect, type EngineEvent } from './types.js';

// ADR-0050: a Claude usage limit pauses the session (ADR-0048) with a `resume_at`, and the sweep's
// `pause.elapsed` resumes it once the limit window has reset. Bounded: past
// USAGE_LIMIT_MAX_AUTO_RESUMES pauses in a row with no outcome, a human resumes it.

const MBP = 'mbp-ben';
const of = <T extends Effect['type']>(effects: Effect[], type: T) =>
  effects.filter((e): e is Extract<Effect, { type: T }> => e.type === type);

const limited = (
  resets_at: string | null,
  limit_type: string | null = 'five_hour',
): EngineEvent => ({
  type: 'agent.usage_limited',
  resets_at,
  limit_type,
  message: 'Claude AI usage limit reached',
});

const running = () => new Harness(referenceWorkflow('m1_basic')).claimAndStart(MBP);
const plus = (h: Harness, ms: number) => new Date(h.now.getTime() + ms).toISOString();

function expectIgnored(h: Harness, e: EngineEvent, reason: string): void {
  const before = h.snap;
  expect(apply(h.def, before, e, h.now)).toEqual({
    snapshot: before,
    effects: [],
    ignored: reason,
  });
}

describe('usageLimitResumeAt', () => {
  const now = new Date('2026-12-16T15:00:00.000Z');
  const at = (ms: number) => new Date(now.getTime() + ms);
  it('the reset time plus the buffer', () => {
    expect(usageLimitResumeAt(now, '2026-12-16T20:00:00.000Z')).toEqual(
      new Date(Date.parse('2026-12-16T20:00:00.000Z') + USAGE_LIMIT_BUFFER_MS),
    );
  });
  it('no or an unreadable reset time: the fallback', () => {
    expect(usageLimitResumeAt(now, null)).toEqual(at(USAGE_LIMIT_FALLBACK_MS));
    expect(usageLimitResumeAt(now, 'soon')).toEqual(at(USAGE_LIMIT_FALLBACK_MS));
  });
  it('a reset in the past: soon; one far ahead: capped', () => {
    expect(usageLimitResumeAt(now, '2026-12-16T14:00:00.000Z')).toEqual(at(USAGE_LIMIT_BUFFER_MS));
    expect(usageLimitResumeAt(now, '2027-03-01T00:00:00.000Z')).toEqual(
      at(USAGE_LIMIT_MAX_WAIT_MS),
    );
  });
});

describe('agent.usage_limited', () => {
  it('a running agent → paused like operator.pause, with the cause and resume_at in the mark', () => {
    const h = running();
    h.run({ type: 'agent.claude_session_id', claude_session_id: 'claude-1' });
    const reset = plus(h, 3 * 3600_000);
    const r = h.run(limited(reset));
    expect(r.ignored).toBeNull();
    expect(r.snapshot).toMatchObject({
      status: 'paused',
      machine_id: MBP,
      agent_command_id: null,
      agent_process_live: false,
      state_deadline: null,
      retry_counters: { [USAGE_LIMIT_COUNTER]: 1 },
    });
    expect(of(r.effects, 'kill')).toEqual([{ type: 'kill', reason: PAUSE_KILL_REASON }]);
    const resumeAt = new Date(Date.parse(reset) + USAGE_LIMIT_BUFFER_MS).toISOString();
    expect(pausedMarkOf(r.snapshot.context)).toEqual({
      state: 'implement',
      status: 'running',
      machine_id: MBP,
      at: h.now.toISOString(),
      reason: `Claude usage limit reached (five_hour); resumes automatically at ${resumeAt}`,
      resumed: false,
      step: null,
      cause: 'usage_limit',
      resume_at: resumeAt,
    });
  });

  it('no reset time: resumes after the fallback', () => {
    const h = running();
    const r = h.run(limited(null, null));
    expect(pausedMarkOf(r.snapshot.context)?.resume_at).toBe(plus(h, USAGE_LIMIT_FALLBACK_MS));
    expect(pausedMarkOf(r.snapshot.context)?.reason).toMatch(/^Claude usage limit reached; /);
  });

  it('a reviewer in a gate step: the step ends and the session is paused in its source state', () => {
    const h = new Harness(referenceWorkflow('m1_reviewed')).claimAndStart(MBP);
    h.advance(60).complete({ summary: 'added /health' });
    h.started();
    expect(h.snap.step).not.toBeNull();
    const r = h.run(limited(null));
    expect(r.ignored).toBeNull();
    expect(r.snapshot).toMatchObject({ status: 'paused', step: null, workflow_state: 'implement' });
    expect(pausedMarkOf(r.snapshot.context)).toMatchObject({
      step: 'transition',
      cause: 'usage_limit',
    });
  });

  it('only while assigned or running: parked, queued and paused sessions ignore it', () => {
    const asking = running();
    asking.run({ type: 'agent.ask_user', question: 'which?' });
    expectIgnored(asking, limited(null), 'wrong_status');
    expectIgnored(new Harness(referenceWorkflow('m1_basic')), limited(null), 'wrong_status');
    const paused = running();
    paused.run(limited(null));
    expectIgnored(paused, limited(null), 'wrong_status');
  });
});

describe('pause.elapsed', () => {
  it('resumes the usage-limit pause it was armed for: queued, pinned, told why', () => {
    const h = running();
    h.run({ type: 'agent.claude_session_id', claude_session_id: 'claude-1' });
    const p = h.run(limited(null));
    const resumeAt = pausedMarkOf(p.snapshot.context)!.resume_at!;
    h.advance(USAGE_LIMIT_FALLBACK_MS / 1000);
    const r = h.run({ type: 'pause.elapsed', resume_at: resumeAt });
    expect(r.ignored).toBeNull();
    expect(r.snapshot).toMatchObject({
      status: 'queued',
      machine_id: null,
      pending_answer: { input_request_id: null, answer: USAGE_LIMIT_RESUME_TEXT },
      // An automatic resume is not progress: the count stays.
      retry_counters: { [USAGE_LIMIT_COUNTER]: 1 },
    });
    expect(of(r.effects, 'ticket_status')).toEqual([{ type: 'ticket_status', to: 'ready' }]);
    expect(pausedMarkOf(r.snapshot.context)).toMatchObject({ machine_id: MBP, resumed: true });
    const a = h.run({ type: 'session.assigned', machine_id: MBP });
    const start = of(a.effects, 'start_session')[0]!;
    expect(start.resume_claude_session_id).toBe('claude-1');
    expect(start.prompt).toContain(USAGE_LIMIT_RESUME_TEXT);
  });

  it('stale: another resume_at, an operator pause, or a session that is not paused', () => {
    const h = running();
    const p = h.run(limited(null));
    const resumeAt = pausedMarkOf(p.snapshot.context)!.resume_at!;
    expectIgnored(h, { type: 'pause.elapsed', resume_at: plus(h, 1) }, 'stale_timer');

    const byHand = running();
    byHand.run({ type: 'operator.pause', reason: 'make room' });
    expectIgnored(byHand, { type: 'pause.elapsed', resume_at: resumeAt }, 'stale_timer');

    h.run({ type: 'operator.resume' });
    expectIgnored(h, { type: 'pause.elapsed', resume_at: resumeAt }, 'stale_timer');
  });
});

describe('the bound on automatic resumes', () => {
  /** Hit the limit, then resume through the sweep and start again on the same machine. */
  function hitAndAutoResume(h: Harness): void {
    const p = h.run(limited(null));
    const resumeAt = pausedMarkOf(p.snapshot.context)!.resume_at;
    if (resumeAt == null) return;
    h.advance(USAGE_LIMIT_FALLBACK_MS / 1000);
    h.run({ type: 'pause.elapsed', resume_at: resumeAt });
    h.run({ type: 'session.assigned', machine_id: MBP });
    h.started();
  }

  it(`after ${USAGE_LIMIT_MAX_AUTO_RESUMES} in a row with no outcome, a human resumes it`, () => {
    const h = running();
    for (let i = 0; i < USAGE_LIMIT_MAX_AUTO_RESUMES; i++) hitAndAutoResume(h);
    expect(h.snap.retry_counters[USAGE_LIMIT_COUNTER]).toBe(USAGE_LIMIT_MAX_AUTO_RESUMES);
    expect(h.snap.status).toBe('running');
    const r = h.run(limited(plus(h, 3600_000)));
    expect(r.snapshot.status).toBe('paused');
    const mark = pausedMarkOf(r.snapshot.context)!;
    expect(mark.resume_at).toBeNull();
    expect(mark.reason).toContain(`${USAGE_LIMIT_MAX_AUTO_RESUMES} times in a row`);
    // A human resume starts the count again.
    const resumed = h.run({ type: 'operator.resume' });
    expect(resumed.snapshot.retry_counters[USAGE_LIMIT_COUNTER]).toBeUndefined();
  });

  it('an outcome (complete_state or ask_user) starts the count again', () => {
    const h = running();
    hitAndAutoResume(h);
    expect(h.snap.retry_counters[USAGE_LIMIT_COUNTER]).toBe(1);
    const r = h.run({ type: 'agent.ask_user', question: 'which?' });
    expect(r.snapshot.retry_counters[USAGE_LIMIT_COUNTER]).toBeUndefined();
  });
});

describe('PausedMarkSchema (ADR-0050 fields)', () => {
  it('a mark from before them still parses; absent optional fields are not written', () => {
    const base = {
      state: 'implement',
      status: 'running' as const,
      machine_id: MBP,
      at: '2026-12-16T15:00:00.000Z',
      reason: null,
      resumed: false,
      step: null,
    };
    expect(PausedMarkSchema.parse(base)).toEqual(base);
    expect(withPausedMark({}, { ...base, cause: undefined })).toEqual({ __paused: base });
  });
});
