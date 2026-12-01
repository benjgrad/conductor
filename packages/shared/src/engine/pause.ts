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
  return { ...context, [PAUSED_CONTEXT_KEY]: { ...mark } };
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
export function resumeAnswer(earlier: string | null): string {
  if (earlier === null || earlier.trim() === '') return RESUME_TEXT;
  return `Your earlier message (sent before the pause):\n${earlier}\n\n${RESUME_TEXT}`;
}

/** The question a human state re-opens with when the pause ended a gate step that left it. */
export const RESUMED_HUMAN_QUESTION = 'Resumed after a pause: choose the next step again.';
