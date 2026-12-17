import { z } from 'zod';
import { isSafeBranchName } from '../domain.js';

// The agent's `set_branch` (10-contracts §Set branch): an agent asked for a branch name calls the
// daemon's `set_branch {name}`. The daemon renames the session's git branch, then POSTs
// API_PATHS.daemonSessionBranch with its machine credential; the orchestrator moves
// `session.branch` from `from` to `to` (compare-and-set) while the branch is unpublished (no PR,
// not shared with an earlier session of the ticket). A refusal makes the daemon rename it back.

/** The longest branch name an agent may set. */
export const BRANCH_NAME_MAX = 200;

/** POST API_PATHS.daemonSessionBranch (the daemon, for its agent's `set_branch`). */
export const SetBranchRequestSchema = z.strictObject({
  /** The session's branch as the daemon knows it (must still be `session.branch`). */
  from: z.string().min(1).max(BRANCH_NAME_MAX),
  /** The new name, as given (no prefix added). */
  to: z
    .string()
    .min(1)
    .max(BRANCH_NAME_MAX)
    .refine(isSafeBranchName, { message: 'not a safe git branch name' }),
});
export type SetBranchRequest = z.infer<typeof SetBranchRequestSchema>;

export const SetBranchResponseSchema = z.object({
  /** The session's branch now. */
  branch: z.string(),
});
export type SetBranchResponse = z.infer<typeof SetBranchResponseSchema>;
