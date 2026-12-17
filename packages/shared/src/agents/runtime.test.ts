import { describe, expect, it } from 'vitest';
import {
  AGENT_CONVERSATIONS_KEY,
  AGENT_USAGE_STALE_MS,
  chooseAgentRuntime,
  conversationRuntime,
  runtimeLimited,
  runtimeResetsAt,
  type AgentUsage,
  type ChooseAgentRuntimeInput,
} from './runtime.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const later = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString();

function usage(
  runtime: AgentUsage['runtime'],
  used: number | null,
  status: 'allowed' | 'warning' | 'rejected' | 'unknown' = 'allowed',
  extra: Partial<{ resets_at: string | null; observed_at: string }> = {},
): AgentUsage {
  return {
    runtime,
    windows: [
      { window: 'five_hour', used_percent: used, status, resets_at: extra.resets_at ?? later(60) },
    ],
    observed_at: extra.observed_at ?? NOW.toISOString(),
  };
}

function input(over: Partial<ChooseAgentRuntimeInput> = {}): ChooseAgentRuntimeInput {
  return {
    resume: null,
    ticketPin: null,
    machineDefault: 'auto',
    available: ['claude', 'codex'],
    usage: null,
    avoid: null,
    now: NOW,
    ...over,
  };
}

describe('chooseAgentRuntime', () => {
  it('auto with no usage prefers Claude', () => {
    expect(chooseAgentRuntime(input())).toEqual({ runtime: 'claude', reason: 'auto' });
  });

  it('auto picks Codex when a Claude window is at or above 90%', () => {
    expect(chooseAgentRuntime(input({ usage: [usage('claude', 89.9)] })).runtime).toBe('claude');
    expect(chooseAgentRuntime(input({ usage: [usage('claude', 90)] }))).toEqual({
      runtime: 'codex',
      reason: 'auto_usage',
    });
  });

  it('auto picks Codex when Claude is rejected, whatever the percentage says', () => {
    expect(chooseAgentRuntime(input({ usage: [usage('claude', null, 'rejected')] })).runtime).toBe(
      'codex',
    );
  });

  it('stays on Claude when Codex is limited too, or not installed', () => {
    const both = [usage('claude', 95), usage('codex', 99)];
    expect(chooseAgentRuntime(input({ usage: both })).runtime).toBe('claude');
    expect(
      chooseAgentRuntime(input({ usage: [usage('claude', 95)], available: ['claude'] })).runtime,
    ).toBe('claude');
  });

  it('ignores stale usage and windows that have already reset', () => {
    const stale = new Date(NOW.getTime() - AGENT_USAGE_STALE_MS - 1).toISOString();
    expect(
      chooseAgentRuntime(input({ usage: [usage('claude', 99, 'allowed', { observed_at: stale })] }))
        .runtime,
    ).toBe('claude');
    expect(
      chooseAgentRuntime(
        input({ usage: [usage('claude', 99, 'rejected', { resets_at: later(-1) })] }),
      ).runtime,
    ).toBe('claude');
  });

  it('a resume always keeps the conversation runtime', () => {
    expect(
      chooseAgentRuntime(
        input({ resume: 'claude', ticketPin: 'codex', usage: [usage('claude', 99)] }),
      ),
    ).toEqual({ runtime: 'claude', reason: 'resume' });
    expect(chooseAgentRuntime(input({ resume: 'codex', available: ['claude'] })).runtime).toBe(
      'codex',
    );
  });

  it('the ticket pin wins over the machine default and usage', () => {
    expect(
      chooseAgentRuntime(
        input({ ticketPin: 'claude', machineDefault: 'codex', usage: [usage('claude', 99)] }),
      ),
    ).toEqual({ runtime: 'claude', reason: 'ticket_pin' });
    expect(chooseAgentRuntime(input({ ticketPin: 'codex' }))).toEqual({
      runtime: 'codex',
      reason: 'ticket_pin',
    });
  });

  it('a pin or default the machine cannot run falls through', () => {
    expect(chooseAgentRuntime(input({ ticketPin: 'codex', available: ['claude'] }))).toEqual({
      runtime: 'claude',
      reason: 'auto',
    });
    expect(
      chooseAgentRuntime(input({ ticketPin: 'codex', machineDefault: 'codex', available: [] })),
    ).toEqual({ runtime: 'claude', reason: 'auto' });
  });

  it('the machine default applies when there is no pin', () => {
    expect(chooseAgentRuntime(input({ machineDefault: 'codex' }))).toEqual({
      runtime: 'codex',
      reason: 'machine_default',
    });
    expect(
      chooseAgentRuntime(input({ machineDefault: 'claude', usage: [usage('claude', 99)] })).runtime,
    ).toBe('claude');
  });

  it('an active avoid marker steers away from the limited runtime, even past a pin', () => {
    const avoid = { runtime: 'claude' as const, until: later(30) };
    expect(chooseAgentRuntime(input({ avoid, ticketPin: 'claude' }))).toEqual({
      runtime: 'codex',
      reason: 'rate_limited',
    });
    expect(chooseAgentRuntime(input({ avoid: { runtime: 'codex', until: later(30) } }))).toEqual({
      runtime: 'claude',
      reason: 'rate_limited',
    });
  });

  it('an expired avoid marker, or one with no alternative, is ignored', () => {
    expect(
      chooseAgentRuntime(input({ avoid: { runtime: 'claude', until: later(-1) } })).reason,
    ).toBe('auto');
    expect(
      chooseAgentRuntime(
        input({ avoid: { runtime: 'claude', until: later(30) }, available: ['claude'] }),
      ),
    ).toEqual({ runtime: 'claude', reason: 'auto' });
  });
});

describe('runtimeLimited / runtimeResetsAt', () => {
  it('finds the earliest live rejected reset', () => {
    const u: AgentUsage[] = [
      {
        runtime: 'claude',
        windows: [
          { window: 'seven_day', used_percent: 100, status: 'rejected', resets_at: later(600) },
          { window: 'five_hour', used_percent: 100, status: 'rejected', resets_at: later(40) },
          { window: 'old', used_percent: 100, status: 'rejected', resets_at: later(-5) },
        ],
        observed_at: NOW.toISOString(),
      },
    ];
    expect(runtimeLimited(u, 'claude', NOW)).toBe(true);
    expect(runtimeLimited(u, 'codex', NOW)).toBe(false);
    expect(runtimeResetsAt(u, 'claude', NOW)).toBe(later(40));
    expect(runtimeResetsAt(null, 'claude', NOW)).toBeNull();
  });
});

describe('conversationRuntime', () => {
  it('reads the remembered runtime, absent ≡ claude', () => {
    const ctx = { [AGENT_CONVERSATIONS_KEY]: { t1: 'codex', t2: 'bogus' } };
    expect(conversationRuntime(ctx, 't1')).toBe('codex');
    expect(conversationRuntime(ctx, 't2')).toBe('claude');
    expect(conversationRuntime(ctx, 'other')).toBe('claude');
    expect(conversationRuntime(null, 't1')).toBe('claude');
    expect(conversationRuntime({}, 't1')).toBe('claude');
  });
});
