import { z } from 'zod';
import { IsoDateTimeSchema } from '../domain.js';

// ADR-0050: agent runtimes. A conversation runs on Claude Code (`claude`) or OpenAI Codex
// (`codex app-server`). The routing below is the one place that picks between them; the
// orchestrator calls it for every start_session (orchestrator/src/engine/agent-runtime.ts).

/** The agent CLIs a conversation can run on. Absent anywhere ≡ `claude`. */
export const AGENT_RUNTIMES = ['claude', 'codex'] as const;
export const AgentRuntimeSchema = z.enum(AGENT_RUNTIMES);
export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;

/** A machine's default for new conversations: `auto` routes by usage (`chooseAgentRuntime`). */
export const AGENT_RUNTIME_DEFAULTS = ['auto', 'claude', 'codex'] as const;
export const AgentRuntimeDefaultSchema = z.enum(AGENT_RUNTIME_DEFAULTS);
export type AgentRuntimeDefault = z.infer<typeof AgentRuntimeDefaultSchema>;

/** Display names, for questions and the UI. */
export const AGENT_RUNTIME_LABELS: Record<AgentRuntime, string> = {
  claude: 'Claude',
  codex: 'Codex',
};

/**
 * One subscription rate-limit window of a runtime, as the agent CLI last reported it. `window`
 * names it (`five_hour`, `seven_day`, `<n>m`, …; free text, new values appear); `used_percent`
 * 0-100, may exceed 100 (null = the CLI didn't say); `status` `warning` past the CLI's warning
 * threshold, `rejected` at or past the limit; `resets_at` when it resets (null = unknown).
 */
export const AgentUsageWindowSchema = z.object({
  window: z.string().min(1).max(40),
  used_percent: z.number().min(0).max(1000).nullable(),
  status: z.enum(['allowed', 'warning', 'rejected', 'unknown']),
  resets_at: IsoDateTimeSchema.nullable(),
});
export type AgentUsageWindow = z.infer<typeof AgentUsageWindowSchema>;
/** The most windows one runtime reports. */
export const AGENT_USAGE_WINDOWS_MAX = 8;
/** A runtime's usage on one machine (its login is the machine's), as of `observed_at`. */
export const AgentUsageSchema = z.object({
  runtime: AgentRuntimeSchema,
  windows: z.array(AgentUsageWindowSchema).max(AGENT_USAGE_WINDOWS_MAX),
  observed_at: IsoDateTimeSchema,
});
export type AgentUsage = z.infer<typeof AgentUsageSchema>;

/** `auto` moves new conversations off Claude once one of its windows is at or above this. */
export const AGENT_USAGE_SWITCH_PERCENT = 90;
/** Usage older than this is ignored (the machine may not have run that runtime since). */
export const AGENT_USAGE_STALE_MS = 6 * 60 * 60 * 1000;
/** How long a usage-limit switch avoids a runtime when the CLI didn't say when it resets. */
export const RATE_LIMIT_AVOID_DEFAULT_MS = 60 * 60 * 1000;
/** The most usage-limit restarts on another runtime per state visit. */
export const RATE_LIMIT_SWITCHES_MAX = 2;

/**
 * `context.__agent_runtime_avoid`: set by apply when a turn hit `runtime`'s usage limit and the
 * state restarted elsewhere; routing avoids `runtime` until `until`.
 */
export const AGENT_RUNTIME_AVOID_KEY = '__agent_runtime_avoid';
export const AgentRuntimeAvoidSchema = z.object({
  runtime: AgentRuntimeSchema,
  until: IsoDateTimeSchema,
});
export type AgentRuntimeAvoid = z.infer<typeof AgentRuntimeAvoidSchema>;

/**
 * `context.__agent_conversations`: conversation id → runtime, for every non-Claude conversation
 * of the session (worker, QA, triage, reviewer), so a resume keeps its runtime.
 */
export const AGENT_CONVERSATIONS_KEY = '__agent_conversations';
/** The most conversations remembered in AGENT_CONVERSATIONS_KEY (oldest dropped first). */
export const AGENT_CONVERSATIONS_MAX = 20;

/** Whether a usage window still says anything at `now` (fresh and not yet reset). */
function liveWindow(w: AgentUsageWindow, observedAt: string, now: Date): boolean {
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed) || now.getTime() - observed > AGENT_USAGE_STALE_MS) return false;
  if (w.resets_at !== null && Date.parse(w.resets_at) <= now.getTime()) return false;
  return true;
}

/**
 * Whether `runtime` is at its limit or near it on this machine: a live window rejected or at or
 * above AGENT_USAGE_SWITCH_PERCENT.
 */
export function runtimeLimited(
  usage: readonly AgentUsage[] | null | undefined,
  runtime: AgentRuntime,
  now: Date,
): boolean {
  const u = usage?.find((x) => x.runtime === runtime);
  if (u === undefined) return false;
  return u.windows.some(
    (w) =>
      liveWindow(w, u.observed_at, now) &&
      (w.status === 'rejected' ||
        (w.used_percent !== null && w.used_percent >= AGENT_USAGE_SWITCH_PERCENT)),
  );
}

/** The earliest future reset among `runtime`'s live rejected windows (null = unknown). */
export function runtimeResetsAt(
  usage: readonly AgentUsage[] | null | undefined,
  runtime: AgentRuntime,
  now: Date,
): string | null {
  const u = usage?.find((x) => x.runtime === runtime);
  let best: string | null = null;
  for (const w of u?.windows ?? []) {
    if (w.status !== 'rejected' || w.resets_at === null) continue;
    if (!liveWindow(w, u?.observed_at ?? '', now)) continue;
    if (best === null || Date.parse(w.resets_at) < Date.parse(best)) best = w.resets_at;
  }
  return best;
}

export interface ChooseAgentRuntimeInput {
  /** The runtime of the conversation being resumed; null for a fresh conversation. */
  resume: AgentRuntime | null;
  /** The ticket's pin (`ticket.agent_runtime`); null = none. */
  ticketPin: AgentRuntime | null;
  /** The machine's default (`machine.agent_runtime_default`). */
  machineDefault: AgentRuntimeDefault;
  /** The runtimes the machine's daemon can run (`claude` always; `codex` with its feature). */
  available: readonly AgentRuntime[];
  /** The machine's last reported usage (`machine.agent_usage`). */
  usage: readonly AgentUsage[] | null;
  /** The session's usage-limit switch marker (`context.__agent_runtime_avoid`), if any. */
  avoid: AgentRuntimeAvoid | null;
  now: Date;
}

export type AgentRuntimeReason =
  | 'resume'
  | 'rate_limited'
  | 'ticket_pin'
  | 'machine_default'
  | 'auto'
  | 'auto_usage';

/**
 * ADR-0050 §Routing: the runtime of one start_session. A resume always keeps its conversation's
 * runtime. A fresh conversation: away from a runtime that just hit its limit (the avoid marker,
 * when another runtime is available), else the ticket's pin, else the machine's default, else
 * (`auto`) Claude, unless a Claude window is at or above AGENT_USAGE_SWITCH_PERCENT or rejected
 * and Codex is available and not limited itself. A pin or default the machine can't run falls
 * through to the next rule.
 */
export function chooseAgentRuntime(input: ChooseAgentRuntimeInput): {
  runtime: AgentRuntime;
  reason: AgentRuntimeReason;
} {
  if (input.resume !== null) return { runtime: input.resume, reason: 'resume' };
  const can = (r: AgentRuntime): boolean => r === 'claude' || input.available.includes(r);
  const avoid =
    input.avoid !== null && Date.parse(input.avoid.until) > input.now.getTime()
      ? input.avoid.runtime
      : null;
  if (avoid !== null) {
    const other = AGENT_RUNTIMES.find((r) => r !== avoid && can(r));
    if (other !== undefined) return { runtime: other, reason: 'rate_limited' };
  }
  if (input.ticketPin !== null && can(input.ticketPin)) {
    return { runtime: input.ticketPin, reason: 'ticket_pin' };
  }
  if (input.machineDefault !== 'auto' && can(input.machineDefault)) {
    return { runtime: input.machineDefault, reason: 'machine_default' };
  }
  if (
    can('codex') &&
    runtimeLimited(input.usage, 'claude', input.now) &&
    !runtimeLimited(input.usage, 'codex', input.now)
  ) {
    return { runtime: 'codex', reason: 'auto_usage' };
  }
  return { runtime: 'claude', reason: 'auto' };
}

/** The runtime of conversation `id` per AGENT_CONVERSATIONS_KEY (absent ≡ `claude`). */
export function conversationRuntime(context: unknown, id: string): AgentRuntime {
  if (typeof context !== 'object' || context === null) return 'claude';
  const map = (context as Record<string, unknown>)[AGENT_CONVERSATIONS_KEY];
  if (typeof map !== 'object' || map === null) return 'claude';
  const r = AgentRuntimeSchema.safeParse((map as Record<string, unknown>)[id]);
  return r.success ? r.data : 'claude';
}
