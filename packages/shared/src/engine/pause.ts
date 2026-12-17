import type { JsonObject } from '../domain.js';
import {
  PAUSED_CONTEXT_KEY,
  PausedMarkSchema,
  type PausedMark,
  type SessionSnapshot,
} from './types.js';

// ADR-0048: the pause mark in `session.context` and the texts a pause and a resume use. apply.ts
// carries out `operator.pause` / `operator.resume`; the claim reads the mark's pin.

/** The session's `__paused` mark, or null (absent or unreadable). */
export function pausedMarkOf(context: Record<string, unknown>): PausedMark | null {
  const parsed = PausedMarkSchema.safeParse(context[PAUSED_CONTEXT_KEY]);
  return parsed.success ? parsed.data : null;
}

export function withPausedMark(
  context: SessionSnapshot['context'],
  mark: PausedMark,
): SessionSnapshot['context'] {
  // Optional fields that are absent stay absent (context is JSON: no `undefined` values).
  const json = Object.fromEntries(Object.entries(mark).filter(([, v]) => v !== undefined));
  return { ...context, [PAUSED_CONTEXT_KEY]: json as JsonObject };
}

export function withoutPausedMark(context: SessionSnapshot['context']): SessionSnapshot['context'] {
  if (!(PAUSED_CONTEXT_KEY in context)) return context;
  const rest = { ...context };
  delete rest[PAUSED_CONTEXT_KEY];
  return rest;
}

/** The kill reason of whatever a pause stops. */
export const PAUSE_KILL_REASON = 'ticket paused';

/** What a resumed agent is told first (its pending answer; an earlier unread one comes before). */
export const RESUME_TEXT =
  'The ticket was paused and has now been resumed: carry on where you left off ' +
  '(if you had finished, report your outcome again).';

/** The resume answer: an answer the agent never ran on first, labelled, then RESUME_TEXT. */
export function resumeAnswer(earlier: string | null, text: string = RESUME_TEXT): string {
  if (earlier === null || earlier.trim() === '') return text;
  return `Your earlier message (sent before the pause):\n${earlier}\n\n${text}`;
}

/** The question a human state re-opens with when the pause ended a gate step that left it. */
export const RESUMED_HUMAN_QUESTION = 'Resumed after a pause: choose the next step again.';

// ---------------------------------------------------------------- usage limits (ADR-0050)
//
// A Claude usage limit (a time window) pauses the session with a `resume_at`; the orchestrator's
// sweep resumes it (`pause.elapsed`) once the window has reset, and the claim gives the machine no
// work until then (`machine.usage_limited_until`).

/** Waited past the reported reset, so the first turn after it doesn't hit the limit again. */
export const USAGE_LIMIT_BUFFER_MS = 60_000;
/** When the CLI didn't say when the window resets: try again after this long. */
export const USAGE_LIMIT_FALLBACK_MS = 30 * 60_000;
/** The longest a usage-limit pause waits (the weekly window, with room to spare). */
export const USAGE_LIMIT_MAX_WAIT_MS = 8 * 24 * 60 * 60_000;
/** Automatic resumes in a row with no outcome in between; past this a human resumes. */
export const USAGE_LIMIT_MAX_AUTO_RESUMES = 5;
/** `retry_counters` key of the usage-limit pauses in a row (cleared by an outcome). */
export const USAGE_LIMIT_COUNTER = '__usage_limit';

/**
 * When a usage-limit pause resumes: the reset time plus USAGE_LIMIT_BUFFER_MS, no earlier than
 * `now` + the buffer and no later than `now` + USAGE_LIMIT_MAX_WAIT_MS; with no (or an unreadable)
 * reset time, `now` + USAGE_LIMIT_FALLBACK_MS.
 */
export function usageLimitResumeAt(now: Date, resetsAt: string | null): Date {
  const t = now.getTime();
  const reset = resetsAt === null ? NaN : Date.parse(resetsAt);
  if (!Number.isFinite(reset)) return new Date(t + USAGE_LIMIT_FALLBACK_MS);
  const at = Math.max(reset, t) + USAGE_LIMIT_BUFFER_MS;
  return new Date(Math.min(at, t + USAGE_LIMIT_MAX_WAIT_MS));
}

/** The pause reason a usage-limit pause records (and the board shows). */
export function usageLimitReason(
  limitType: string | null,
  resumeAt: Date | null,
  hits: number,
): string {
  const what = limitType
    ? `Claude usage limit reached (${limitType})`
    : 'Claude usage limit reached';
  return resumeAt !== null
    ? `${what}; resumes automatically at ${resumeAt.toISOString()}`
    : `${what} ${hits} times in a row without progress; resume it by hand`;
}

/** What an agent resumed after a usage-limit pause is told first. */
export const USAGE_LIMIT_RESUME_TEXT =
  'Conductor paused you because the Claude usage limit was reached; the limit window has now ' +
  'reset. Carry on where you left off (if you had finished, report your outcome again).';
