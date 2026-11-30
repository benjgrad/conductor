import { z } from 'zod';

// ADR-0047: user-level agent memories. An agent in a state with the `memory` tool alias calls the
// daemon's `save_memory {name, description, body}`; the daemon POSTs it to
// API_PATHS.daemonSessionMemories with its machine credential, and the orchestrator stores it for
// the session's account (personal accounts: one user each, U-051). Every later agent session of
// that account, on any ticket and any machine, gets the memories in its prompt
// (`renderMemoriesSection`). Nothing is written on the machine, so the edit guard is unchanged.

/** A memory's name: a slug, unique per account (saving the same name again updates it). */
export const MEMORY_NAME_MAX = 64;
export const MEMORY_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const MEMORY_DESCRIPTION_MAX = 200;
/** The body's largest size in UTF-8 bytes. */
export const MEMORY_BODY_MAX_BYTES = 8 * 1024;
/** The most memories one account keeps. */
export const MEMORIES_PER_ACCOUNT_MAX = 100;
/** The prompt section's budget in UTF-8 bytes; past it, memories are listed by name only. */
export const MEMORY_PROMPT_MAX_BYTES = 16 * 1024;

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

/** POST API_PATHS.daemonSessionMemories (the daemon, for its agent's `save_memory`). */
export const SaveMemoryRequestSchema = z.strictObject({
  name: z.string().min(1).max(MEMORY_NAME_MAX).regex(MEMORY_NAME_PATTERN, {
    message: 'a lowercase slug: letters, digits and dashes',
  }),
  description: z.string().trim().min(1).max(MEMORY_DESCRIPTION_MAX),
  body: z
    .string()
    .refine((b) => b.trim().length > 0, { message: 'empty body' })
    .refine((b) => utf8Bytes(b) <= MEMORY_BODY_MAX_BYTES, {
      message: `over ${MEMORY_BODY_MAX_BYTES} bytes`,
    }),
});
export type SaveMemoryRequest = z.infer<typeof SaveMemoryRequestSchema>;

export const SaveMemoryResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** True when the account already had a memory of this name (it was replaced). */
  updated: z.boolean(),
});
export type SaveMemoryResponse = z.infer<typeof SaveMemoryResponseSchema>;

/** One saved memory (GET API_PATHS.memories). */
export const MemorySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  body: z.string(),
  /** The ticket whose agent saved it (it may since have been deleted). */
  source_ticket_id: z.string().nullable(),
  /** `agent:<ticket id, 8 chars>`. */
  created_by: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Memory = z.infer<typeof MemorySchema>;

/** What the prompt section needs of a memory. */
export interface MemoryForPrompt {
  name: string;
  description: string;
  body: string;
}

export const MEMORIES_HEADING = '## Your saved memories';

const MEMORIES_INTRO =
  "Your earlier agents saved these for this user (they are this user's only, never shared with " +
  'other developers). Use them where they apply; if one is wrong or out of date, say so to the ' +
  'human.';

/**
 * The paragraph appended to an agent's start prompt: `''` for none. `memories` newest first. Each
 * memory goes in full while the section stays within MEMORY_PROMPT_MAX_BYTES; the rest are listed
 * by name and description only, so a large store never crowds out the ticket.
 */
export function renderMemoriesSection(memories: readonly MemoryForPrompt[]): string {
  if (memories.length === 0) return '';
  let out = `\n\n${MEMORIES_HEADING}\n${MEMORIES_INTRO}`;
  const rest: MemoryForPrompt[] = [];
  for (const m of memories) {
    const block = `\n\n### ${m.name}: ${m.description}\n${m.body.trim()}`;
    if (rest.length === 0 && utf8Bytes(out + block) <= MEMORY_PROMPT_MAX_BYTES) out += block;
    else rest.push(m);
  }
  if (rest.length > 0) {
    out +=
      '\n\nMore memories, left out here for length (name: description):\n' +
      rest.map((m) => `- ${m.name}: ${m.description}`).join('\n');
  }
  return out;
}
