import {
  AGENT_RUNTIME_AVOID_KEY,
  AGENT_RUNTIMES,
  AgentRuntimeAvoidSchema,
  AgentRuntimeDefaultSchema,
  AgentRuntimeSchema,
  AgentUsageSchema,
  chooseAgentRuntime,
  conversationRuntime,
  DAEMON_FEATURE_CODEX,
  type AgentRuntime,
  type AgentRuntimeReason,
  type JsonObject,
} from '@conductor/shared';
import { z } from 'zod';
import type { Queryable } from '../contracts.js';

// ADR-0050 §Routing: which agent runtime a start_session runs on. Every start re-reads the
// ticket's pin, the machine's default, features and usage, and the session's avoid marker, then
// asks the shared pure `chooseAgentRuntime`. Only a daemon with DAEMON_FEATURE_CODEX ever gets
// `agent_runtime` (always `codex`: absent ≡ claude, which every daemon runs).

/** The machine id of an outbox `target` (`machine:<id>`), else null. */
function machineOf(target: string): string | null {
  return target.startsWith('machine:') ? target.slice('machine:'.length) : null;
}

const UsageListSchema = z.array(AgentUsageSchema).max(AGENT_RUNTIMES.length);

export interface AgentRuntimeRow {
  pin: string | null;
  machine_default: string | null;
  features: string[];
  usage: unknown;
}

/** The routing decision for one start, from the rows the wrapper read. Pure. */
export function routeStart(
  payload: JsonObject,
  row: AgentRuntimeRow,
  context: Record<string, unknown>,
  now: Date,
): { runtime: AgentRuntime; reason: AgentRuntimeReason } {
  const resumeId =
    typeof payload.resume_claude_session_id === 'string' ? payload.resume_claude_session_id : null;
  const pin = AgentRuntimeSchema.safeParse(row.pin);
  const def = AgentRuntimeDefaultSchema.safeParse(row.machine_default);
  const usage = UsageListSchema.safeParse(row.usage);
  const avoid = AgentRuntimeAvoidSchema.safeParse(context[AGENT_RUNTIME_AVOID_KEY]);
  return chooseAgentRuntime({
    resume: resumeId === null ? null : conversationRuntime(context, resumeId),
    ticketPin: pin.success ? pin.data : null,
    machineDefault: def.success ? def.data : 'auto',
    available: row.features.includes(DAEMON_FEATURE_CODEX) ? ['claude', 'codex'] : ['claude'],
    usage: usage.success ? usage.data : null,
    avoid: avoid.success ? avoid.data : null,
    now,
  });
}

/**
 * The `start_session` payload for `target` with `agent_runtime: 'codex'` when routing picks
 * Codex. Unchanged (Claude) without a machine, for a daemon without DAEMON_FEATURE_CODEX, and
 * whenever routing picks Claude.
 */
export async function withAgentRuntime(
  q: Queryable,
  payload: JsonObject,
  ticketId: string,
  target: string,
  context: Record<string, unknown>,
  now: Date,
): Promise<JsonObject> {
  const machineId = machineOf(target);
  if (machineId === null) return payload;
  const r = await q.query<AgentRuntimeRow>(
    `SELECT t.agent_runtime AS pin, m.agent_runtime_default AS machine_default, m.features,
            m.agent_usage AS usage
       FROM ticket t, machine m
      WHERE t.id = $1 AND m.id = $2`,
    [ticketId, machineId],
  );
  const row = r.rows[0];
  if (row === undefined || !row.features.includes(DAEMON_FEATURE_CODEX)) return payload;
  const { runtime } = routeStart(payload, row, context, now);
  return runtime === 'codex' ? { ...payload, agent_runtime: 'codex' } : payload;
}
