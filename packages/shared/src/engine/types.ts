import { z } from 'zod';
import { AgentRuntimeSchema } from '../agents/runtime.js';
import { QuestionOptionsSchema } from '../protocol/question-options.js';
import {
  CommandKindSchema,
  InputRequestKindSchema,
  ReviewFailureSchema,
  IsoDateTimeSchema,
  JsonObjectSchema,
  SessionStatusSchema,
  TicketStatusSchema,
  UuidSchema,
} from '../domain.js';
import {
  ApprovalIdSchema,
  ConditionTypeSchema,
  TicketKindSchema,
  TicketSizeSchema,
  ENGINE_CAUSES,
  MoveActorSchema,
  MoveCauseSchema,
  NotifyDecisionSchema,
  TransitionActorSchema,
  type MoveCause,
  type WorkflowDefinition,
} from '../workflow/schema.js';
import { AgentTransitionOptionSchema } from '../workflow/transition-rules.js';
import { McpPolicySchema } from '../workflow/mcp.js';
import { ProposedChecksSchema, RepoChecksSchema } from '../workflow/repo-checks.js';
import { GitShaSchema, PR_FILES_MAX, PrFilePathSchema, PrUrlSchema } from '../protocol/actions.js';

// FSM engine contract (05). `apply()` is pure: no clock (pass `now`), no ids, no I/O.
// The orchestrator's EngineService (orchestrator/src/contracts.ts) persists the result
// (event row + session row + outbox rows) in one transaction. Implementation: M1-T04.

// ---------------------------------------------------------------- snapshot

/** Read-only ticket facts the engine needs to render prompts. */
export const SnapshotTicketSchema = z.object({
  id: UuidSchema,
  title: z.string(),
  body: z.string(),
  repo: z.string(),
  external_ref: z.string().nullable(),
  /**
   * ADR-0011: `ticket.kind`; filters transitions (`kinds`). null = matches both (U-062). Optional
   * so snapshots built before M1b still parse; absent ≡ null.
   */
  kind: TicketKindSchema.nullable().optional(),
  /** ADR-0037 §4 (C2): `ticket.size`; the planning prompt reads it. Absent ≡ null. */
  size: TicketSizeSchema.nullable().optional(),
  /**
   * ADR-0032 amendment: `ticket.model` (a schedule's). When set, the ticket's agent states start on
   * it instead of the state's own `model`; reviewer, QA and triage starts keep theirs. Absent ≡ null.
   */
  model: z.string().nullable().optional(),
});

/**
 * `session.pending_answer` (02): the answer waiting to be delivered as a start_session prompt.
 * `input_request_id` is null for a reopen message (ADR-0008): the human's text for the reopened
 * session's first start, which answers no input_request.
 */
export const PendingAnswerSchema = z.object({
  input_request_id: UuidSchema.nullable(),
  answer: z.string(),
});
export type PendingAnswer = z.infer<typeof PendingAnswerSchema>;

/**
 * ADR-0011: the live status of one external condition of a move step (`GateStep.conditions`).
 * - `todo`: not evaluated yet; `running`: an evaluation is in flight;
 * - `met` / `pending` / `failed`: the daemon's last answer (`EvaluateConditionsResult`);
 * - `disabled`: declared with `enabled: false` (skipped, never evaluated);
 * - `unsupported`: the machine can't evaluate it (M5 types); counts as pending;
 * - `skipped` (ADR-0037): short-circuited after an earlier condition was not met; counts as pending.
 */
export const ConditionStatusValueSchema = z.enum([
  'todo',
  'running',
  'met',
  'pending',
  'failed',
  'disabled',
  'unsupported',
  /** ADR-0037 P1: not evaluated this time (short-circuit: an earlier condition was not met). */
  'skipped',
]);
export type ConditionStatusValue = z.infer<typeof ConditionStatusValueSchema>;

export const ConditionStatusSchema = z.object({
  type: ConditionTypeSchema,
  /** `conditionLabel(condition)` at the time the step started. */
  label: z.string(),
  status: ConditionStatusValueSchema,
  /** The last observed value, e.g. `"1/2"` approvals; null before the first answer. */
  value: z.string().nullable(),
  /** Evidence for the human (a failing check's name, "gh not available: …"); null if none. */
  detail: z.string().nullable(),
  checked_at: IsoDateTimeSchema.nullable(),
  /**
   * The daemon's last answer (`met` / `pending` / `failed` / `unsupported`), kept while `status` is
   * `running` (which otherwise hides it). Absent before the first answer and on older rows.
   */
  answer: z.enum(['met', 'pending', 'failed', 'unsupported', 'skipped']).optional(),
});
export type ConditionStatus = z.infer<typeof ConditionStatusSchema>;

/** When and by whom a repo's check override was saved (`repo_checks.updated_at / updated_by`). */
export const RepoChecksMetaSchema = z.object({
  updated_at: IsoDateTimeSchema.nullable(),
  updated_by: z.string().nullable(),
});
export type RepoChecksMeta = z.infer<typeof RepoChecksMetaSchema>;

/**
 * A gate step (`session.step`): the session is checking whether it may enter a state.
 * - `kind: 'transition'`: ADR-0009, a requirements review on a gated transition (old versions).
 * - `kind: 'entry'`: ADR-0010, the requirements to enter a column (`states.<to>.entry`): checks,
 *   then the review, then conductor's actions, one `phase` at a time (old versions).
 * - `kind: 'move'`: ADR-0011, the `requires` of the transition `transition` out of `from`:
 *   held (ADR-0037 P4, only with `requires.concurrency`) → checks → review → actions →
 *   conditions. In `held` the session is `waiting_external` too, and `hold` says who it waits on. Label `moveStateLabel(from, to, transition)`, counter
 *   `moveCounterKey(from, transition)`. In `conditions` the session is `waiting_external`
 *   (U-059: worker ended, no wall time) and `conditions` holds the live checklist.
 * While it is set, `workflow_state` is a synthetic label (`reviewStateLabel` / `entryStateLabel` /
 * `moveStateLabel`) that names no workflow state: the timeout sweep keys on it, and events meant
 * for a real state are ignored. The board shows the card in its source column (`from`) with a
 * `checking` badge and `pending` checklist, except a move waiting only on PR approvals, which shows
 * in the first event column (`awaitingApprovalOnly`).
 * Persisted inside the `session.context` jsonb under STEP_CONTEXT_KEY (no migration; the legacy
 * ADR-0009 key REVIEW_CONTEXT_KEY is still read); `toSnapshot` lifts it out. Every field added
 * after M1 has a default, so older rows parse.
 */
export const GateStepSchema = z.object({
  /** Legacy `__review` rows have no kind: they are ADR-0009 transition reviews. */
  kind: z.enum(['transition', 'entry', 'move']).default('transition'),
  /** The state whose outcome selected the target (the card's column while checking). */
  from: z.string(),
  /** The outcome / transition name that selected the target. */
  outcome: z.string(),
  /** The state entered when every requirement is met (`RETURN_TO` already resolved). */
  to: z.string(),
  /** `attach: output` text for `to` (a counted object transition's goto leg), or null. */
  attachment: z.object({ from: z.string(), detail: z.string(), output: z.string() }).nullable(),
  /** What the source state reported (complete_state result / command output tail), for the prompt. */
  subject: z.string(),
  /** The reviewer's own Claude session (never the worker's `claude_session_id`). */
  claude_session_id: z.string().nullable(),
  /** The engine already nudged the reviewer once about a missing or malformed verdict. */
  nudged: z.boolean(),
  /** The phase running now (a transition review is always `review`). */
  phase: z.enum(['held', 'checks', 'review', 'actions', 'conditions']).default('review'),
  /** ADR-0010: index of the check (phase `checks`) or action (phase `actions`) running now. */
  index: z.number().int().nonnegative().default(0),
  /**
   * ADR-0010: the worktree `HEAD` the checks ran on (reported with the first check's exit). The
   * review is told this commit and open_pr pushes exactly it. null before the first check.
   */
  head_sha: z.string().nullable().default(null),
  /** ADR-0011 (`kind: 'move'`): the transition's name (= `outcome`); null for older kinds. */
  transition: z.string().nullable().default(null),
  /** ADR-0011 (`kind: 'move'`): who took it, for the `state_entered` record. */
  actor: TransitionActorSchema.nullable().default(null),
  /** ADR-0011 (`kind: 'move'`): the agent's / human's reason, for the `state_entered` record. */
  reason: z.string().nullable().default(null),
  /**
   * ADR-0011: one status per declared condition, in declaration order (disabled ones included as
   * `disabled`). Empty until the conditions phase starts.
   */
  conditions: z.array(ConditionStatusSchema).default([]),
  /** ADR-0011: when `condition_timeout` passes (→ `on_unmet.else`, U-063); null outside it. */
  conditions_deadline: IsoDateTimeSchema.nullable().default(null),
  /**
   * ADR-0011: the current poll interval in ms (starts at `condition_poll`, doubles after an
   * unchanged result, capped at MAX_CONDITION_POLL). null outside the conditions phase.
   */
  conditions_poll_ms: z.number().int().positive().nullable().default(null),
  /**
   * When the conditions phase started (`pr_checks_green.no_checks_after` counts from it, U-072).
   * null outside it; defaults to null, so older rows parse (they count from now).
   */
  conditions_started_at: IsoDateTimeSchema.nullable().default(null),
  /**
   * ADR-0011 (U-058): a note for the checklist, e.g. CONDITIONS_NO_MACHINE_NOTE while the
   * evaluation was refused or timed out. null when there is nothing to say.
   */
  conditions_note: z.string().nullable().default(null),
  /**
   * ADR-0020 §5 (M2r-T04): the approvals the human gave for this move, for the audit and
   * `merge_pr.approved_paths`: who ticked them, the active approval ids, and each one's matched
   * files. null when none; defaults to null, so older rows parse.
   */
  approvals: z
    .object({
      who: z.string().min(1).max(200),
      ids: z.array(ApprovalIdSchema).max(5),
      files: z.record(ApprovalIdSchema, z.array(PrFilePathSchema).max(PR_FILES_MAX)),
    })
    .nullable()
    .default(null),
  /**
   * ADR-0030: the repo's check override, pinned when the step started (the session's
   * `repo_checks` then), so an edit while the step runs can't shift `index` against another list.
   * null = the definition's checks. Defaults to null, so older rows parse.
   */
  repo_checks: RepoChecksSchema.nullable().default(null),
  /** Who saved `repo_checks` and when (the session's `repo_checks_meta` then); null = unknown. */
  repo_checks_meta: RepoChecksMetaSchema.nullable().default(null),
  /**
   * ADR-0037 P4: when the step started (a move's place in a concurrency queue: oldest first).
   * null on rows written before T7.
   */
  started_at: IsoDateTimeSchema.nullable().default(null),
  /**
   * ADR-0037 P4: while `phase` is `held`, the tickets it waits behind (oldest first; [] until the
   * first check), since when, and when `hold_timeout` passes (→ `on_unmet.else`). null otherwise.
   */
  hold: z
    .object({
      behind: z.array(z.string()).max(50),
      since: IsoDateTimeSchema,
      deadline: IsoDateTimeSchema,
    })
    .nullable()
    .default(null),
  /**
   * ADR-0037 P4: a check found it at `max_in_flight` at least once, so the move was really held:
   * its landing records `cause: 'concurrency_released'`.
   */
  held: z.boolean().default(false),
  /**
   * How many times this step's checks were re-run because the machine's daemon restarted under
   * them (`machine.lost {reason: 'daemon_restarted'}`); capped at GATE_RESTART_RETRIES_MAX, then
   * the session parks. Defaults to 0, so older rows parse.
   */
  restart_retries: z.number().int().nonnegative().default(0),
  /**
   * R3: the checks of this attempt the daemon skipped (no change matched their `paths`), by
   * index into the step's checks, with the daemon's reason. They count as passed.
   */
  skipped_checks: z
    .array(z.object({ index: z.number().int().nonnegative(), reason: z.string() }))
    .default([]),
  /**
   * ADR-0045: the ticket's requirements (`context.__requirements` texts) when the step started.
   * A review checks them after the gate's own items; pinned so an edit while the step runs can't
   * shift the verdict against another list. Defaults to [], so older rows parse.
   */
  requirements: z.array(z.string()).default([]),
});
export type GateStep = z.infer<typeof GateStepSchema>;
/** ADR-0037 P4: `GateStep.hold` while held. */
export type GateHold = NonNullable<GateStep['hold']>;
/** ADR-0009 name of GateStepSchema. */
export const ReviewStepSchema = GateStepSchema;
export type ReviewStep = GateStep;

/**
 * The session as the engine sees it. Mirrors the `session` row (02) with DB encodings
 * removed (numbers are numbers, timestamps ISO strings), plus the ticket facts.
 */
export const SessionSnapshotSchema = z.object({
  id: UuidSchema,
  ticket: SnapshotTicketSchema,
  machine_id: z.string().nullable(),
  workflow_id: z.string(),
  workflow_version: z.number().int().positive(),
  /** null until the first `session.assigned` enters `def.start`. */
  workflow_state: z.string().nullable(),
  status: SessionStatusSchema,
  fencing_token: z.number().int().nonnegative(),
  /**
   * The worker's Claude conversation; every agent start_session resumes it when set. Its
   * transcript lives only on the machine that ran it: a start refused `no_conversation`
   * (NO_CONVERSATION_REASON, the claiming machine doesn't have it) sets it back to null, so the
   * re-claim starts a fresh conversation (10-contracts §Refusals).
   */
  claude_session_id: z.string().nullable(),
  /**
   * command_id of the current `start_session` (the agent process this visit owns). Written by the
   * EngineService wrapper when it allocates a start_session effect's command_id (apply never
   * assigns ids). apply ignores `session.started` / `agent.exited` whose command_id differs.
   */
  agent_command_id: UuidSchema.nullable(),
  /**
   * A live Claude process exists for `agent_command_id`. The wrapper sets it false when it
   * allocates a start_session; apply sets it true on a matching `session.started` and false on a
   * matching `agent.exited` or on `command.refused` with reason `no_live_process`. When false,
   * apply answers an `input.provided` with start_session(resume_claude_session_id, prompt =
   * answer) instead of send_input (10-contracts §Resume). A refused start_session (any reason,
   * `no_conversation` included) leaves it false.
   */
  agent_process_live: z.boolean(),
  /**
   * The human answer apply has accepted but the agent has not started running on yet (10-contracts
   * §Pending answer). `input.provided` stores it; every start_session apply emits while it is set
   * (the `no_live_process` re-answer, the exit-while-parked resume, and the `session.assigned`
   * re-emit after a requeue) uses `answer` as its `prompt` with `resume_claude_session_id`. Kept
   * through a `no_conversation` refusal: with `claude_session_id` then null, the re-claim renders
   * the full state prompt with the answer in it instead.
   * Cleared when the agent is running on it: a matching `session.started`, or (live send_input
   * path, whose accepted ack is not an engine event) the agent's next `complete_state` /
   * `ask_user`; also cleared when apply enters a different state. A reopened session (ADR-0008)
   * is created with it set (`input_request_id: null`, the human's message) and `workflow_state`
   * null: its first `session.assigned` enters `def.start` delivering it.
   */
  pending_answer: PendingAnswerSchema.nullable(),
  /** `"<from>-><goto>"` → times taken (05 §Retry loops). */
  retry_counters: z.record(z.string(), z.number().int().nonnegative()),
  /** state → times entered; the `visit_n` of idempotency keys (05 §Idempotency). */
  state_visits: z.record(z.string(), z.number().int().nonnegative()),
  state_entered_at: IsoDateTimeSchema,
  /** When the current state's `timeout` fires; null if it has none. */
  state_deadline: IsoDateTimeSchema.nullable(),
  /** The state that routed into the current `human` state (05 §needs_input). */
  return_to: z.string().nullable(),
  spend_usd: z.number().nonnegative(),
  /** claude_session_id → last cumulative `total_usd` seen (ADR-0005; 02 `claude_spend_totals`). */
  claude_spend_totals: z.record(z.string(), z.number().nonnegative()),
  /**
   * Maintained by apply (10-contracts §Wall time): on every state transition it adds
   * `now - state_entered_at` for the state being left, except `human` and `event` states (parked
   * time does not count toward `budget.minutes`, 09), then resets `state_entered_at = now`. A
   * requeue banks the time so far and the re-claim restarts the clock, so queued time never
   * counts.
   */
  wall_seconds: z.number().nonnegative(),
  /** state name → its `complete_state` result, e.g. `{open_pr: {pr_url}}`. */
  context: z.record(z.string(), JsonObjectSchema),
  /** The gate step in progress (ADR-0009 review / ADR-0010 entry), or null. See GateStepSchema. */
  step: GateStepSchema.nullable(),
  /**
   * ADR-0030: the ticket repo's check override (`repo_checks` row), read by the EngineService
   * wrapper with the session. A new gate step pins it (`step.repo_checks`). Absent ≡ null (none).
   */
  repo_checks: RepoChecksSchema.nullable().optional(),
  /** When and by whom `repo_checks` was saved (named in a setup failure). Absent ≡ null. */
  repo_checks_meta: RepoChecksMetaSchema.nullable().optional(),
  /**
   * `session.branch`, fixed at claim (sessionBranch). Read-only for apply: it never recomputes the
   * name from the ticket, whose title may have been edited since. Absent ≡ null (older snapshots).
   */
  branch: z.string().nullable().optional(),
  /**
   * ADR-0037 P6: the `once` transitions that already pushed on this ticket (`session
   * .notified_transitions`, carried by a reopen). Written by apply only under a `notify` policy.
   * Absent ≡ [].
   */
  notified_transitions: z.array(z.string()).optional(),
  /**
   * ADR-0037 P1 (T6): when the current human / event state's `watch` checks next
   * (`session.watch_deadline`); null when the state has no watch or the session left it. The
   * watch sweep feeds `watch.fired` for it. Absent ≡ null (older snapshots).
   */
  watch_deadline: IsoDateTimeSchema.nullable().optional(),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

// ---------------------------------------------------------------- events

/** Why a machine was lost (`machine.lost.reason`, U-068; see the lost machines section). */
export const MACHINE_LOST_REASONS = [
  'lease_expired',
  'revoked',
  'pinned_machine_offline',
  'daemon_restarted',
] as const;
export const MachineLostReasonSchema = z.enum(MACHINE_LOST_REASONS);
export type MachineLostReason = z.infer<typeof MachineLostReasonSchema>;

/**
 * Engine events. `type` doubles as `event.type` in the event table (02). Sources:
 * D = daemon session_event via gateway (T11), O = orchestrator internal, U = REST (T08).
 */
export const EngineEventSchema = z.discriminatedUnion('type', [
  /**
   * O: the claim (T11) assigned the session to a machine. Accepted only from `queued`. Enters
   * `def.start` if `workflow_state` is null, else re-emits the current state's command (a
   * start_session resumes when `claude_session_id` is set; its prompt is `pending_answer.answer`
   * when set). Into an agent state → `assigned` + start_session (→ `running` on `session.started`).
   * Into a command state → straight to `running` + run_cmd: no `started` exists for run_cmd
   * (U-024).
   */
  z.object({ type: z.literal('session.assigned'), machine_id: z.string() }),
  /**
   * O: the daemon refused an outbox command (`command_ack accepted=false`). T11 emits it for every
   * refused ack, in the tx that marks the outbox row `failed`; T04's dispatcher emits it for a
   * start_session ack timeout (reason `ack_timeout`). apply routing (10-contracts §Refusals):
   * start_session → queued + ticket ready + agent_command_id = null + agent_process_live = false
   * (the wrapper also bumps fencing_token), so a process the timed-out command spawned anyway can't
   * move the session to running and its events go stale (10-contracts §Orphaned processes);
   * send_input `no_live_process` → agent_process_live = false and re-answer via
   * start_session(resume); run_cmd → outcome `fail`; kill → ignored (`kill_refused`);
   * send_message → ignored (`message_refused`, ADR-0007: best effort, never re-routes).
   * U-025: a start_session refusal is ignored (`command_id_mismatch`) unless `command_id` equals
   * `agent_command_id` AND `agent_process_live` is false (a matching `started` already arrived:
   * the process is up and only the ack was lost). The wrapper bumps fencing_token only when the
   * refusal was not ignored.
   */
  z.object({
    type: z.literal('command.refused'),
    command_id: UuidSchema,
    command_kind: CommandKindSchema,
    reason: z.string(),
  }),
  /**
   * D `started` (emitted only for start_session, never run_cmd): worktree ready, Claude process
   * running. → running, agent_process_live = true. Ignored unless `command_id` equals
   * `agent_command_id` (null after a refused/timed-out start_session); when ignored, the gateway
   * kills that process (`kill.target_command_id` = this command_id). The wrapper (not apply) UPDATEs session.worktree_path, branch and
   * port_range (`[base, base+count)`) from it in the same transaction.
   */
  z.object({
    type: z.literal('session.started'),
    command_id: UuidSchema,
    worktree_path: z.string(),
    branch: z.string(),
    port_range: z.object({
      base: z.number().int().positive(),
      count: z.number().int().positive(),
    }),
  }),
  /**
   * D `claude_session_id`. While a review step runs (ADR-0009) it is the reviewer's and goes to
   * `review.claude_session_id`; `claude_session_id` stays the worker's.
   */
  z.object({
    type: z.literal('agent.claude_session_id'),
    claude_session_id: z.string(),
    /** ADR-0051: the runtime the conversation belongs to. Absent ≡ `claude`. */
    runtime: AgentRuntimeSchema.optional(),
  }),
  /**
   * D `complete_state`: the agent takes transition `transition` (ADR-0011) with `reason`. A null or
   * absent `transition` means `done` (old prompts). The name must be an agent-actor transition
   * of the current state matching the ticket's kind, else apply routes to needs_input
   * (`agent_question`, `unknownTransitionQuestion(name)`, the U-028 path). The state's guard runs
   * first (failed guard → `fail`). While a review step runs it is the reviewer's verdict
   * (ADR-0009, apply.ts §Requirements review) and `transition` is ignored.
   */
  z.object({
    type: z.literal('agent.complete_state'),
    result: JsonObjectSchema,
    /** ADR-0011. Absent ≡ null ≡ `done`. */
    transition: z.string().nullable().optional(),
    /** ADR-0011: why; the question for a `question: true` transition. Absent ≡ null. */
    reason: z.string().nullable().optional(),
  }),
  /**
   * D `ask_user`: outcome `ask_user`, input_request kind `agent_question`. `options` (Questions
   * UX): the agent's choices, copied onto that input_request.
   */
  z.object({
    type: z.literal('agent.ask_user'),
    question: z.string(),
    options: QuestionOptionsSchema.optional(),
    /**
     * A repo-checks change proposed with the question. apply ignores it; the EngineService wrapper
     * stores it as a change proposal linked to the ticket and the input request it opens.
     */
    proposed_checks: ProposedChecksSchema.optional(),
  }),
  /**
   * D `no_outcome` (U-028, ADR-0005 addendum): two turns in a row ended without complete_state or
   * ask_user (the second one after the daemon's nudge). Routed like `agent.ask_user` (outcome
   * `ask_user`, input_request kind `agent_question`) with the question `NO_OUTCOME_QUESTION`
   * plus the last output. The process stays alive, so the answer goes back via send_input.
   */
  z.object({
    type: z.literal('agent.no_outcome'),
    last_output: z.string(),
    review_failure: ReviewFailureSchema.optional(),
  }),
  /**
   * D `usage_limited` (ADR-0050): the agent's Claude account hit a usage limit (a time window,
   * e.g. the 5-hour or weekly one). `resets_at` is when the window resets, null when the CLI didn't
   * say. Accepted while `assigned` / `running` (a gate step included): the session is paused as
   * `operator.pause` does, with `cause: usage_limit` and a `resume_at` in the mark (see
   * `usageLimitResumeAt`), so the sweep resumes it (`pause.elapsed`) once the window has reset.
   * After USAGE_LIMIT_MAX_AUTO_RESUMES pauses in a row with no outcome, `resume_at` is null: a
   * human resumes it. The wrapper also sets the machine's `usage_limited_until`.
   * ADR-0051: with an `alternatives` runtime other than `runtime` (and fewer than
   * RATE_LIMIT_SWITCHES_MAX switches this visit, not QA / triage) the state restarts there as a
   * fresh conversation instead (`onRateLimited`); the gateway empties it for a pinned ticket.
   */
  z.object({
    type: z.literal('agent.usage_limited'),
    resets_at: IsoDateTimeSchema.nullable(),
    limit_type: z.string().max(64).nullable(),
    message: z.string().max(1000),
    runtime: AgentRuntimeSchema.optional(),
    alternatives: z.array(AgentRuntimeSchema).optional(),
  }),
  /**
   * D `exit`: the Claude process of start_session `command_id` exited. Ignored unless
   * `command_id` equals `agent_command_id` (a late exit of an earlier visit's process). Otherwise
   * agent_process_live = false; while `running` without a prior complete_state this is outcome
   * `fail`; while parked (`needs_input`) it only clears agent_process_live. `stderr_tail` (the
   * daemon's last stderr lines, optional): its last non-empty line goes into the failure question.
   */
  z.object({
    type: z.literal('agent.exited'),
    command_id: UuidSchema,
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
    stderr_tail: z.string().optional(),
  }),
  /**
   * D `cmd_exit`: exit_code 0 → `exit_0`; otherwise `fail`. `timed_out` → `timeout` if the
   * state maps it, else `fail`. `output_tail` is what `attach: output` attaches.
   */
  z.object({
    type: z.literal('command.exited'),
    command_id: UuidSchema,
    exit_code: z.number().int().nullable(),
    timed_out: z.boolean(),
    output_tail: z.string(),
    /** ADR-0010: the worktree `HEAD` when the command started (null/absent = unknown). */
    head_sha: z.string().nullable().optional(),
    /**
     * ADR-0010: a `require_clean` command found uncommitted changes and did not run: the
     * `git status --porcelain` lines.
     */
    dirty: z.array(z.string()).optional(),
    /** ADR-0010: the fresh checkout's setup command failed (the check did not run). */
    setup_failed: z.boolean().optional(),
    /** With `setup_failed`: the setup command that ran (after lockfile auto-detect). */
    setup_cmd: z.string().optional(),
    /** With `setup_failed`: the same setup on the base branch's tip (cmd_exit `setup_on_base`). */
    setup_on_base: z.enum(['pass', 'fail', 'unknown']).optional(),
    /** The base branch that probe used. */
    base_ref: z.string().optional(),
    /** The check did not run, and why; `exit_code` is null but nothing was killed. */
    not_run: z.string().optional(),
    /** The session branch has no commits ahead of origin's default branch (the check did not run). */
    no_commits: z.boolean().optional(),
    /** R3: no change matched the check's `paths`, so it did not run (counts as passed): why. */
    skipped: z.string().optional(),
  }),
  /**
   * D `spend`: cumulative per claude_session_id (ADR-0005). apply adds only
   * max(0, total_usd - claude_spend_totals[id]) to spend_usd (see engine/spend.ts).
   */
  z.object({
    type: z.literal('spend.reported'),
    claude_session_id: z.string(),
    total_usd: z.number().nonnegative(),
  }),
  /** U: answer to the open input_request. `goto` = "skip to <state>" (06). */
  z.object({
    type: z.literal('input.provided'),
    input_request_id: UuidSchema,
    answer: z.string(),
    goto: z.string().optional(),
    /**
     * 06 §Attachments (chat): human attachments sent with the answer, already linked to the
     * ticket. apply ignores them; the wrapper puts them on the `send_input` (a resume's
     * start_session carries them as the ticket's).
     */
    attachment_ids: z.array(UuidSchema).optional(),
  }),
  /** O/U: a named external event for an `event` state's `wait_for` (e.g. `ui.approve`). */
  z.object({
    type: z.literal('external.event'),
    name: z.string().min(1),
    data: JsonObjectSchema.optional(),
  }),
  /** O: timeout sweep. Ignored unless `state` and `deadline` match the snapshot. */
  z.object({
    type: z.literal('timer.fired'),
    state: z.string(),
    deadline: IsoDateTimeSchema,
  }),
  /**
   * O (ADR-0037 P1, T6): the watch sweep. `watch_deadline` passed (or the orchestrator nudged it:
   * a merge or push on the same repo). Ignored (`stale_timer`) unless `state` and `deadline` match
   * the snapshot's `workflow_state` and `watch_deadline` and the session is parked there.
   */
  z.object({
    type: z.literal('watch.fired'),
    state: z.string(),
    deadline: IsoDateTimeSchema,
  }),
  /**
   * O (ADR-0037 P4, T7): the holders of a `held` move step, computed by the EngineService
   * wrapper in its transaction (it replaces the step's `timer.fired` with this event). Ignored
   * (`stale_timer`) unless `state` and `deadline` match the snapshot and the step is `held`.
   * `holders`: the sessions in flight on the same key ahead of this one, oldest first.
   */
  z.object({
    type: z.literal('concurrency.checked'),
    state: z.string(),
    deadline: IsoDateTimeSchema,
    holders: z.array(z.object({ session_id: z.string(), ticket_id: z.string() })).max(50),
  }),
  /**
   * O: budget exceeded → `def.on_budget_exceeded`, kind `budget_exceeded` (09 §Spend tracking).
   * Legacy: budgets are no longer enforced (2026-11-11), so nothing emits it any more. apply still
   * routes it, re-checking the verdict on its own snapshot (`within_budget` otherwise), so
   * requests opened before the removal stay answerable; `spent` / `limit` are informational.
   */
  z.object({
    type: z.literal('budget.exceeded'),
    dimension: z.enum(['usd', 'minutes']),
    spent: z.number().nonnegative(),
    limit: z.number().nonnegative(),
  }),
  /**
   * D `action_result` (ADR-0010): conductor finished an entry action (`run_action`), e.g. open_pr.
   * `result` (e.g. `{pr_url}`) on success, `error` (a sentence for the human) on failure. Accepted
   * only in an entry step's `actions` phase for that action; a failure goes to `on_unmet.else`.
   */
  z.object({
    type: z.literal('action.completed'),
    command_id: UuidSchema,
    action: z.string(),
    result: JsonObjectSchema.nullable(),
    error: z.string().nullable(),
  }),
  /**
   * U: a human takes transition `name` (ADR-0011; POST /api/sessions/:id/transition, actor =
   * who, e.g. `ui`). Accepted from a human state (`needs_input`), or from an event state for an
   * `actor: human` transition; ignored `wrong_status` elsewhere (incl. during a gate step), and
   * `unknown_transition` / `transition_not_allowed` for a name that isn't a human-actor
   * transition of the state for the ticket's kind. `RETURN_TO` resolves to `return_to`. `text`
   * is delivered like an answer when the target is the asking agent state (pending answer), and
   * is the move's reason otherwise. The wrapper closes the open input_request (answer = `text`
   * ?? `"[<name>]"`, answered_by = `actor`). `requires` on the transition runs as a move step.
   */
  z.object({
    type: z.literal('human.transition'),
    name: z.string().min(1),
    text: z.string().nullable(),
    actor: z.string().min(1),
    /**
     * The open input_request this move answers (the route fills it; null/absent when none).
     * apply uses it like `input.provided`'s: a RETURN_TO move into the asking agent whose
     * process is still parked live answers with `send_input {input_request_id}`.
     */
    input_request_id: UuidSchema.nullable().optional(),
    /**
     * ADR-0020 §5: the approval ids the human ticked (`TransitionSessionRequest.approvals`).
     * Absent ≡ []. A transition with an active approval not listed here is ignored
     * `approval_required` (M2r-T04).
     */
    approvals: z.array(ApprovalIdSchema).max(5).optional(),
  }),
  /**
   * U: "Start fresh conversation…" (POST /api/sessions/:id/fresh-conversation, actor = who, e.g.
   * `ui`): a manual escape hatch for an agent whose Claude conversation is broken (not on the
   * machine, corrupt transcript, keeps crashing on resume). Accepted only while parked: status
   * `needs_input` in a `human` state whose `return_to` names an `agent` state, outside a gate step
   * and not after a revoked machine; ignored `wrong_status` otherwise. apply ends a live parked
   * process (targeted kill), forgets `claude_session_id` (a `conversation_reset {reason:
   * 'user_requested'}` effect when it was set) and enters `return_to` with `text` as the answer:
   * with no conversation to resume, the start_session renders the state's full prompt with the
   * answer in it. No machine → requeue (pending answer kept). The wrapper closes the open
   * input_request (answer = `text`, answered_by = `actor`) and bumps the fencing token.
   */
  z.object({
    type: z.literal('human.fresh_conversation'),
    text: z.string().trim().min(1),
    actor: z.string().min(1),
    /** The open input_request this answers (the route fills it; null/absent when none). */
    input_request_id: UuidSchema.nullable().optional(),
  }),
  /**
   * O (M2-T20): the session's machine is gone (U-068). Full semantics: 10-contracts §Machines
   * protocol v2, Lost machines (M2-T06 implements them in apply). Sources: the reaper on a lease
   * past its expiry plus the 2-minute grace (`lease_expired`); `revokeMachine`'s caller
   * (`revoked`); the reaper for a pinned queued session whose machine has been offline for
   * `offline_ms` (`pinned_machine_offline`, TD-088); the gateway's reconnect reconciliation for
   * an on-machine session the daemon's first heartbeat after `register` doesn't list
   * (`daemon_restarted`: a gate step's checks are re-run, a parked process is only marked gone).
   * apply is pure and trusts the event: the pin
   * check is the reaper's SQL, and the snapshot has no pin field. `machine_name` is the display
   * name for the question (absent → `machine_id`).
   */
  z.object({
    type: z.literal('machine.lost'),
    machine_id: z.string().min(1),
    reason: MachineLostReasonSchema,
    machine_name: z.string().min(1).optional(),
    /**
     * `pinned_machine_offline` only: how long the machine has been offline (the reaper's
     * threshold, PINNED_MACHINE_OFFLINE_AFTER_MS unless CONDUCTOR_PIN_OFFLINE_MS overrides it).
     */
    offline_ms: z.number().int().positive().optional(),
  }),
  /**
   * U: operator cancel (POST /cancel). → failed, kill (null target: everything the session runs,
   * a parked agent process included; BUG-1), agent_command_id = null, agent_process_live = false.
   */
  z.object({ type: z.literal('operator.cancel'), reason: z.string().optional() }),
  /**
   * U: ADR-0048 pause (POST /api/tickets/:id/pause, MCP pause_ticket). Accepted in any
   * non-terminal status but `paused`. Ends a gate step (`leaveStep`, killed), kills what runs on the
   * machine (the agent process, a command, a connector, a parked live process), banks the wall time,
   * clears the state deadline, the watch and an armed default, records `context.__paused`
   * (PausedMark) and → `paused`. The open input_request of a human state stays open. A queued
   * session's ticket → `in_progress` (the claim never takes it).
   */
  z.object({ type: z.literal('operator.pause'), reason: z.string().max(500).optional() }),
  /**
   * U: ADR-0048 resume (POST /api/tickets/:id/resume, MCP resume_ticket). Only while `paused`.
   * Back where it was paused: an agent / command / connector state (or none yet) is requeued
   * (machine_id null, ticket `ready`), an agent with a resume message as its pending answer, and
   * the mark (`resumed: true`) pins the claim to the machine it was paused on until the agent runs
   * again; a human state → `needs_input` (its request untouched), an event state →
   * `waiting_external`, each with its deadline and watch re-armed.
   */
  z.object({ type: z.literal('operator.resume') }),
  /**
   * O: ADR-0050, the sweep's: a usage-limit pause's `resume_at` has passed. Resumes the session
   * like `operator.resume` only while it is paused by a usage limit with this very `resume_at`;
   * anything else is `stale_timer` (a human paused, resumed or cancelled it meanwhile).
   */
  z.object({ type: z.literal('pause.elapsed'), resume_at: IsoDateTimeSchema }),
  /**
   * U/O: re-run the gate whose setup failed on conductor's check config (a `check_config` request,
   * `context.__check_config`). Sent by the board's "Retry checks" and by the orchestrator after the
   * repo's checks change. Accepted only while the session still waits in that very visit of the
   * human state; otherwise `wrong_status`. The wrapper answers the open input_request.
   */
  z.object({ type: z.literal('gate.retry'), actor: z.string().min(1) }),
  /**
   * U: a human's message to the running agent (POST /messages, ADR-0007). Accepted only while
   * `running` an `agent` state with `agent_process_live`; otherwise ignored (`wrong_status`),
   * including during a requirements review (ADR-0009: the reviewer judges on its own). Accepted → one `send_message` effect and nothing else: no state change, no transition
   * (transitions only on outcomes). A `/...` text is passed through; Claude Code runs it as a
   * slash command.
   */
  z.object({
    type: z.literal('operator.message'),
    text: z.string().min(1),
    /** 06 §Attachments (chat): as `input.provided`'s; the wrapper puts them on `send_message`. */
    attachment_ids: z.array(UuidSchema).optional(),
    /**
     * ADR-0049: stop the tool the agent is running now and deliver the message right after
     * ("Interrupt & send"). Absent or false: folded in between tool calls, as ADR-0007.
     */
    interrupt: z.boolean().optional(),
  }),
  /**
   * O (ADR-0041): the default-answer sweep. The open request's `default_at` passed with no human
   * answer. Ignored (`stale_timer`) unless the session is parked in `state`, on the visit the
   * default was armed for (`context.__default`), with the same `deadline`. Applied → the agent's
   * recommended answer goes to `return_to` like an answer (cause `default_taken`, actor
   * `system`); the wrapper closes the request (answered_by `system`) and pushes.
   */
  z.object({
    type: z.literal('default.fired'),
    state: z.string(),
    deadline: IsoDateTimeSchema,
    input_request_id: UuidSchema,
  }),
  /**
   * U (ADR-0041): a human overrules the answer conductor gave on their behalf. Accepted only while
   * the session is still on the visit of the agent state that answer went to (`queued`,
   * `assigned` or `running`); otherwise `wrong_status`. A live agent gets the correction as a
   * `send_message`, else it joins the pending answer. No state change.
   */
  z.object({
    type: z.literal('human.overrule'),
    input_request_id: UuidSchema,
    text: z.string().trim().min(1),
    actor: z.string().min(1),
  }),
  /**
   * U (ADR-0045): a human sets the ticket's requirements checklist (`context.__requirements`):
   * `items`, or the agent's open proposal with `apply_proposal`. Accepted in every non-terminal
   * status except while a review runs (`wrong_status`: the reviewer judges the list it was given).
   * A list that doesn't parse (or no proposal to apply) → `invalid_requirements`. No state change,
   * no transition; a live agent is told the new list (`send_message`).
   */
  z.object({
    type: z.literal('human.requirements'),
    items: z.array(z.string()).max(100).optional(),
    apply_proposal: z.boolean().optional(),
    actor: z.string().min(1),
  }),
]);
export type EngineEvent = z.infer<typeof EngineEventSchema>;
export type EngineEventType = EngineEvent['type'];

// ---------------------------------------------------------------- effects

/**
 * Why a Claude conversation was forgotten (`conversation_reset.reason`): `not_on_machine` (a
 * start refused `no_conversation`), `user_requested` (`human.fresh_conversation`).
 */
export const CONVERSATION_RESET_REASONS = [
  'not_on_machine',
  'user_requested',
  // ADR-0051: the runtime hit its usage limit and the state restarted on another runtime.
  'rate_limited',
] as const;
export const ConversationResetReasonSchema = z.enum(CONVERSATION_RESET_REASONS);
export type ConversationResetReason = z.infer<typeof ConversationResetReasonSchema>;

/** The `state_entered.transition` of a `human.fresh_conversation` (not a workflow transition). */
export const FRESH_CONVERSATION_MOVE = 'fresh_conversation';

/**
 * The `state_entered.transition` of an `operator.message` that ends a pending conditions phase
 * and resumes the source agent (not a workflow transition).
 */
export const MESSAGE_MOVE = 'message';

/**
 * The `transition` recorded (actor `engine`) when conductor routed a session on its own, on rows
 * written before ADR-0037 P7 only: read (the timeline words them), no longer written. New rows
 * carry a `cause` (`causeTitle`), actor `system`, and the gate's transition name.
 */
export const ENGINE_MOVE = {
  /** A gate's requirements were not met (a check failed, review items unmet): back to `on_unmet.goto`. */
  unmet: 'requirements_unmet',
  /** …and the retries ran out: `on_unmet.else`. */
  unmetExhausted: 'requirements_unmet_exhausted',
  /** A gate step could not finish (timeout, no verdict, a failed action): `on_unmet.else`. */
  stepFailed: 'step_failed',
  /** No route for what happened: the fallback human state. */
  fallback: 'fallback',
  /** A counted retry loop ran out: its `else`. */
  loopExhausted: 'retries_exhausted',
  budget: 'budget_exceeded',
  machineLost: 'machine_lost',
} as const;

const ENGINE_MOVE_TITLES: Record<string, string> = {
  [ENGINE_MOVE.unmet]: 'Requirements not met',
  [ENGINE_MOVE.unmetExhausted]: 'Requirements not met, retries ran out',
  [ENGINE_MOVE.stepFailed]: 'Step failed',
  [ENGINE_MOVE.fallback]: 'Sent to a human',
  [ENGINE_MOVE.loopExhausted]: 'Retries ran out',
  [ENGINE_MOVE.budget]: 'Budget ran out',
  [ENGINE_MOVE.machineLost]: 'Machine lost',
  timeout: 'Timed out',
  fail: 'Failed',
  error: 'Failed',
};

/** An engine move's words for the timeline, e.g. `requirements_unmet` → "Requirements not met". */
export function engineMoveTitle(transition: string): string {
  return ENGINE_MOVE_TITLES[transition] ?? transition.replace(/_/g, ' ');
}

/** A recorded move, as `isEngineMove` / `isNamedMove` read it (old rows have no `cause`). */
export interface MoveLike {
  transition: string | null;
  actor?: string | null | undefined;
  cause?: string | null | undefined;
}

/**
 * ADR-0037 P7: did conductor route the session on its own? With a `cause`, any cause in
 * `ENGINE_CAUSES`; without one (a row before P7), actor `engine`. Never `actor === 'system'`
 * alone: an event's or a `system` transition is a named move.
 */
export function isEngineMove(m: Pick<MoveLike, 'actor' | 'cause'>): boolean {
  const cause = m.cause ?? null;
  if (cause !== null) return (ENGINE_CAUSES as readonly string[]).includes(cause);
  return m.actor === 'engine';
}

/** Is `m` a named transition someone took (not an engine route, a start or an answer)? */
export function isNamedMove(m: MoveLike): boolean {
  return m.transition !== null && !isEngineMove(m);
}

const CAUSE_TITLES: Record<MoveCause, string> = {
  transition: 'Moved',
  start: 'Started',
  check_failed: 'Checks failed',
  review_unmet: 'Review not met',
  action_failed: 'Step failed',
  condition_unmet: 'Conditions not met',
  condition_timeout: 'Conditions timed out',
  watch_broken: 'Watch broke',
  concurrency_released: 'Released from the queue',
  timeout: 'Timed out',
  retry: 'Failed, retrying',
  retries_exhausted: 'Retries ran out',
  budget_exceeded: 'Budget ran out',
  machine_lost: 'Machine lost',
  answer_routed: 'Answered',
  fallback: 'Sent to a human',
  default_taken: 'Conductor answered for you',
};

/** A cause's words for the timeline, e.g. `check_failed` → "Checks failed". */
export function causeTitle(cause: MoveCause): string {
  return CAUSE_TITLES[cause];
}

/**
 * An engine move's words for the timeline: its cause's (a P7 row), else its ENGINE_MOVE
 * transition's (an older row).
 */
export function engineMoveLabel(m: {
  transition: string | null;
  cause?: MoveCause | null | undefined;
}): string {
  if (m.cause != null) return causeTitle(m.cause);
  return m.transition !== null ? engineMoveTitle(m.transition) : 'Moved';
}

/** ADR-0037 P4: how a hold ended (`hold_changed.cause`, the `concurrency.released` row). */
export const HoldEndCauseSchema = z.enum(['concurrency_released', 'timeout', 'left']);
export type HoldEndCause = z.infer<typeof HoldEndCauseSchema>;

/**
 * ADR-0043: what a triage verdict's `state_entered` records about the failure it judged: why the
 * gate failed (`failure_cause`) and which transition (`gate_transition`). Metrics break triage
 * verdicts down by it (FR-5).
 */
export const TriageMoveSchema = z.object({
  failure_cause: MoveCauseSchema,
  gate_transition: z.string(),
});
export type TriageMove = z.infer<typeof TriageMoveSchema>;

/**
 * Effects. The first six map 1:1 to an outbox kind (02) and, except connector_call, to the
 * same-named WS message (03). The rest are orchestrator-internal. Mapping: 10-contracts.
 * Ids (command_id, input_request_id) are assigned by the wrapper, never by apply.
 */
export const EffectSchema = z.discriminatedUnion('type', [
  /** outbox `start_session` → WS start_session to `machine:<snapshot.machine_id>`. */
  z.object({
    type: z.literal('start_session'),
    state: z.string(),
    prompt: z.string(),
    /** The state's workflow `tools` list; the daemon maps it to an ADR-0005 ToolPolicy. */
    tools: z.array(z.string()),
    /** ADR-0029: `resolveMcpPolicy(def, state)` for a worker; absent (reviewer, QA) = `none`. */
    mcp: McpPolicySchema.optional(),
    /** Set → `--resume`; null → the daemon pre-assigns a new Claude session id. */
    resume_claude_session_id: z.string().nullable(),
    model: z.string().optional(),
    max_turns: z.number().int().positive().optional(),
    /** Legacy `--max-budget-usd` cap; the engine no longer sets it (budgets are not enforced). */
    max_budget_usd: z.number().nonnegative().optional(),
    /**
     * ADR-0009: a requirements reviewer, not the worker. Always a fresh Claude session (or a
     * resume of the reviewer's own); the daemon keeps the worker's conversation as the session's
     * transcript.
     */
    review: z.literal(true).optional(),
    /**
     * ADR-0011: the agent transitions it may name (`agentTransitionOptions(def, state, kind)`),
     * the same list as the prompt's "How to finish". Absent or empty = any name (old versions,
     * reviewers).
     */
    transitions: z.array(AgentTransitionOptionSchema).optional(),
    /**
     * ADR-0020 §2: a `role: 'qa'` start runs in a fresh checkout of the PR head (WS
     * `start_session.checkout`). M2r-T03 sets it; `commandPayloadForEffect` copies it then.
     */
    checkout: z
      .object({ sha: GitShaSchema, pr_url: PrUrlSchema, setup: z.string().max(2_000).nullable() })
      .optional(),
  }),
  /** outbox `send_input` → WS send_input (live stdin). */
  z.object({
    type: z.literal('send_input'),
    input_request_id: UuidSchema,
    text: z.string(),
  }),
  /**
   * outbox `send_message` → WS send_message (ADR-0007): a human's message written to the live
   * process's stdin, folded into its current turn. Best effort: a refusal changes nothing.
   * ADR-0049: `interrupt` stops the agent's running tool first (only a human's message sets it).
   */
  z.object({
    type: z.literal('send_message'),
    text: z.string(),
    interrupt: z.literal(true).optional(),
  }),
  /** outbox `run_cmd` → WS run_cmd. */
  z.object({
    type: z.literal('run_cmd'),
    state: z.string(),
    cmd: z.string(),
    cwd: z.string().nullable(),
    timeout_ms: z.number().int().positive().nullable(),
    /**
     * ADR-0010 entry checks: run only on a clean worktree (only committed changes are checked
     * and pushed). A dirty tree is reported as `command.exited.dirty`, and the command doesn't run.
     */
    require_clean: z.literal(true).optional(),
    /**
     * ADR-0010 (Ben, 2026-10-26): run in a fresh, conductor-owned checkout of one commit, never
     * the agent's worktree. `sha` null = the worktree's clean HEAD (the first check); `setup` null
     * = auto-detect (`package-lock.json` → `npm ci`, `package.json` → `npm install`), '' = none;
     * runs once per checkout. `last`: the daemon deletes the checkout after this check (it also
     * does on any failure). R3 `paths`: the check's globs (skipped when no change matches).
     */
    checkout: z
      .object({
        sha: z.string().nullable(),
        setup: z.string().nullable(),
        last: z.boolean(),
        paths: z.array(z.string()).optional(),
      })
      .optional(),
  }),
  /**
   * outbox `kill` → WS kill with `target_command_id: null` (every process of the session at or
   * below the envelope fencing token, i.e. the row's token; 10-contracts §Effect → WS).
   */
  z.object({
    type: z.literal('kill'),
    reason: z.string(),
    /**
     * ADR-0010: kill only this start_session's process (the worker, when a gate step starts; the
     * outstanding agent process when the session enters a terminal state, BUG-1).
     */
    target_command_id: UuidSchema.optional(),
  }),
  /**
   * outbox `run_action` → WS run_action (ADR-0010): conductor performs an entry action on the
   * session's machine (open_pr: push the branch, open or reuse the PR). `idempotency_key` =
   * `<session_id>:<to>:<visit>` (05 §Idempotency); the daemon reuses the PR on a repeat.
   */
  z.object({
    type: z.literal('run_action'),
    /** The entry step's label (the session's `workflow_state`). */
    state: z.string(),
    /** The state being entered. */
    target_state: z.string(),
    action: z.string(),
    idempotency_key: z.string(),
    /** Action arguments, e.g. open_pr `{title, body}`. */
    args: JsonObjectSchema,
    /**
     * The commit the checks ran on (`step.head_sha`): open_pr pushes exactly it and refuses when
     * the branch tip differs. null only for an entry without checks.
     */
    expected_sha: z.string().nullable(),
  }),
  /** outbox `connector_call` (target `connector:<name>`). No WS message; not in M1. */
  z.object({
    type: z.literal('connector_call'),
    state: z.string(),
    actions: z.array(z.string()).min(1),
    args: JsonObjectSchema,
    idempotency_key: z.string(),
  }),
  /** Internal: INSERT input_request; SSE `input.requested`. */
  z.object({
    type: z.literal('create_input_request'),
    kind: InputRequestKindSchema,
    question: z.string(),
    return_to: z.string().nullable(),
    /** Questions UX: an agent question's clickable options (absent: none). */
    options: QuestionOptionsSchema.optional(),
    /**
     * ADR-0037 P6: the notify decision of the move that opened it (stored as
     * `input_request.notify`). Absent = legacy mode: the request always pushes.
     */
    notify_decision: NotifyDecisionSchema.optional(),
    /**
     * ADR-0041: the answer conductor delivers at `at` if no human answers first (stored as
     * `input_request.default_answer` / `default_at`, the sweep's timer). Absent: none.
     */
    default: z.object({ answer: z.string().min(1), at: IsoDateTimeSchema }).optional(),
  }),
  /** Internal: (re)arm or clear the timeout sweep for the current state. */
  z.object({
    type: z.literal('set_deadline'),
    state: z.string(),
    deadline: IsoDateTimeSchema.nullable(),
  }),
  /**
   * Internal: event row `state.entered` (audit; the detail panel's `moves`). Payload:
   * StateEnteredPayloadSchema.
   */
  z.object({
    type: z.literal('state_entered'),
    from: z.string().nullable(),
    to: z.string(),
    visit: z.number().int().positive(),
    /** ADR-0011: the transition taken (its name), null for a start / requeue / legacy route. */
    transition: z.string().nullable().optional(),
    /** ADR-0011: the agent's or human's reason, or the system's (e.g. "timed out"). */
    reason: z.string().nullable().optional(),
    /** `system` for a route conductor took on its own (`cause` in ENGINE_CAUSES). */
    actor: MoveActorSchema.nullable().optional(),
    /** ADR-0037 P7: why the session entered `to`. Always set. */
    cause: MoveCauseSchema,
    /** ADR-0043: a triage verdict's move: the failure it judged (its cause and transition). */
    triage: TriageMoveSchema.optional(),
    /**
     * The transition that led here has `notify: true` (its name): the wrapper writes a
     * `transition.notified` board event and `push_transition` rows. Absent = no notification.
     * Legacy mode only (no workflow `notify` policy).
     */
    notify: z.string().optional(),
    /**
     * ADR-0037 P6: under a workflow `notify` policy, what it decided for this move (always set
     * then; recorded as the payload's `notify`). Absent = legacy mode.
     */
    notify_decision: NotifyDecisionSchema.optional(),
  }),
  /**
   * Internal: event row `conversation.reset` (audit). The Claude conversation `claude_session_id`
   * was forgotten and the next start is a fresh conversation: `not_on_machine`, a start_session
   * was refused `no_conversation` (it is not on the claiming machine); `user_requested`, a human
   * chose "Start fresh conversation…" (`human.fresh_conversation`). Payload:
   * ConversationResetPayloadSchema.
   */
  z.object({
    type: z.literal('conversation_reset'),
    claude_session_id: z.string(),
    reason: ConversationResetReasonSchema,
  }),
  /** Internal: event row `session.status`; SSE `session.status` (+ `card.moved` if the column changes). */
  z.object({
    type: z.literal('session_status'),
    from: SessionStatusSchema,
    to: SessionStatusSchema,
  }),
  /** Internal: UPDATE ticket.status (e.g. done/failed on terminal, ready on a refused start_session). */
  z.object({ type: z.literal('ticket_status'), to: TicketStatusSchema }),
  /**
   * Internal (ADR-0037 P1, T6): a watch with `on_broken: {notify: 'escalate'}` broke. Event row
   * `watch.escalated` and a push (always: the user asked for it), at most one per stay (`visit`).
   */
  z.object({
    type: z.literal('watch_escalated'),
    state: z.string(),
    visit: z.number().int().positive(),
    reason: z.string(),
    notify_decision: NotifyDecisionSchema,
  }),
  /**
   * Internal (ADR-0041): conductor answered a question on a human's behalf. Event row
   * `question.default_taken` and a push (always: an answer nobody gave must be visible).
   */
  z.object({
    type: z.literal('default_taken'),
    /** The human state the question waited in. */
    state: z.string(),
    /** Where the answer went (`return_to`). */
    to: z.string(),
    input_request_id: UuidSchema,
    answer: z.string(),
    after: z.string(),
  }),
  /**
   * Internal (ADR-0037 P4, T7): a move step started or stopped being held by `requires.concurrency`.
   * Audit only, never a push: event row `concurrency.held` (held) or `concurrency.released`
   * (`held: false`, with how it ended and `held_ms`), read by Insights' `queued` bucket.
   */
  z.object({
    type: z.literal('hold_changed'),
    /** The move step's label (the session's `workflow_state`). */
    state: z.string(),
    held: z.boolean(),
    behind: z.array(z.string()),
    since: IsoDateTimeSchema,
    /** `held: false` only: released, timed out, or the step ended otherwise (`left`). */
    cause: HoldEndCauseSchema.optional(),
    /** `held: false` only: how long it was held. */
    held_ms: z.number().int().nonnegative().optional(),
  }),
]);
export type Effect = z.infer<typeof EffectSchema>;

/** The `conversation.reset` event row's payload (the `conversation_reset` effect). */
export const ConversationResetPayloadSchema = z.object({
  claude_session_id: z.string(),
  reason: ConversationResetReasonSchema,
});
export type ConversationResetPayload = z.infer<typeof ConversationResetPayloadSchema>;
export type EffectType = Effect['type'];
export type OutboxEffect = Extract<
  Effect,
  {
    type:
      | 'start_session'
      | 'send_input'
      | 'send_message'
      | 'run_cmd'
      | 'run_action'
      | 'kill'
      | 'connector_call';
  }
>;

export const OUTBOX_EFFECT_TYPES = [
  'start_session',
  'send_input',
  'send_message',
  'run_cmd',
  'run_action',
  'kill',
  'connector_call',
] as const satisfies readonly OutboxEffect['type'][];

export function isOutboxEffect(e: Effect): e is OutboxEffect {
  return (OUTBOX_EFFECT_TYPES as readonly string[]).includes(e.type);
}

// ---------------------------------------------------------------- moves (ADR-0011)

/** Prefix of every `moveCounterKey`. */
export const MOVE_COUNTER_PREFIX = 'move:';

/** `retry_counters` key of a move step's `on_unmet` loop: `"move:<from>:<name>"`. */
export function moveCounterKey(from: string, name: string): string {
  return `${MOVE_COUNTER_PREFIX}${from}:${name}`;
}

/** The synthetic `workflow_state` of a move step, e.g. `implementing → waiting_external (move: ready_for_testing)`. */
export function moveStateLabel(from: string, to: string, name: string): string {
  return `${from} → ${to} (move: ${name})`;
}

/**
 * `run_action evaluate_conditions`'s `idempotency_key` (informational: the action is read-only
 * and the daemon does not dedupe on it): `<session>:<step label>:<now ISO>` of the apply that
 * emitted it.
 */
export function conditionsIdempotencyKey(sessionId: string, label: string, now: Date): string {
  return `${sessionId}:${label}:${now.toISOString()}`;
}

/** The needs_input question when an agent names a transition it may not take (ADR-0011). */
export function unknownTransitionQuestion(name: string): string {
  return `The agent named an unknown transition '${name}'.`;
}

// ---------------------------------------------------------------- lost machines (U-068, M2-T02)

/**
 * The `input_request.kind` of a lost-machine question. In InputRequestKindSchema, the DB enum and
 * the web label since M2-T03; T06 emits it.
 */
export const MACHINE_LOST_KIND = 'machine_lost' as const;

/** The `kill.reason` of the fenced kill sent to a lost machine's old worker. */
export const MACHINE_LOST_KILL_REASON = 'machine_lost';

/**
 * How long a pinned queued session waits for its offline machine before a human is asked
 * (TD-088, M2-T20): 15 minutes. T20 reads the override from PIN_OFFLINE_ENV.
 */
export const PINNED_MACHINE_OFFLINE_AFTER_MS = 900_000;

/**
 * How many times a gate step's checks are re-run after the machine's daemon restarted under them
 * (`daemon_restarted`); one more restart parks the session for a human.
 */
export const GATE_RESTART_RETRIES_MAX = 2;
export const PIN_OFFLINE_ENV = 'CONDUCTOR_PIN_OFFLINE_MS';

/** `900000` → `15 minutes`, `3600000` → `1 hour`, `90000` → `2 minutes` (rounded, at least 1). */
export function formatOfflineDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/**
 * The needs_input question for a lost machine. `name` is the display name (or the id);
 * `offlineMs` is the event's `offline_ms` (pinned_machine_offline only).
 */
export function machineLostQuestion(
  name: string,
  reason: MachineLostReason,
  offlineMs: number = PINNED_MACHINE_OFFLINE_AFTER_MS,
): string {
  switch (reason) {
    case 'lease_expired':
      return `${name} stopped responding`;
    case 'revoked':
      return `${name} was revoked`;
    case 'pinned_machine_offline':
      return `${name} has been offline for ${formatOfflineDuration(offlineMs)}`;
    case 'daemon_restarted':
      return `${name} restarted, and this session's work stopped with it`;
  }
}

/**
 * Whether the human may continue on the lost machine: not for `revoked` (Cancel only, R4: the
 * machine can never come back).
 */
export function machineLostCanContinue(reason: MachineLostReason): boolean {
  return reason !== 'revoked';
}

/**
 * The card title of the `$return_to` transition while a MACHINE_LOST_KIND request is open and
 * `machineLostCanContinue(mark.reason)`.
 */
export function machineLostContinueTitle(name: string): string {
  return `Continue on ${name}`;
}

/**
 * `session.context` key of the lost-machine mark (like STEP_CONTEXT_KEY: no migration). Set by
 * apply on `machine.lost`, kept through the requeue that "Continue" causes, cleared on the next
 * matching `session.started`. The claim (M2-T16) offers a queued session carrying it only to
 * `machine_id` (a hard filter, like the ADR-0008 reopen pin). apply reads only `reason` (to refuse
 * transitions after a revoke); it never checks a pin.
 */
export const MACHINE_LOST_CONTEXT_KEY = '__machine_lost';

export const MachineLostMarkSchema = z.object({
  machine_id: z.string().min(1),
  machine_name: z.string().min(1),
  reason: MachineLostReasonSchema,
  /** The workflow state the session was in (the step's `from`); null for a never-started one. */
  state: z.string().nullable(),
  at: IsoDateTimeSchema,
});
export type MachineLostMark = z.infer<typeof MachineLostMarkSchema>;

/**
 * ADR-0048: `session.context` key of the pause mark (no migration). Set by `operator.pause`, read
 * by `operator.resume`. After a resume into the queue it stays with `resumed: true` and the claim
 * offers the session only to `machine_id` (its worktree and Claude transcript are there), like the
 * lost-machine pin; cleared on the next `session.started` (or a claim with no start).
 */
export const PAUSED_CONTEXT_KEY = '__paused';

export const PausedMarkSchema = z.object({
  /** The workflow state the session was paused in (a gate step's `from`); null before the first. */
  state: z.string().nullable(),
  /** The status it was paused from. */
  status: z.enum(['queued', 'assigned', 'running', 'needs_input', 'waiting_external']),
  /** The machine it ran on (the resume pin); null when it had none. */
  machine_id: z.string().min(1).nullable(),
  at: IsoDateTimeSchema,
  reason: z.string().nullable(),
  /** True while the resumed session waits in the queue for `machine_id`. */
  resumed: z.boolean(),
  /** A gate step the pause ended (its kind), so the resume prompt can say so. */
  step: z.enum(['entry', 'transition', 'move']).nullable(),
  /** ADR-0050: why it was paused; absent (an operator's pause) for marks written before it. */
  cause: z.enum(['operator', 'usage_limit']).optional(),
  /** ADR-0050: when the sweep resumes it (a usage-limit pause); null or absent: only a human. */
  resume_at: IsoDateTimeSchema.nullable().optional(),
});
export type PausedMark = z.infer<typeof PausedMarkSchema>;

/** `GateStep.conditions_note` while no machine could evaluate the conditions (U-058). */
export const CONDITIONS_NO_MACHINE_NOTE = 'waiting for a machine to check conditions';

/**
 * ADR-0037 P1 (T6): `session.context` key of a watch's live state (like STEP_CONTEXT_KEY: no
 * migration). Set when a watched human / event state is entered, cleared when it is left.
 */
export const WATCH_CONTEXT_KEY = '__watch';

export const WatchRuntimeSchema = z.object({
  /** The watched state. */
  state: z.string(),
  /** Its `state_visits` count when armed: the escalation is once per visit (stay). */
  visit: z.number().int().positive(),
  /** One status per declared condition (declaration order), as a gate step's checklist. */
  conditions: z.array(ConditionStatusSchema),
  /** The current poll interval (ms): `watch.poll`, doubled after an unchanged answer, capped. */
  poll_ms: z.number().int().positive(),
  /** A note for the card (no machine, the last check failed); null when there is nothing to say. */
  note: z.string().nullable(),
  last_checked_at: IsoDateTimeSchema.nullable(),
  /** The escalate form already notified during this stay. */
  escalated: z.boolean(),
  /**
   * A check came due (the poll, or a merge's nudge) while an evaluation was still out: the answer
   * re-arms at once instead of a full poll, so the nudge isn't lost. Absent ≡ false.
   */
  recheck: z.boolean().default(false),
});
export type WatchRuntime = z.infer<typeof WatchRuntimeSchema>;

/**
 * ADR-0037 P1 (T6): `session.context` key of a watch's `return_to`: the state the agent's next
 * hand-off comes back to after a `watch_broken` move. Cleared on any landing in a human or
 * terminal state, and by a human's move.
 */
export const WATCH_RETURN_CONTEXT_KEY = '__watch_return';

export const WatchReturnSchema = z.object({
  /** Where the next hand-off lands. */
  state: z.string(),
  /** The watched state that broke. */
  from_watch: z.string(),
});
export type WatchReturn = z.infer<typeof WatchReturnSchema>;

/**
 * The `event` row payload of a `state.entered` row (written by the wrapper from the
 * `state_entered` effect). Rows written before M1b have only `from`, `to`, `visit`.
 */
export const StateEnteredPayloadSchema = z.object({
  from: z.string().nullable(),
  to: z.string(),
  visit: z.number().int().positive(),
  transition: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  actor: MoveActorSchema.nullable().optional(),
  /** ADR-0037 P7; absent (null) on rows written before it. */
  cause: MoveCauseSchema.nullable().optional(),
  /** ADR-0037 P6: the notify decision (`notify_decision`); absent in legacy mode. */
  notify: NotifyDecisionSchema.nullable().optional(),
  /** ADR-0043: on a triage verdict's move, the failure it judged; absent elsewhere. */
  triage: TriageMoveSchema.nullable().optional(),
});
export type StateEnteredPayload = z.infer<typeof StateEnteredPayloadSchema>;

// ---------------------------------------------------------------- apply

/**
 * Why apply() ignored an event (TD-016: one exported list, so T04 (producer) and T11 / T08
 * (consumers) can't drift). Adding a reason is a contract change (10-contracts).
 */
export const APPLY_IGNORE_REASONS = [
  /**
   * `session.started` / `agent.exited` / start_session `command.refused` whose command_id is not
   * `agent_command_id` (or a refusal after its `started`, U-025). T11 keys the `superseded_start`
   * orphan kill on this reason for `session.started`.
   */
  'command_id_mismatch',
  /** `timer.fired` whose state/deadline no longer match the snapshot. */
  'stale_timer',
  /** The event is not valid in the session's current status (e.g. `session.assigned` unless queued). */
  'wrong_status',
  /** The event doesn't fit the current state's type (e.g. `command.exited` in an agent state). */
  'unexpected_event',
  /** `external.event` whose name is not in the current event state's `wait_for`. */
  'not_awaited',
  /** Any event for a `done` / `failed` session. */
  'session_terminal',
  /** `command.refused` for a `kill` (logged only). */
  'kill_refused',
  /**
   * `command.refused` for a `send_message` (ADR-0007): a live message is best effort and never
   * re-routes the workflow, so the refusal is logged only.
   */
  'message_refused',
  /**
   * ADR-0011: `human.transition` names no transition of the current state (→ 409). An agent's
   * unknown name is NOT ignored: apply routes it to needs_input (`agent_question`, the U-028
   * path, question `unknownTransitionQuestion(name)`), because ignoring would change nothing.
   */
  'unknown_transition',
  /**
   * ADR-0011: `human.transition` names a transition that isn't human-actor, or doesn't match the
   * ticket's kind (→ 409). An agent's disallowed name is routed like an unknown one.
   */
  'transition_not_allowed',
  /**
   * M2: `machine.lost` `lease_expired` / `revoked` for a machine that is not `snapshot.machine_id`
   * (a `pinned_machine_offline` is trusted: the pin check is the reaper's SQL).
   */
  'machine_mismatch',
  /**
   * ADR-0020 §5: `human.transition` for a move with an active approval (its globs match a file
   * of `context.__pr.inspect`, or the file list was truncated) that isn't in `approvals` (→ 409
   * `approval_required` with the approvals and their files; nothing changes).
   */
  'approval_required',
  /**
   * ADR-0020 §6: `human.transition` into a terminal state of a merge-aware definition while the
   * PR is open, other than through `merge_pr` / `close_pr` (→ 409 `pr_open`). An agent's is
   * routed to needs_input instead (M2r-T04).
   */
  'pr_open',
  /**
   * 09 §Budgets: `budget.exceeded` for a session that is not over its (possibly raised) budget on
   * apply's own snapshot: a stale trip (the budget was raised, or the session parked meanwhile).
   */
  'within_budget',
  /**
   * ADR-0045: `human.requirements` with a list that doesn't parse (empty, too long, an item over
   * the limit) or `apply_proposal` with no proposal open (→ 400).
   */
  'invalid_requirements',
] as const;
export const ApplyIgnoreReasonSchema = z.enum(APPLY_IGNORE_REASONS);
export type ApplyIgnoreReason = z.infer<typeof ApplyIgnoreReasonSchema>;

/**
 * Why the EngineService rejected an event before apply (nothing written). Lives here (not in
 * the orchestrator) so the REST error map in api/rest.ts can key on it.
 */
export const APPLY_REJECT_REASONS = [
  'unknown_session',
  'stale_fencing_token',
  'input_request_not_found',
  'input_already_answered',
  'invalid_goto',
] as const;
export const ApplyRejectReasonSchema = z.enum(APPLY_REJECT_REASONS);
export type ApplyRejectReason = z.infer<typeof ApplyRejectReasonSchema>;

export const ApplyResultSchema = z.object({
  snapshot: SessionSnapshotSchema,
  effects: z.array(EffectSchema),
  /** Non-null when the event was a no-op (stale timer, wrong status…); snapshot unchanged. */
  ignored: ApplyIgnoreReasonSchema.nullable(),
});
export type ApplyResult = z.infer<typeof ApplyResultSchema>;

export type ApplyFn = (
  def: WorkflowDefinition,
  snapshot: SessionSnapshot,
  event: EngineEvent,
  now: Date,
) => ApplyResult;

/** The pure FSM step. Stub until M1-T04 (engine/apply*.ts) replaces it. */
export const apply: ApplyFn = () => {
  throw new Error('not implemented (M1-T04)');
};
