import { describe, expect, it } from 'vitest';
import {
  AGENT_CONVERSATIONS_KEY,
  AGENT_RUNTIME_AVOID_KEY,
  RATE_LIMIT_AVOID_DEFAULT_MS,
  RATE_LIMIT_SWITCHES_MAX,
  conversationRuntime,
  type AgentRuntime,
} from '../agents/runtime.js';
import { rateLimitHandoff } from './apply.js';
import { pausedMarkOf } from './pause.js';
import { Harness, referenceWorkflow } from './apply.testkit.js';
import type { Effect, EngineEvent } from './types.js';

// ADR-0051 §Reassign: `agent.usage_limited` with an alternative runtime restarts the state there;
// without one it pauses until the limit resets (ADR-0050, apply.usage-limit.test.ts).

const m1 = referenceWorkflow('m1_basic');
const reviewed = referenceWorkflow('m1_reviewed');
const CLAUDE = 'c1a0de00-0000-4000-8000-000000000001';
const THREAD = '019b2c3d-4e5f-7a8b-9c0d-1e2f3a4b5c6d';

const find = <T extends Effect['type']>(effects: Effect[], type: T) =>
  effects.find((e): e is Extract<Effect, { type: T }> => e.type === type);

function limited(
  h: Harness,
  runtime: AgentRuntime = 'claude',
  alternatives: AgentRuntime[] = ['codex'],
  resetsInMin: number | null = 90,
): EngineEvent {
  return {
    type: 'agent.usage_limited',
    resets_at:
      resetsInMin === null ? null : new Date(h.now.getTime() + resetsInMin * 60_000).toISOString(),
    limit_type: 'five_hour',
    message: 'usage limit reached',
    runtime,
    alternatives,
  };
}

function working(): Harness {
  const h = new Harness(m1).claimAndStart('machine-a');
  h.run({ type: 'agent.claude_session_id', claude_session_id: CLAUDE });
  return h;
}

describe('agent.usage_limited with an alternative runtime', () => {
  it('restarts the state fresh on the alternative, with a hand-off and an avoid marker', () => {
    const h = working();
    const old = h.agentCmd;
    const ev = limited(h);
    const r = h.run(ev);
    expect(r.ignored).toBeNull();
    expect(find(r.effects, 'kill')).toMatchObject({ target_command_id: old });
    expect(find(r.effects, 'conversation_reset')).toEqual({
      type: 'conversation_reset',
      claude_session_id: CLAUDE,
      reason: 'rate_limited',
    });
    const start = find(r.effects, 'start_session')!;
    expect(start.state).toBe('implement');
    expect(start.resume_claude_session_id).toBeNull();
    expect(start.prompt).toContain(`## Hand-off\n\n${rateLimitHandoff('claude', 'codex')}`);
    expect(start.prompt).toContain('## When you are done');
    expect(find(r.effects, 'create_input_request')).toBeUndefined();
    expect(r.snapshot.status).toBe('running');
    expect(r.snapshot.claude_session_id).toBeNull();
    expect(r.snapshot.context[AGENT_RUNTIME_AVOID_KEY]).toEqual({
      runtime: 'claude',
      until: (ev as { resets_at: string }).resets_at,
    });
  });

  it('avoids the runtime for an hour when the reset time is unknown', () => {
    const h = working();
    const r = h.run(limited(h, 'claude', ['codex'], null));
    expect(r.snapshot.context[AGENT_RUNTIME_AVOID_KEY]).toEqual({
      runtime: 'claude',
      until: new Date(h.now.getTime() + RATE_LIMIT_AVOID_DEFAULT_MS).toISOString(),
    });
  });

  it(`switches at most ${RATE_LIMIT_SWITCHES_MAX} times per state visit, then pauses until the reset`, () => {
    const h = working();
    for (let i = 0; i < RATE_LIMIT_SWITCHES_MAX; i++) {
      const from: AgentRuntime = i % 2 === 0 ? 'claude' : 'codex';
      const to: AgentRuntime = from === 'claude' ? 'codex' : 'claude';
      h.started();
      const r = h.run(limited(h, from, [to]));
      expect(find(r.effects, 'start_session')).toBeDefined();
    }
    h.started();
    const r = h.run(limited(h, 'claude', ['codex']));
    expect(find(r.effects, 'start_session')).toBeUndefined();
    expect(r.snapshot.status).toBe('paused');
    expect(pausedMarkOf(r.snapshot.context)).toMatchObject({ cause: 'usage_limit' });
  });

  it('with no alternative, it pauses and keeps the conversation (ADR-0050)', () => {
    const h = working();
    const r = h.run(limited(h, 'claude', []));
    expect(r.ignored).toBeNull();
    expect(find(r.effects, 'start_session')).toBeUndefined();
    expect(r.snapshot.status).toBe('paused');
    expect(pausedMarkOf(r.snapshot.context)?.resume_at).not.toBeNull();
    expect(r.snapshot.claude_session_id).toBe(CLAUDE);
  });

  it('an older daemon (no runtime, no alternatives) pauses as before', () => {
    const h = working();
    const r = h.run({
      type: 'agent.usage_limited',
      resets_at: null,
      limit_type: null,
      message: 'usage limit reached',
    });
    expect(r.snapshot.status).toBe('paused');
  });

  it('during a requirements review, it pauses instead of switching', () => {
    const h = new Harness(reviewed).claimAndStart();
    h.run({ type: 'agent.claude_session_id', claude_session_id: CLAUDE });
    h.advance(60).complete({ summary: 'added /health' });
    h.started();
    const r = h.run(limited(h));
    expect(r.ignored).toBeNull();
    expect(find(r.effects, 'start_session')).toBeUndefined();
    expect(r.snapshot.status).toBe('paused');
  });
});

describe('agent.claude_session_id runtime', () => {
  it('remembers Codex conversations in the context so a resume keeps the runtime', () => {
    const h = new Harness(m1).claimAndStart('machine-a');
    const r = h.run({
      type: 'agent.claude_session_id',
      claude_session_id: THREAD,
      runtime: 'codex',
    });
    expect(r.snapshot.claude_session_id).toBe(THREAD);
    expect(conversationRuntime(r.snapshot.context, THREAD)).toBe('codex');
    expect(conversationRuntime(r.snapshot.context, CLAUDE)).toBe('claude');
  });

  it('a Claude conversation adds nothing to the context', () => {
    const h = new Harness(m1).claimAndStart('machine-a');
    const r = h.run({
      type: 'agent.claude_session_id',
      claude_session_id: CLAUDE,
      runtime: 'claude',
    });
    expect(r.snapshot.context[AGENT_CONVERSATIONS_KEY]).toBeUndefined();
  });
});
