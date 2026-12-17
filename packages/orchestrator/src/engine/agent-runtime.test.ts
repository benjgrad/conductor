import {
  AGENT_CONVERSATIONS_KEY,
  AGENT_RUNTIME_AVOID_KEY,
  DAEMON_FEATURE_CODEX,
} from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../contracts.js';
import { routeStart, withAgentRuntime, type AgentRuntimeRow } from './agent-runtime.js';

// ADR-0051 §Routing: the wrapper's glue around the shared `chooseAgentRuntime`.

const NOW = new Date('2026-12-15T12:00:00.000Z');
const THREAD = '019b2c3d-4e5f-7a8b-9c0d-1e2f3a4b5c6d';
const fresh = { resume_claude_session_id: null };
const row = (over: Partial<AgentRuntimeRow> = {}): AgentRuntimeRow => ({
  pin: null,
  machine_default: 'auto',
  features: [DAEMON_FEATURE_CODEX],
  usage: null,
  ...over,
});
const claudeAt = (used: number) => [
  {
    runtime: 'claude',
    windows: [{ window: 'five_hour', used_percent: used, status: 'allowed', resets_at: null }],
    observed_at: NOW.toISOString(),
  },
];

/** A Queryable returning `rows` for any query. */
const db = (rows: AgentRuntimeRow[]): Queryable =>
  ({ query: () => Promise.resolve({ rows, rowCount: rows.length }) }) as unknown as Queryable;

describe('routeStart', () => {
  it('reads pin, default, features and usage from the rows', () => {
    expect(routeStart(fresh, row(), {}, NOW).runtime).toBe('claude');
    expect(routeStart(fresh, row({ usage: claudeAt(91) }), {}, NOW)).toEqual({
      runtime: 'codex',
      reason: 'auto_usage',
    });
    expect(routeStart(fresh, row({ pin: 'codex' }), {}, NOW).reason).toBe('ticket_pin');
    expect(routeStart(fresh, row({ machine_default: 'codex' }), {}, NOW).runtime).toBe('codex');
    expect(
      routeStart(fresh, row({ machine_default: 'codex', features: [] }), {}, NOW).runtime,
    ).toBe('claude');
    // Garbage in the jsonb or the text column is ignored, not fatal.
    expect(routeStart(fresh, row({ usage: { bad: 1 }, machine_default: '??' }), {}, NOW)).toEqual({
      runtime: 'claude',
      reason: 'auto',
    });
  });

  it('a resume keeps the remembered runtime of its conversation', () => {
    const ctx = { [AGENT_CONVERSATIONS_KEY]: { [THREAD]: 'codex' } };
    expect(
      routeStart({ resume_claude_session_id: THREAD }, row({ pin: 'claude' }), ctx, NOW),
    ).toEqual({
      runtime: 'codex',
      reason: 'resume',
    });
    expect(
      routeStart({ resume_claude_session_id: 'other' }, row({ usage: claudeAt(99) }), ctx, NOW),
    ).toEqual({ runtime: 'claude', reason: 'resume' });
  });

  it('honours the avoid marker apply leaves after a usage-limit switch', () => {
    const ctx = {
      [AGENT_RUNTIME_AVOID_KEY]: { runtime: 'claude', until: '2026-12-15T13:00:00.000Z' },
    };
    expect(routeStart(fresh, row(), ctx, NOW)).toEqual({
      runtime: 'codex',
      reason: 'rate_limited',
    });
  });
});

describe('withAgentRuntime', () => {
  const payload = { ...fresh, prompt: 'x' };
  it('adds agent_runtime only when Codex is picked on a daemon that has it', async () => {
    expect(
      await withAgentRuntime(db([row({ pin: 'codex' })]), payload, 't', 'machine:m', {}, NOW),
    ).toEqual({ ...payload, agent_runtime: 'codex' });
    expect(await withAgentRuntime(db([row()]), payload, 't', 'machine:m', {}, NOW)).toBe(payload);
    expect(
      await withAgentRuntime(
        db([row({ pin: 'codex', features: [] })]),
        payload,
        't',
        'machine:m',
        {},
        NOW,
      ),
    ).toBe(payload);
    expect(await withAgentRuntime(db([]), payload, 't', 'machine:m', {}, NOW)).toBe(payload);
    expect(
      await withAgentRuntime(db([row({ pin: 'codex' })]), payload, 't', 'queue', {}, NOW),
    ).toBe(payload);
  });
});
