import {
  isAgentRequest,
  isGithubPrUrl,
  type InputRequestKind,
  type JsonObject,
  type SessionStatus,
  type TicketStatus,
} from '../domain.js';
import {
  AGENT_CONVERSATIONS_KEY,
  AGENT_CONVERSATIONS_MAX,
  AGENT_RUNTIME_AVOID_KEY,
  AGENT_RUNTIME_LABELS,
  RATE_LIMIT_AVOID_DEFAULT_MS,
  RATE_LIMIT_SWITCHES_MAX,
  type AgentRuntime,
  type AgentRuntimeAvoid,
} from '../agents/runtime.js';
import { evaluateGuard } from '../workflow/guards.js';
import { resolveMcpPolicy } from '../workflow/mcp.js';
import { stateTitle } from '../workflow/conductor.js';
import { resolveInstruction } from '../workflow/instructions.js';
import {
  AVAILABLE_TRANSITION_ACTIONS,
  ENGINE_CAUSES,
  GATE,
  isTriageState,
  NOTIFY_VIA_WATCH_ESCALATE,
  parseDuration,
  RETURN_TO,
  resultKeys,
  type AgentState,
  type EntryCheck,
  type MoveActor,
  type MoveCause,
  type NotifyDecision,
  type RequirementsGate,
  type Transition,
  type TransitionAction,
  type TransitionObject,
  type Watch,
  type WorkflowDefinition,
  type WorkflowState,
} from '../workflow/schema.js';
import {
  isCountedTransition,
  transitionActor,
  transitionGoto,
  transitionObject,
} from '../workflow/transition-rules.js';
import { isTriageTarget } from '../workflow/validate-triage.js';
import {
  keepsTriage,
  patchTriage,
  planTriageEntry,
  triageInstruction,
  triageOf,
  triageStartSession,
  withTriage,
  type TriageGate,
} from './triage.js';
import {
  checklistLines,
  enabledIndexes,
  evaluateConditionsArgs,
  daemonIndexes,
  type ConditionsVerdict,
  evaluationInFlight,
  failedEvidence,
  failWithoutPr,
  FALLBACK_CONDITION_TIMEOUT,
  basePollMs,
  initialStatuses,
  markRunning,
  mergeResults,
  nextPollMs,
  pollDeadline,
  unmarkRunning,
} from './conditions.js';
import {
  combineLostAnswer,
  isRevokedPark,
  lostAnswerOf,
  machineLostMarkOf,
  MACHINE_LOST_ANSWER_KEY,
  planMachineLost,
  withLostAnswer,
  withMachineLostMark,
  withoutMachineLost,
  type MachineLostEvent,
} from './machine-lost.js';
import {
  PAUSE_KILL_REASON,
  pausedMarkOf,
  RESUMED_HUMAN_QUESTION,
  resumeAnswer,
  USAGE_LIMIT_COUNTER,
  USAGE_LIMIT_MAX_AUTO_RESUMES,
  USAGE_LIMIT_RESUME_TEXT,
  usageLimitReason,
  usageLimitResumeAt,
  withoutPausedMark,
  withPausedMark,
} from './pause.js';
import {
  applyRepoChecks,
  moveCounter,
  moveName,
  moveSpecOf,
  PIN_CHECK,
  type GateSpec,
} from './move-step.js';
import { PLAN_TEMPLATE, renderPrompt, type PromptAttachment } from './render.js';
import {
  normRequirement,
  parseRequirementList,
  proposedOfResult,
  recordVerdict,
  renderRequirementsSection,
  requirementTexts,
  requirementsOfContext,
  sameList,
  setRequirements,
  withRequirements,
  REQUIREMENTS_RESULT_KEY,
} from './requirements.js';
import { heldVerdict, shortTicketId } from './concurrency.js';
import { notifyDecision } from './notify.js';
import { CHECK_CONFIG_KEY, setupFailureMessage, setupSource } from './setup-failure.js';
import {
  DEFAULT_CHECK_TIMEOUT,
  ENTRY_ACTION_TIMEOUT,
  PR_CONTEXT_KEY,
  entryCounterKey,
  entryStateLabel,
  feedbackHeading,
  parseVerdict,
  renderReviewFeedback,
  renderReviewPrompt,
  REVIEW_TIMEOUT,
  REVIEW_TOOLS,
  reviewCounterKey,
  reviewNudge,
  reviewStateLabel,
  reviewSubject,
  type ReviewFeedback,
} from './review.js';
import { GitShaSchema } from '../protocol/actions.js';
import {
  checkQaResult,
  fixesLines,
  isQaState,
  patchQa,
  planQaEntry,
  qaNoVerdictQuestion,
  qaNudge,
  qaNudgeKey,
  qaRoundResets,
  qaStartSession,
  sentBackFor,
  withQa,
  type QaState,
} from './qa.js';
import { applySpend } from './spend.js';
import { withoutHumanRoundCounters } from './counters.js';
import {
  canOverrule,
  defaultAnswerText,
  defaultCounterKey,
  defaultRuntime,
  defaultTakenOf,
  overruleText,
  recommendedFromOptions,
  recommendedFromResult,
  withDefault,
  withDefaultTaken,
  type DefaultRuntime,
} from './default-answer.js';
import {
  BUDGET_EXCEEDED_KEY,
  budgetDecision,
  budgetExceededMarkOf,
  budgetOptions,
  budgetQuestion,
  budgetVerdict,
  effectiveBudget,
  formatUsd,
  raiseLabel,
  raiseStep,
  withBudgetRaise,
} from './budget.js';
import {
  freshWatch,
  inOrderOutcome,
  prefixVerdict,
  watchCounterKey,
  watchFeedbackHeading,
  watchMatches,
  watchOf,
  watchReturnOf,
  watchRuntime,
  withWatch,
  withWatchReturn,
} from './watch.js';
import { NO_CONVERSATION_REASON } from '../protocol/ws.js';
import type { QuestionOptions } from '../protocol/question-options.js';
import {
  ASK_USER,
  fallbackHumanState,
  planAgentTransition,
  planHumanTransition,
  promptTransitions,
  runsRequirements,
  ticketKind,
  transitionQuestion,
  type MoveRecord,
} from './transitions.js';
import {
  CONDITIONS_NO_MACHINE_NOTE,
  conditionsIdempotencyKey,
  FRESH_CONVERSATION_MOVE,
  MACHINE_LOST_KILL_REASON,
  MESSAGE_MOVE,
  MACHINE_LOST_KIND,
  machineLostQuestion,
  moveStateLabel,
  type ApplyFn,
  type ApplyIgnoreReason,
  type ApplyResult,
  type ConversationResetReason,
  type Effect,
  type EngineEvent,
  type GateStep,
  type HoldEndCause,
  type PausedMark,
  type PendingAnswer,
  type SessionSnapshot,
  type WatchRuntime,
} from './types.js';

export {
  IMPLEMENT_TEMPLATE,
  PLAN_TEMPLATE,
  PROMPT_TEMPLATES,
  renderPrompt,
  RUN_GATE_INSTRUCTION,
  TICKET_TEMPLATE,
} from './render.js';
export type { PromptAttachment, RenderPromptInput } from './render.js';
export { fallbackHumanState } from './transitions.js';
export { PIN_CHECK } from './move-step.js';

// The pure FSM step (05 §Execution, 10-contracts §Engine). Every rule below cites the contract
// it implements; the doc comments on EngineEvent / SessionSnapshot in types.ts are the spec.
//
// Shape: `apply` copies the snapshot into a Step, runs the event's handler, and either returns
// the Step's snapshot + effects or (handler returned an ignore reason) the input snapshot
// unchanged with no effects. apply never assigns ids and never reads a clock.

/** Statuses after which every event is ignored (`session_terminal`). */
const TERMINAL_STATUSES: ReadonlySet<SessionStatus> = new Set(['done', 'failed', 'lost']);
/** Statuses in which the agent of the current agent state may report. */
const AGENT_ACTIVE: ReadonlySet<SessionStatus> = new Set(['assigned', 'running']);
/** ADR-0044: a checks or review phase a human's message may stop (a requeued one included). */
const STEP_INTERRUPTIBLE: ReadonlySet<SessionStatus> = new Set(['queued', 'assigned', 'running']);

class Step {
  readonly s: SessionSnapshot;
  readonly effects: Effect[] = [];
  /** ADR-0043: the gate step `leaveStep` just ended (a triage state's evidence of what failed). */
  lastStep: GateStep | null = null;

  constructor(
    readonly def: WorkflowDefinition,
    base: SessionSnapshot,
    readonly now: Date,
  ) {
    this.s = structuredClone(base);
  }

  get stateName(): string | null {
    return this.s.workflow_state;
  }

  get state(): WorkflowState | undefined {
    const name = this.s.workflow_state;
    return name === null ? undefined : this.def.states[name];
  }

  emit(e: Effect): void {
    this.effects.push(e);
  }

  /** Status change + `session_status`; a move to `running` from the queue marks the ticket in progress. */
  setStatus(to: SessionStatus): void {
    const from = this.s.status;
    if (from === to) return;
    this.s.status = to;
    this.emit({ type: 'session_status', from, to });
    if (to === 'running' && (from === 'queued' || from === 'assigned')) this.ticket('in_progress');
  }

  ticket(to: TicketStatus): void {
    this.emit({ type: 'ticket_status', to });
  }

  setDeadline(state: string, deadline: string | null): void {
    this.s.state_deadline = deadline;
    this.emit({ type: 'set_deadline', state, deadline });
  }

  /** ADR-0037 P1: the watch timer (`session.watch_deadline`; the wrapper persists the snapshot). */
  setWatchDeadline(deadline: string | null): void {
    this.s.watch_deadline = deadline;
  }
}

export const apply: ApplyFn = (def, snapshot, event, now) => {
  if (TERMINAL_STATUSES.has(snapshot.status)) return ignore(snapshot, 'session_terminal');
  const step = new Step(def, snapshot, now);
  const reason = handle(step, event);
  if (reason !== null) return ignore(snapshot, reason);
  // ADR-0050: an outcome is progress, so the usage-limit pauses in a row start again from zero.
  if (event.type === 'agent.complete_state' || event.type === 'agent.ask_user') {
    clearUsageLimitCounter(step);
  }
  // A finished session keeps no lost-machine or pause pin: a reopen copies the context (ADR-0008).
  if (TERMINAL_STATUSES.has(step.s.status)) {
    step.s.context = withoutPausedMark(withoutMachineLost(step.s.context));
  }
  return { snapshot: step.s, effects: step.effects, ignored: null };
};

function ignore(snapshot: SessionSnapshot, reason: ApplyIgnoreReason): ApplyResult {
  return { snapshot, effects: [], ignored: reason };
}

// ---------------------------------------------------------------- event handlers

function handle(st: Step, e: EngineEvent): ApplyIgnoreReason | null {
  if (e.type === 'machine.lost') return onMachineLost(st, e);
  // ADR-0048: a paused session takes only a resume, a cancel and the bookkeeping of what it ran.
  if (st.s.status === 'paused') {
    const refused = pausedRefusal(e);
    if (refused !== null) return refused;
  }
  // ADR-0048: in any status (a gate step included); onPause ends the step itself.
  if (e.type === 'operator.pause') return onPause(st, e.reason ?? null);
  if (e.type === 'operator.resume') return onResume(st, true);
  // ADR-0050: a usage limit pauses like an operator would (a gate step included), and the sweep's
  // `pause.elapsed` resumes it once the limit window has reset.
  if (e.type === 'agent.usage_limited') return onUsageLimited(st, e);
  if (e.type === 'pause.elapsed') return onPauseElapsed(st, e.resume_at);
  // 10-contracts §Lost machines: a revoked machine can never come back, so Cancel only.
  if (isRevokedPark(st.s)) {
    if (e.type === 'human.transition') return 'transition_not_allowed';
    if (e.type === 'input.provided' || e.type === 'human.fresh_conversation') {
      return 'wrong_status';
    }
    if (e.type === 'default.fired') return 'stale_timer';
  }
  // 09 §Budgets: only a session that is over its budget on this very snapshot is routed.
  if (e.type === 'budget.exceeded' && budgetVerdict(st.def, st.s, st.now) === null) {
    return 'within_budget';
  }
  if (e.type === 'session.assigned') {
    // A re-claim after a requeue restarts the wall clock: the queued time never counts (the
    // requeue banked the time before it; 10-contracts §Wall time).
    if (st.s.status === 'queued' && st.s.workflow_state !== null) {
      st.s.state_entered_at = st.now.toISOString();
    }
    const reason = st.s.step !== null ? handleStep(st, e) : onAssigned(st, e.machine_id);
    // The lost-machine mark pins the claim until the agent runs again (`session.started`). A
    // re-emit with no start_session (a command, check, event or human state) never gets one.
    if (reason === null && !st.effects.some((x) => x.type === 'start_session')) {
      st.s.context = withoutPausedMark(withoutMachineLost(st.s.context));
    }
    return reason;
  }
  if (st.s.step !== null) return handleStep(st, e);
  switch (e.type) {
    case 'command.refused':
      return onRefused(st, e);
    case 'session.started':
      return onStarted(st, e.command_id);
    case 'agent.claude_session_id':
      rememberConversation(st, e.claude_session_id, e.runtime);
      // ADR-0020 §2: the QA's conversation is its own, never the worker's.
      if (isQaState(st.state)) {
        st.s.context = patchQa(st.s.context, { claude_session_id: e.claude_session_id });
        return null;
      }
      // ADR-0043: so is the triage's, so `$return_to` resumes the worker's own conversation.
      if (isTriageState(st.state)) {
        st.s.context = patchTriage(st.s.context, { claude_session_id: e.claude_session_id });
        return null;
      }
      st.s.claude_session_id = e.claude_session_id;
      return null;
    case 'agent.complete_state':
      return onComplete(st, e);
    case 'agent.ask_user':
      return onAskUser(st, e.question, e.options);
    case 'agent.no_outcome':
      return onAskUser(st, withOutput(NO_OUTCOME_QUESTION, e.last_output));
    case 'agent.exited':
      return onAgentExited(st, e);
    case 'command.exited':
      return onCommandExited(st, e);
    case 'spend.reported':
      onSpend(st, e.claude_session_id, e.total_usd);
      return null;
    case 'input.provided':
      return onInput(st, e);
    case 'external.event':
      return onExternal(st, e.name, e.data);
    case 'timer.fired':
      return onTimer(st, e.state, e.deadline);
    case 'watch.fired':
      return onWatchTimer(st, e.state, e.deadline);
    case 'concurrency.checked':
      // ADR-0037 P4: only a held move step waits for one.
      return 'stale_timer';
    case 'budget.exceeded':
      return onBudget(st);
    case 'operator.cancel':
      failSession(st, 'cancelled', e.reason ?? 'operator_cancel');
      return null;
    case 'operator.message':
      return onMessage(st, e.text, e.interrupt === true);
    case 'action.completed':
      // A gate step's actions / conditions phase waits for one (handleStep); outside one, only a
      // watch's evaluation (ADR-0037 P1).
      return onWatchResult(st, e);
    case 'human.transition':
      return onHumanTransition(st, e);
    case 'human.fresh_conversation':
      return onFreshConversation(st, e);
    case 'gate.retry':
      return onGateRetry(st);
    case 'default.fired':
      return onDefaultFired(st, e);
    case 'human.overrule':
      return onOverrule(st, e);
    case 'human.requirements':
      return onRequirements(st, e);
  }
}

/** ADR-0005: cumulative per Claude session; a reviewer's own id counts the same way (ADR-0009). */
function onSpend(st: Step, claudeSessionId: string, totalUsd: number): void {
  const next = applySpend(st.s, claudeSessionId, totalUsd);
  st.s.spend_usd = next.spend_usd;
  st.s.claude_spend_totals = next.claude_spend_totals;
}

/**
 * ADR-0007: a human's message to the running agent. Only while `running` an agent state whose
 * process is live (a parked `needs_input` session is answered through input.provided instead).
 * One `send_message` effect; nothing else changes: no transition, no status, no deadline.
 * ADR-0049: `interrupt` rides on the effect (the daemon stops the running tool first).
 */
function onMessage(st: Step, text: string, interrupt: boolean): ApplyIgnoreReason | null {
  if (st.s.status !== 'running' || st.state?.type !== 'agent' || !st.s.agent_process_live) {
    return 'wrong_status';
  }
  // ADR-0020 §2: QA judges independently, like a reviewer.
  if (isQaState(st.state)) return 'wrong_status';
  st.emit(
    interrupt ? { type: 'send_message', text, interrupt: true } : { type: 'send_message', text },
  );
  return null;
}

/**
 * Claim (T11). Only from `queued`. First claim enters `def.start`; a re-claim (after a refused or
 * timed-out start_session) re-emits the current state's command. U-024: a command state goes
 * straight to `running` (run_cmd has no `started`).
 */
function onAssigned(st: Step, machineId: string): ApplyIgnoreReason | null {
  if (st.s.status !== 'queued') return 'wrong_status';
  st.s.machine_id = machineId;
  const name = st.stateName;
  const state = st.state;
  if (name === null || state === undefined) {
    // ADR-0008: a reopened session is created with the human's message as its pending answer;
    // its first start delivers it (resuming the old Claude conversation when there is one).
    enter(st, st.def.start, {
      ...NO_ROUTE,
      assigning: true,
      answer: st.s.pending_answer,
      record: { cause: 'start', transition: null, reason: null, actor: 'system' },
    });
    return null;
  }
  switch (state.type) {
    case 'agent': {
      // 10-contracts §Pending answer: a requeued resume re-answers with the pending answer.
      // TD: a requeued retry visit re-renders its prompt without the `attach: output` text
      // (the snapshot doesn't keep the attachment); the resumed Claude session still has it
      // only if the earlier start ran.
      const answer = st.s.pending_answer;
      st.emit(startFor(st, name, state, { attachment: null, answer: answer?.answer ?? null }));
      st.setStatus('assigned');
      st.setDeadline(name, deadlineFor(state, st.now));
      return null;
    }
    case 'command':
      st.emit(runCmd(name, state));
      st.setStatus('running');
      return null;
    case 'connector':
      st.emit(connectorCall(st, name, state));
      st.setStatus('running');
      st.setDeadline(name, deadlineFor(state, st.now));
      return null;
    case 'event':
      st.setStatus('waiting_external');
      if (watchRuntime(st.s.context) === null) armWatch(st, name);
      return null;
    case 'human':
      st.setStatus('needs_input');
      if (watchRuntime(st.s.context) === null) armWatch(st, name);
      return null;
    case 'terminal':
      st.setStatus('done');
      return null;
  }
}

/** 10-contracts §Refusals (incl. U-025). */
function onRefused(
  st: Step,
  e: Extract<EngineEvent, { type: 'command.refused' }>,
): ApplyIgnoreReason | null {
  const state = st.state;
  const name = st.stateName;
  switch (e.command_kind) {
    case 'kill':
      return 'kill_refused';
    case 'send_message':
      // ADR-0007: best effort. The process is gone (its `exit` follows) or parked; either way a
      // refused message does not re-route the workflow.
      return 'message_refused';
    case 'start_session': {
      // U-025: only the current start, and only before its `started` arrived.
      if (e.command_id !== st.s.agent_command_id || st.s.agent_process_live) {
        return 'command_id_mismatch';
      }
      st.s.agent_command_id = null;
      st.s.agent_process_live = false;
      // The claiming machine doesn't have the conversation (its transcript lives only where it
      // ran): forget it, so the re-claim starts a fresh one with the full prompt (+ pending answer).
      if (e.reason === NO_CONVERSATION_REASON) {
        const old = st.s.claude_session_id;
        st.s.claude_session_id = null;
        if (old !== null) conversationReset(st, old);
      }
      // The session already left the agent state that start was for (e.g. its timer fired into
      // needs_input before `started`): nothing needs the process now, so don't requeue a parked
      // session. A later answer finds agent_process_live false and resumes via start_session.
      if (state?.type !== 'agent') return null;
      // ADR-0020 §2: the QA's checkout failed (fetch, head ≠ sha, setup): a human, uncounted.
      if (isQaState(state) && e.reason.startsWith('checkout_failed')) {
        const q = `QA could not start (${e.reason}). Answer to run QA again, or move the ticket.`;
        toFallbackHuman(st, 'agent_question', q, engineMove('action_failed', null, q));
        return null;
      }
      st.s.machine_id = null;
      if (startFailedTooOften(st, e.reason)) {
        const q = startFailedQuestion(`"${name}"`, e.reason);
        toFallbackHuman(st, 'retries_exhausted', q, engineMove('retries_exhausted', null, q));
        return null;
      }
      // pending_answer is kept so the re-claim re-answers (U-026).
      requeue(st);
      return null;
    }
    case 'send_input': {
      if (state?.type !== 'agent' || name === null || !AGENT_ACTIVE.has(st.s.status)) {
        return 'unexpected_event';
      }
      if (e.reason === 'no_live_process') {
        st.s.agent_process_live = false;
        const answer = st.s.pending_answer;
        if (answer !== null) {
          st.emit(startFor(st, name, state, { attachment: null, answer: answer.answer }));
        }
        return null;
      }
      takeOutcome(st, 'fail', { detail: `send_input refused: ${e.reason}` });
      return null;
    }
    case 'run_cmd': {
      if (state?.type !== 'command' || st.s.status !== 'running') return 'unexpected_event';
      takeOutcome(st, 'fail', {
        detail: `run_cmd refused: ${e.reason}`,
        output: `The daemon refused to run the command (${e.reason}).`,
      });
      return null;
    }
    case 'connector_call': {
      if (state?.type !== 'connector') return 'unexpected_event';
      takeOutcome(st, 'error', { detail: `connector_call refused: ${e.reason}` });
      return null;
    }
    case 'run_action':
      // Only a gate step runs actions (handleStep); outside one, a watch's evaluation (ADR-0037).
      return watchNoAnswer(st, `the machine refused the check (${e.reason})`);
  }
}

/** 10-contracts §Agent process correlation. */
function onStarted(st: Step, commandId: string): ApplyIgnoreReason | null {
  if (st.s.agent_command_id === null || commandId !== st.s.agent_command_id) {
    return 'command_id_mismatch';
  }
  st.s.agent_process_live = true;
  if (START_FAILED_COUNTER in st.s.retry_counters) clearStartFailed(st);
  st.s.pending_answer = null; // the agent is running on it (§Pending answer)
  // Running again (§Lost machines; ADR-0048: the resume pin is used up).
  st.s.context = withoutPausedMark(withoutMachineLost(st.s.context));
  if (st.s.status === 'assigned') st.setStatus('running');
  return null;
}

/**
 * 05 §Outcomes, not opinions; 10-contracts §Guards (fail closed, TD-017); ADR-0011 §Who takes a
 * transition (transitions.ts `planAgentTransition`):
 * - no name and no declared `done`: the M1 `done` outcome;
 * - `ask_user`, or a name the agent may not take: to a human through `ask_user` (U-028 path);
 * - a `question: true` transition: its target opens an `agent_question` with the reason; the
 *   state's `result` keys and guard are not checked (it is not a finished step); a non-empty
 *   result is still stored as `context[<state>]` (the plan a human is asked to approve);
 * - a `handoff: true` transition (ADR-0037 P8): the same, but the request's kind is `handoff`
 *   (the reason is a summary of finished work for review, not a question);
 * - any other transition: result keys, then the guard (failed → `fail`), then it is taken.
 */
function onComplete(
  st: Step,
  e: Extract<EngineEvent, { type: 'agent.complete_state' }>,
): ApplyIgnoreReason | null {
  const state = st.state;
  const name = st.stateName;
  if (state?.type !== 'agent' || name === null) return 'unexpected_event';
  if (!AGENT_ACTIVE.has(st.s.status)) return 'wrong_status';
  st.s.pending_answer = null;
  const result = e.result;
  const reason = e.reason ?? null;
  const plan = planAgentTransition(st.def, name, ticketKind(st.s), e.transition, reason);
  noteRequirements(
    st,
    name,
    state,
    result,
    plan.type === 'ask_user' || (plan.type === 'take' && plan.question),
  );
  if (plan.type === 'ask_user') {
    takeOutcome(
      st,
      ASK_USER,
      { question: plan.question },
      plan.named
        ? {
            move: { transition: ASK_USER, reason, actor: 'agent' },
            // ADR-0041: the agent's recommended answer, delivered if no human answers in time.
            recommended: recommendedFromResult(result),
          }
        : // A name the agent may not take: conductor routes it to a human (not a transition).
          { record: engineMove('fallback', null, plan.question) },
    );
    return null;
  }
  const outcome = plan.type === 'take' ? plan.name : 'done';
  // Only a named transition is recorded on `state_entered` (no name = the M1 record, unchanged).
  const move: MoveRecord | undefined =
    plan.type === 'take' && e.transition != null
      ? { transition: plan.name, reason, actor: 'agent' }
      : undefined;
  if (plan.type === 'take' && (plan.question || plan.handoff)) {
    // 05 §Transitions: a question's non-empty result (e.g. plan_needs_approval's plan) is kept, so
    // the human can read what they are asked to approve. Its keys and guard are not checked.
    if (Object.keys(result).length > 0) st.s.context = { ...st.s.context, [name]: result };
    // ADR-0037 P1 `return_to`: after a watch sent the ticket back, its next hand-off comes back to
    // the watched state (the transition's `requires` still run first).
    const back = plan.handoff ? watchReturnOf(st.s.context) : null;
    takeOutcome(
      st,
      outcome,
      { question: transitionQuestion(plan.name, plan.transition, reason), result },
      {
        ...(move !== undefined ? { move } : {}),
        kind: plan.handoff ? 'handoff' : 'agent_question',
        ...(back !== null && st.def.states[back.state] !== undefined ? { goto: back.state } : {}),
        ...(plan.question ? { recommended: recommendedFromResult(result) } : {}),
      },
    );
    return null;
  }
  // ADR-0020 §2: a QA result is parsed and must match the transition; else one nudge, then a human.
  let stored: JsonObject = result;
  if (plan.type === 'take' && isQaState(state)) {
    const checked = checkQaResult(plan.name, result);
    if (!checked.ok) {
      qaNoVerdict(st, name, state, checked.why);
      return null;
    }
    stored = checked.result as unknown as JsonObject;
    st.s.context = patchQa(st.s.context, { verdict: checked.result.verdict });
  }
  const missing = resultKeys(state).filter((k) => !(k in stored));
  if (missing.length > 0) {
    takeOutcome(st, 'fail', { detail: `complete_state result is missing ${missing.join(', ')}` });
    return null;
  }
  if (state.guard !== undefined) {
    const ok = evaluateGuard(state.guard, { def: st.def, snapshot: st.s, result });
    if (!ok) {
      takeOutcome(st, 'fail', { detail: `guard ${state.guard} failed` });
      return null;
    }
  }
  st.s.context = { ...st.s.context, [name]: stored };
  if (move === undefined) {
    takeOutcome(st, outcome, { result: stored });
  } else {
    takeOutcome(
      st,
      outcome,
      { result: stored, ...(reason !== null && reason.trim() !== '' ? { detail: reason } : {}) },
      { move },
    );
  }
  return null;
}

/**
 * ADR-0011 human transitions (transitions.ts `planHumanTransition`; 10 §Transitions): a button
 * on a parked card. With `requires` (not a fallback) the move runs as a move step. Otherwise the
 * target is entered: into the asking agent (`RETURN_TO` / `return_to`) the text is its answer,
 * as `input.provided` delivers one (send_input to a live parked process, else the pending answer
 * of a resume); into another agent state the text is an answer in its rendered prompt; anywhere
 * else it is the move's reason. The wrapper answers the open input_request.
 */
function onHumanTransition(
  st: Step,
  e: Extract<EngineEvent, { type: 'human.transition' }>,
): ApplyIgnoreReason | null {
  const plan = planHumanTransition(st.def, st.s, e.name);
  if (!plan.ok) return plan.reason;
  // A human decided where the ticket goes: a broken watch's way back no longer applies.
  st.s.context = withWatchReturn(st.s.context, null);
  // 05 §Counting "Rounds": a human acted, so the gate and watch loops start a new round.
  resetHumanRoundCounters(st);
  // ADR-0020 §2: a human sending the ticket back opens a new round of QA ("Back with this
  // answer", `$return_to`, continues the round it interrupted).
  if (plan.transition.goto !== RETURN_TO) resetQaRounds(st, plan.goto);
  const from = st.stateName!;
  const target = st.def.states[plan.goto]!;
  const moveStep = runsRequirements(plan.name, plan.transition);
  const earlier = leaveLostPark(
    st,
    moveStep || target.type === 'agent' || target.type === 'command',
    !moveStep && target.type === 'agent',
  );
  const move: MoveRecord = { transition: plan.name, reason: e.text, actor: 'human' };
  const detail = e.text ?? `a human chose "${plan.name}"`;
  if (moveStep) {
    enterStep(st, {
      kind: 'move',
      from,
      outcome: plan.name,
      to: plan.goto,
      attachment: null,
      info: { detail },
      move,
      record: named(move),
    });
    return null;
  }
  const text =
    earlier !== null
      ? combineLostAnswer(earlier.answer, earlier.machine, e.text)
      : plan.continuation
        ? (e.text ?? `[${plan.name}]`)
        : e.text;
  const answer: PendingAnswer | null =
    target.type === 'agent' && text !== null
      ? { input_request_id: e.input_request_id ?? null, answer: text }
      : null;
  leaveParkedAgent(st, target);
  enter(st, plan.goto, {
    ...NO_ROUTE,
    kind: 'approval',
    question: withReason(`A human moved this ticket here ("${plan.name}").`, e.text),
    answer,
    sendInput: plan.continuation && st.s.agent_process_live,
    continuation: plan.continuation,
    outcome: plan.name,
    info: { detail },
    record: named(move),
    ...notifyFor(plan.name, plan.transition),
  });
  return null;
}

/**
 * "Start fresh conversation…" (10-contracts §Fresh conversation): only while parked in a human
 * state whose `return_to` is an agent state (a gate step and a revoked park were refused in
 * `handle`). The parked process, if any, is ended (targeted kill) and the conversation forgotten;
 * then `return_to` is entered with the text as its answer, exactly like `input.provided` without
 * `send_input`: `startSession` has no id to resume, so it renders the full prompt with the answer.
 * A session without a machine (or leaving a lost-machine park) is requeued by `enter`, keeping the
 * answer pending. The wrapper answers the open input_request and bumps the fencing token.
 */
function onFreshConversation(
  st: Step,
  e: Extract<EngineEvent, { type: 'human.fresh_conversation' }>,
): ApplyIgnoreReason | null {
  const s = st.s;
  if (s.status !== 'needs_input' || st.state?.type !== 'human') return 'wrong_status';
  const target = s.return_to;
  if (target === null || st.def.states[target]?.type !== 'agent') return 'wrong_status';
  const text = e.text.trim();
  if (text === '') return 'wrong_status';
  resetHumanRoundCounters(st);
  releaseAgent(st, 'a human started a fresh conversation');
  // TD-182: a lost-machine (non-revoked) park keeps its machine pin, so fresh conversation can't move off a dead machine.
  const earlier = leaveLostPark(st, true, true);
  const old = s.claude_session_id;
  s.claude_session_id = null;
  if (old !== null) conversationReset(st, old, 'user_requested');
  const answer: PendingAnswer = {
    input_request_id: e.input_request_id ?? null,
    answer: earlier !== null ? combineLostAnswer(earlier.answer, earlier.machine, text) : text,
  };
  enter(st, target, {
    ...NO_ROUTE,
    answer,
    sendInput: false,
    continuation: true,
    // The session was already in `return_to`: it was admitted, so its `entry` doesn't run again.
    skipEntry: true,
    outcome: FRESH_CONVERSATION_MOVE,
    info: { detail: `a human started a fresh conversation: ${text}` },
    record: named({ transition: FRESH_CONVERSATION_MOVE, reason: text, actor: 'human' }),
  });
  return null;
}

// ---------------------------------------------------------------- pause and resume (ADR-0048)
//
// `operator.pause` stops whatever runs for the session and parks it in status `paused`, which holds
// no machine slot and no timer; `operator.resume` puts it back where it was. The mark
// (`context.__paused`) remembers where, and after a resume into the queue pins the claim to the
// machine it ran on (the worktree and Claude's transcript are there).

/** What a paused session refuses (null: the event is handled as usual). */
function pausedRefusal(e: EngineEvent): ApplyIgnoreReason | null {
  switch (e.type) {
    case 'operator.resume':
    case 'pause.elapsed':
    case 'operator.cancel':
    case 'spend.reported':
    case 'agent.claude_session_id':
    case 'human.requirements':
    case 'agent.exited':
      // (The pause detached the agent process: its exit is a command_id_mismatch.)
      return null;
    case 'command.refused':
      return e.command_kind === 'kill' ? 'kill_refused' : 'wrong_status';
    case 'timer.fired':
    case 'watch.fired':
    case 'default.fired':
    case 'concurrency.checked':
      return 'stale_timer';
    default:
      return 'wrong_status';
  }
}

/** Bank the wall time of the state being left (as `requeue` does): not a parked or queued one. */
function bankPausedWallTime(st: Step): void {
  const s = st.s;
  if (s.status === 'assigned' || s.status === 'running') {
    const name = s.step !== null ? s.step.from : s.workflow_state;
    const state = name === null ? undefined : st.def.states[name];
    if (state !== undefined && state.type !== 'human' && state.type !== 'event') {
      const elapsed = (st.now.getTime() - Date.parse(s.state_entered_at)) / 1000;
      if (elapsed > 0) s.wall_seconds += elapsed;
    }
  }
  s.state_entered_at = st.now.toISOString();
}

/** ADR-0050: what a usage-limit pause adds to the mark (an operator's pause adds nothing). */
type PauseCause = Pick<PausedMark, 'cause' | 'resume_at'>;

/** `operator.pause`: any non-terminal status but `paused` (terminal ones never reach here). */
function onPause(st: Step, reason: string | null, cause?: PauseCause): ApplyIgnoreReason | null {
  const s = st.s;
  if (s.status === 'paused' || TERMINAL_STATUSES.has(s.status)) return 'wrong_status';
  const from = s.status as PausedMark['status'];
  const stepKind = s.step !== null ? s.step.kind : null;
  // Paused time never counts: bank what ran so far (a step's source state included).
  bankPausedWallTime(st);
  // A gate step ends (back in its source state); the session kill below stops its process.
  if (s.step !== null) leaveStep(st, false);
  // Kill whatever runs for the session on its machine: the agent (a parked live process too), a
  // command, a connector, a step's reviewer or check. The wrapper fences the session, so a late
  // event of the killed process is stale.
  if (
    s.machine_id !== null &&
    (from === 'assigned' || from === 'running' || s.agent_process_live || stepKind !== null)
  ) {
    st.emit({ type: 'kill', reason: PAUSE_KILL_REASON });
  }
  s.agent_command_id = null;
  s.agent_process_live = false;
  const name = s.workflow_state;
  if (s.state_deadline !== null && name !== null) st.setDeadline(name, null);
  disarmWatch(st);
  // ADR-0041: a paused question never answers itself.
  if (defaultRuntime(s.context) !== null) s.context = withDefault(s.context, null);
  s.context = withPausedMark(s.context, {
    state: name,
    status: from,
    machine_id: s.machine_id,
    at: st.now.toISOString(),
    reason,
    resumed: false,
    step: stepKind,
    ...cause,
  });
  // The claim never takes a ticket whose session is paused; keep its ticket off `ready`.
  if (from === 'queued') st.ticket('in_progress');
  st.setStatus('paused');
  return null;
}

/**
 * ADR-0050 `agent.usage_limited`: pause (as `operator.pause`) a session whose agent is starting or
 * running, with `resume_at` for the sweep; past USAGE_LIMIT_MAX_AUTO_RESUMES pauses in a row with
 * no outcome, no `resume_at` (a human resumes it).
 */
function onUsageLimited(
  st: Step,
  e: Extract<EngineEvent, { type: 'agent.usage_limited' }>,
): ApplyIgnoreReason | null {
  const s = st.s;
  if (s.status !== 'assigned' && s.status !== 'running') return 'wrong_status';
  // ADR-0051: another runtime takes over when it can; else pause until the limit resets.
  if (switchRuntime(st, e)) return null;
  const hits = (s.retry_counters[USAGE_LIMIT_COUNTER] ?? 0) + 1;
  s.retry_counters = { ...s.retry_counters, [USAGE_LIMIT_COUNTER]: hits };
  const resumeAt =
    hits > USAGE_LIMIT_MAX_AUTO_RESUMES ? null : usageLimitResumeAt(st.now, e.resets_at);
  return onPause(st, usageLimitReason(e.limit_type, resumeAt, hits - 1), {
    cause: 'usage_limit',
    resume_at: resumeAt?.toISOString() ?? null,
  });
}

/** ADR-0050 `pause.elapsed`: only the usage-limit pause it was armed for resumes. */
function onPauseElapsed(st: Step, resumeAt: string): ApplyIgnoreReason | null {
  const mark = pausedMarkOf(st.s.context);
  if (
    st.s.status !== 'paused' ||
    mark?.cause !== 'usage_limit' ||
    mark.resume_at == null ||
    Date.parse(mark.resume_at) !== Date.parse(resumeAt)
  ) {
    return 'stale_timer';
  }
  return onResume(st, false);
}

function clearUsageLimitCounter(st: Step): void {
  if (!(USAGE_LIMIT_COUNTER in st.s.retry_counters)) return;
  const counters = { ...st.s.retry_counters };
  delete counters[USAGE_LIMIT_COUNTER];
  st.s.retry_counters = counters;
}

/**
 * `operator.resume` (`byHuman`) or an elapsed usage-limit pause: only while `paused`; back where
 * the pause left it. A human's resume also starts the usage-limit count again (ADR-0050).
 */
function onResume(st: Step, byHuman: boolean): ApplyIgnoreReason | null {
  const s = st.s;
  if (s.status !== 'paused') return 'wrong_status';
  const mark = pausedMarkOf(s.context);
  if (byHuman) clearUsageLimitCounter(st);
  const name = s.workflow_state;
  const state = name === null ? undefined : st.def.states[name];
  s.state_entered_at = st.now.toISOString();
  if (state?.type === 'human' && name !== null) {
    s.context = withoutPausedMark(s.context);
    if (mark?.step != null) {
      // The pause ended a gate step leaving this human state: its request was answered, so the
      // human chooses again.
      enter(st, name, {
        ...NO_ROUTE,
        kind: 'approval',
        question: RESUMED_HUMAN_QUESTION,
        skipEntry: true,
        record: engineMove('fallback', null, 'resumed after a pause'),
      });
      return null;
    }
    st.setStatus('needs_input');
    st.setDeadline(name, deadlineFor(state, st.now));
    armWatch(st, name);
    return null;
  }
  if (state?.type === 'event' && name !== null) {
    s.context = withoutPausedMark(s.context);
    st.setStatus('waiting_external');
    st.setDeadline(name, deadlineFor(state, st.now));
    armWatch(st, name);
    return null;
  }
  // An agent, command or connector state (or none yet): back to the queue. The claim re-emits the
  // state's command; an agent resumes its conversation with the resume text as its answer.
  const pin = mark?.machine_id ?? s.machine_id;
  s.machine_id = null;
  if (state?.type === 'agent') {
    s.pending_answer = {
      input_request_id: s.pending_answer?.input_request_id ?? null,
      answer: resumeAnswer(
        s.pending_answer?.answer ?? null,
        mark?.cause === 'usage_limit' ? USAGE_LIMIT_RESUME_TEXT : undefined,
      ),
    };
  }
  s.context =
    mark !== null && pin !== null && name !== null
      ? withPausedMark(s.context, { ...mark, machine_id: pin, resumed: true })
      : withoutPausedMark(s.context);
  st.setStatus('queued');
  st.ticket('ready');
  return null;
}

// ---------------------------------------------------------------- lost machines (U-068, M2-T06)
//
// 10-contracts §Machines protocol v2, "Lost machines" (machine-lost.ts plans; 05 §Lost machines).
// (A) parks the session in the fallback human state with a `machine_lost` request and the
// `__machine_lost` mark; (B) re-asks a parked or pinned session as revoked. apply never changes
// `fencing_token`: the EngineService wrapper bumps it on an applied `machine.lost` (M2-T20).

function onMachineLost(st: Step, e: MachineLostEvent): ApplyIgnoreReason | null {
  const plan = planMachineLost(st.s, e);
  if (plan.type === 'ignore') return plan.reason;
  const s = st.s;
  if (plan.type === 'process_gone') {
    // The daemon restarted under a parked live process: a later answer resumes via start_session.
    s.agent_process_live = false;
    return null;
  }
  if (plan.type === 'retry_checks') {
    // Checks run in a fresh checkout of the recorded commit: safe to run the current one again.
    // The wrapper bumps the fencing token, so the new run_cmd carries it.
    const r = s.step!;
    r.restart_retries += 1;
    s.agent_process_live = false;
    runPhase(st, false);
    return null;
  }
  const prevMark = machineLostMarkOf(s.context);
  const name = e.machine_name ?? prevMark?.machine_name ?? e.machine_id;
  const at = st.now.toISOString();
  if (plan.type === 'revoke_parked' && s.status === 'needs_input') {
    // (B), already parked in a human state: a new question; the wrapper supersedes the old one.
    s.context = withMachineLostMark(s.context, { ...prevMark!, reason: 'revoked', at });
    st.emit({
      type: 'create_input_request',
      kind: MACHINE_LOST_KIND,
      question: machineLostQuestion(name, 'revoked'),
      return_to: s.return_to,
      // ADR-0037 P6: a re-ask without a move is an engine move (silent under `never`).
      ...decisionFields(
        st,
        notifyDecision(st.def, s.notified_transitions, {
          cause: 'machine_lost',
          transition: null,
          actor: 'system',
          from: s.workflow_state,
        }),
      ),
    });
    return null;
  }
  // (A), and (B) for a queued session waiting on its pinned machine after "Continue".
  const prev = s.status;
  // ADR-0048: a paused session parked by a revoke is no longer paused (its mark would pin it).
  s.context = withoutPausedMark(s.context);
  const target = fallbackHumanState(st.def);
  const question = machineLostQuestion(name, e.reason, e.offline_ms);
  if (s.step !== null) leaveStep(st, false);
  s.machine_id = e.machine_id;
  s.agent_process_live = false;
  const kill = plan.type === 'park' && plan.kill;
  if (kill) st.emit({ type: 'kill', reason: MACHINE_LOST_KILL_REASON });
  if (target === null) {
    failSession(st, 'failed', `no human state to route to: ${question}`, false);
    return null;
  }
  // The answer the agent never ran on (a reopen message, an earlier Continue) survives the park.
  const unread = s.pending_answer ?? lostAnswerOf(s.context);
  if (unread !== null) s.context = withLostAnswer(s.context, unread);
  s.context = withMachineLostMark(s.context, {
    machine_id: e.machine_id,
    machine_name: name,
    reason: e.reason,
    state: s.workflow_state,
    at,
  });
  enter(st, target, {
    ...NO_ROUTE,
    kind: MACHINE_LOST_KIND,
    question,
    skipEntry: true,
    noDeadline: true,
    record: engineMove('machine_lost', null, `${name}: ${e.reason}`),
  });
  if (prev === 'queued') st.ticket('in_progress');
  return null;
}

/**
 * Leaving a lost-machine park (a human move or an answer; never a revoked one, refused earlier).
 * Into something that needs the machine: no live process, so `enter` requeues (machine_id null)
 * and the kept mark pins the claim to `mark.machine_id` (M2-T16). Anywhere else: the mark goes.
 * Returns the kept unread answer when the target is an agent state (`toAgent`), to be delivered
 * before the human's text; anywhere else it is dropped.
 */
function leaveLostPark(
  st: Step,
  needsMachine: boolean,
  toAgent: boolean,
): { answer: string; machine: string } | null {
  const s = st.s;
  const mark = machineLostMarkOf(s.context);
  if (mark === null) return null;
  const kept = lostAnswerOf(s.context);
  if (!needsMachine) {
    s.context = withoutMachineLost(s.context);
    return null;
  }
  s.machine_id = null;
  const rest = { ...s.context };
  delete rest[MACHINE_LOST_ANSWER_KEY];
  s.context = rest;
  return toAgent && kept !== null ? { answer: kept.answer, machine: mark.machine_name } : null;
}

/**
 * BUG-1 (lead decision 2026-10-27): a human moving the ticket off a parked agent into a state
 * that runs no agent (command, event, connector, human) ends the parked process: nothing will
 * answer it there, and a later return to the agent resumes it with start_session. Into an agent
 * state the process is answered (send_input) or superseded (start_session); into a terminal
 * state `enter` kills it.
 */
function leaveParkedAgent(st: Step, target: WorkflowState): void {
  if (target.type === 'agent' || target.type === 'terminal') return;
  releaseAgent(st, 'a human moved the ticket off the agent');
}

function withReason(text: string, reason: string | null): string {
  return reason !== null && reason.trim() !== '' ? `${text}\n\n${reason}` : text;
}

/** U-028: the question of the input_request an `agent.no_outcome` opens (+ the last output). */
export const NO_OUTCOME_QUESTION =
  'Agent stopped without reporting an outcome; last output attached';

function onAskUser(
  st: Step,
  question: string,
  options?: QuestionOptions,
): ApplyIgnoreReason | null {
  if (st.state?.type !== 'agent') return 'unexpected_event';
  if (!AGENT_ACTIVE.has(st.s.status)) return 'wrong_status';
  st.s.pending_answer = null;
  takeOutcome(
    st,
    'ask_user',
    { question, ...(options !== undefined ? { options } : {}) },
    // ADR-0041: the tool's recommended answer is its first single-select option.
    { recommended: recommendedFromOptions(options) },
  );
  return null;
}

/**
 * A matching exit clears agent_process_live. While the agent state is active it is outcome
 * `fail`, unless an accepted answer is pending (the agent never ran on it): then resume with the
 * answer (§Pending answer). While parked it only clears the flag.
 */
function onAgentExited(
  st: Step,
  e: Extract<EngineEvent, { type: 'agent.exited' }>,
): ApplyIgnoreReason | null {
  if (st.s.agent_command_id === null || e.command_id !== st.s.agent_command_id) {
    return 'command_id_mismatch';
  }
  st.s.agent_process_live = false;
  const state = st.state;
  const name = st.stateName;
  if (state?.type !== 'agent' || name === null || !AGENT_ACTIVE.has(st.s.status)) return null;
  const answer = st.s.pending_answer;
  if (answer !== null) {
    st.emit(startFor(st, name, state, { attachment: null, answer: answer.answer }));
    return null;
  }
  takeOutcome(st, 'fail', {
    detail: `the agent exited (${exitHow(e)}) without calling complete_state`,
  });
  return null;
}

/** Longest stderr line quoted in a failure question (`exitHow`). */
export const EXIT_STDERR_LINE_CHARS = 300;

/**
 * How an agent process ended, for a failure question: `exit code 1` / `signal SIGKILL`, plus the
 * last non-empty stderr line when the daemon sent one (`exit code 1: No conversation found …`).
 */
function exitHow(e: Extract<EngineEvent, { type: 'agent.exited' }>): string {
  const how = e.signal !== null ? `signal ${e.signal}` : `exit code ${String(e.code)}`;
  const line = (e.stderr_tail ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .at(-1);
  if (line === undefined) return how;
  const clipped =
    line.length > EXIT_STDERR_LINE_CHARS ? `${line.slice(0, EXIT_STDERR_LINE_CHARS - 1)}…` : line;
  return `${how}: ${clipped}`;
}

// ---------------------------------------------------------------- usage limits (ADR-0051)

/** `retry_counters` key of the usage-limit switches in one visit of `state`. */
function rateLimitCounterKey(state: string, visit: number): string {
  return `rate_limit_switch:${state}:${visit}`;
}

/** The prompt section a usage-limit restart adds (render.ts `handoff`). */
export function rateLimitHandoff(from: AgentRuntime, to: AgentRuntime): string {
  return `This state was started by a ${AGENT_RUNTIME_LABELS[from]} agent that stopped at its usage limit; you are continuing it on ${AGENT_RUNTIME_LABELS[to]} in a fresh conversation. Check \`git status\` and \`git log\` in the worktree for what it already did, keep the useful work, and finish the state.`;
}

/**
 * Remember conversation `id`'s runtime (`context.__agent_conversations`) so a resume keeps it.
 * A Claude conversation is the default and is not recorded.
 */
function rememberConversation(st: Step, id: string, runtime: AgentRuntime | undefined): void {
  if (runtime === undefined || runtime === 'claude') return;
  const raw = st.s.context[AGENT_CONVERSATIONS_KEY];
  const map =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  delete map[id];
  map[id] = runtime;
  const keys = Object.keys(map);
  for (const k of keys.slice(0, Math.max(0, keys.length - AGENT_CONVERSATIONS_MAX))) delete map[k];
  st.s.context = { ...st.s.context, [AGENT_CONVERSATIONS_KEY]: map as JsonObject };
}

/**
 * ADR-0051 §Reassign: the worker's turn failed on `runtime`'s usage limit. With an alternative
 * runtime, fewer than RATE_LIMIT_SWITCHES_MAX switches in this visit, no gate step running and the
 * worker's own conversation (not a QA or triage one): end the process, forget the conversation and
 * start the state again as a fresh conversation (the full prompt plus a hand-off section), with the
 * avoid marker steering routing (`chooseAgentRuntime`) to the alternative, and return true.
 * Otherwise false: the caller pauses until the limit resets (ADR-0050).
 */
function switchRuntime(
  st: Step,
  e: Extract<EngineEvent, { type: 'agent.usage_limited' }>,
): boolean {
  const state = st.state;
  const name = st.stateName;
  const s = st.s;
  if (state?.type !== 'agent' || name === null || s.step != null) return false;
  if (!AGENT_ACTIVE.has(s.status) || s.machine_id === null) return false;
  if (isQaState(state) || isTriageState(state)) return false;
  const from: AgentRuntime = e.runtime ?? 'claude';
  const to = (e.alternatives ?? []).find((r) => r !== from);
  if (to === undefined) return false;
  const key = rateLimitCounterKey(name, s.state_visits[name] ?? 1);
  const taken = s.retry_counters[key] ?? 0;
  if (taken >= RATE_LIMIT_SWITCHES_MAX) return false;
  s.retry_counters = { ...s.retry_counters, [key]: taken + 1 };
  releaseAgent(st, `${AGENT_RUNTIME_LABELS[from]} usage limit reached`);
  const old = s.claude_session_id;
  s.claude_session_id = null;
  if (old !== null) conversationReset(st, old, 'rate_limited');
  const until =
    e.resets_at !== null && Date.parse(e.resets_at) > st.now.getTime()
      ? new Date(Date.parse(e.resets_at)).toISOString()
      : new Date(st.now.getTime() + RATE_LIMIT_AVOID_DEFAULT_MS).toISOString();
  const avoid: AgentRuntimeAvoid = { runtime: from, until };
  s.context = { ...s.context, [AGENT_RUNTIME_AVOID_KEY]: avoid };
  const answer = s.pending_answer?.answer ?? null;
  st.emit(
    startSession(st, name, state, {
      attachment: null,
      answer,
      handoff: rateLimitHandoff(from, to),
    }),
  );
  return true;
}

/**
 * Audit: the Claude conversation `old` was forgotten (refused `no_conversation`, or a human's
 * "Start fresh conversation…").
 */
function conversationReset(
  st: Step,
  old: string,
  reason: ConversationResetReason = 'not_on_machine',
): void {
  st.emit({ type: 'conversation_reset', claude_session_id: old, reason });
}

/** `cmd_exit`: 0 → exit_0; timed_out → timeout if mapped, else fail; anything else → fail. */
function onCommandExited(
  st: Step,
  e: Extract<EngineEvent, { type: 'command.exited' }>,
): ApplyIgnoreReason | null {
  const state = st.state;
  if (state?.type !== 'command') return 'unexpected_event';
  if (st.s.status !== 'running') return 'wrong_status';
  let outcome: string;
  let detail: string;
  if (e.timed_out) {
    outcome = state.on?.timeout !== undefined ? 'timeout' : 'fail';
    detail = state.timeout !== undefined ? `timed out after ${state.timeout}` : 'timed out';
  } else if (e.exit_code === 0) {
    outcome = 'exit_0';
    detail = 'exit code 0';
  } else {
    outcome = 'fail';
    detail = e.exit_code === null ? 'killed by a signal' : `exit code ${e.exit_code}`;
  }
  takeOutcome(st, outcome, { detail, output: e.output_tail });
  return null;
}

/**
 * 05 §needs_input, 06: the answer returns to `return_to` (or the `goto` the human chose). The
 * wrapper has already checked the request is open and `goto` exists (`invalid_goto`).
 */
function onInput(
  st: Step,
  e: Extract<EngineEvent, { type: 'input.provided' }>,
): ApplyIgnoreReason | null {
  if (st.s.status !== 'needs_input' || st.state?.type !== 'human') return 'wrong_status';
  const budget = onBudgetAnswer(st, e);
  if (budget !== undefined) return budget;
  const target = e.goto ?? st.s.return_to ?? st.def.start;
  const targetState = st.def.states[target];
  if (targetState === undefined) return 'unexpected_event';
  // 05 §Counting "Rounds": the answer (e.g. "retry" to an exhausted gate) buys a new round.
  resetHumanRoundCounters(st);
  const continuation = target === st.s.return_to;
  const earlier = leaveLostPark(
    st,
    targetState.type === 'agent' || targetState.type === 'command',
    targetState.type === 'agent',
  );
  const answer: PendingAnswer = {
    input_request_id: e.input_request_id,
    answer:
      earlier !== null ? combineLostAnswer(earlier.answer, earlier.machine, e.answer) : e.answer,
  };
  leaveParkedAgent(st, targetState);
  enter(st, target, {
    ...NO_ROUTE,
    kind: 'approval',
    question: `Routed here by the answer to the previous request: ${e.answer}`,
    answer,
    sendInput: continuation && st.s.agent_process_live,
    continuation,
    outcome: 'answered',
    info: { detail: `a human answered: ${e.answer}` },
    // An answer, not a transition: the timeline matches it to its request (transition null).
    record: {
      cause: 'answer_routed',
      transition: null,
      reason: clipReason(e.answer),
      actor: 'human',
    },
  });
  return null;
}

function onExternal(
  st: Step,
  name: string,
  data: JsonObject | undefined,
): ApplyIgnoreReason | null {
  const state = st.state;
  const from = st.stateName;
  if (state?.type !== 'event' || from === null) return 'unexpected_event';
  if (!state.wait_for.includes(name)) return 'not_awaited';
  // Merged with what is already recorded for this state.
  if (data !== undefined) {
    st.s.context = {
      ...st.s.context,
      [from]: { ...(st.s.context[from] ?? {}), event: name, ...data },
    };
  }
  takeOutcome(st, name, { detail: `event ${name}` });
  return null;
}

function onTimer(st: Step, state: string, deadline: string): ApplyIgnoreReason | null {
  const current = st.s.state_deadline;
  if (
    state !== st.stateName ||
    current === null ||
    Date.parse(deadline) !== Date.parse(current) ||
    st.s.status === 'queued'
  ) {
    return 'stale_timer';
  }
  const timeout = st.state && 'timeout' in st.state ? st.state.timeout : undefined;
  takeOutcome(st, 'timeout', { detail: timeout ? `timed out after ${timeout}` : 'timed out' });
  return null;
}

/**
 * 09 §Budgets: → `def.on_budget_exceeded`, kind `budget_exceeded`, with the options "Raise budget
 * by X and continue" and "Stop" (answered through `input.provided`, `onBudgetAnswer`). The live
 * agent is killed: it would keep spending, and its CLI keeps the old `--max-budget-usd`, so a
 * raise resumes the conversation in a new process. `handle` already checked the verdict.
 */
function onBudget(st: Step): ApplyIgnoreReason | null {
  const name = st.stateName;
  if (name === null || st.state?.type === 'human') return 'wrong_status';
  const v = budgetVerdict(st.def, st.s, st.now);
  if (v === null) return 'within_budget';
  const question = budgetQuestion(name, v, raiseLabel(st.def, v.dimension));
  const record = engineMove(
    'budget_exceeded',
    null,
    v.dimension === 'usd'
      ? `spent ${formatUsd(v.spent)} of ${formatUsd(v.limit)}`
      : `ran ${Math.floor(v.spent)} of ${Math.round(v.limit)} minutes`,
  );
  releaseAgent(st, 'budget exceeded');
  const target =
    st.def.states[st.def.on_budget_exceeded] !== undefined
      ? st.def.on_budget_exceeded
      : fallbackHumanState(st.def);
  if (target === null) {
    failSession(st, 'failed', `no human state to route to: ${question}`);
    return null;
  }
  enter(st, target, {
    ...NO_ROUTE,
    kind: 'budget_exceeded',
    question,
    options: budgetOptions(st.def, v.dimension),
    skipEntry: true,
    record,
  });
  if (st.stateName === target && st.def.states[target]?.type === 'human') {
    st.s.context = {
      ...st.s.context,
      [BUDGET_EXCEEDED_KEY]: {
        dimension: v.dimension,
        at: target,
        visit: st.s.state_visits[target] ?? 0,
      },
    };
  }
  return null;
}

/**
 * The answer to an open `budget_exceeded` request (the mark matches this visit). "Raise …" adds
 * one more workflow budget of that dimension (`context.__budget`) and resumes `return_to` in a
 * new process; "Stop" cancels the ticket. Any other answer is handled
 * like any answer (null): the next check trips again if the session is still over budget.
 */
function onBudgetAnswer(
  st: Step,
  e: Extract<EngineEvent, { type: 'input.provided' }>,
): ApplyIgnoreReason | null | undefined {
  const s = st.s;
  const mark = budgetExceededMarkOf(s.context);
  if (mark === null) return undefined;
  const rest = { ...s.context };
  delete rest[BUDGET_EXCEEDED_KEY];
  s.context = rest;
  if (
    mark.at !== s.workflow_state ||
    mark.visit !== s.state_visits[mark.at] ||
    e.goto !== undefined
  ) {
    return undefined;
  }
  const decision = budgetDecision(st.def, mark.dimension, e.answer);
  if (decision === null) return undefined;
  if (decision === 'stop') {
    failSession(st, 'cancelled', 'budget_stop');
    return null;
  }
  s.context = withBudgetRaise(st.def, s.context, mark.dimension, st.now.toISOString());
  const target = s.return_to ?? st.def.start;
  const targetState = st.def.states[target];
  if (targetState === undefined) return 'unexpected_event';
  resetHumanRoundCounters(st);
  const by = raiseStep(st.def, mark.dimension);
  const limit = effectiveBudget(st.def, s.context);
  const raised =
    mark.dimension === 'usd'
      ? `The budget was raised by ${formatUsd(by)} to ${formatUsd(limit.usd)}.`
      : `The time budget was raised by ${Math.round(by)} to ${Math.round(limit.minutes)} minutes.`;
  // The parked process (if any) was killed on the trip; a fresh start resumes the conversation
  // with the new cap.
  releaseAgent(st, 'budget raised');
  leaveParkedAgent(st, targetState);
  enter(st, target, {
    ...NO_ROUTE,
    answer: { input_request_id: e.input_request_id, answer: `${raised} Continue.` },
    sendInput: false,
    continuation: target === s.return_to,
    outcome: 'answered',
    info: { detail: `a human raised the budget: ${raised}` },
    record: {
      cause: 'answer_routed',
      transition: null,
      reason: clipReason(e.answer),
      actor: 'human',
    },
  });
  return null;
}

// ---------------------------------------------------------------- outcomes and routing

interface OutcomeInfo {
  /** One line on why (`exit code 2`, `guard x failed`); goes into generated questions. */
  detail?: string;
  /** Output attached on `attach: output` and to generated questions. */
  output?: string;
  /** The agent's question (`ask_user`). */
  question?: string;
  /** Questions UX: the choices the agent attached to its `ask_user` question. */
  options?: QuestionOptions;
  /** The agent's `complete_state` result (`done`), for a requirements reviewer's prompt. */
  result?: JsonObject;
}

/**
 * Take `outcome` out of the current state (05 §Retry loops). A string target is followed; a
 * counted object (`isCountedTransition`: `attach` / `retries` / `else`) takes `goto` while
 * `retry_counters["<from>-><goto>"]` < `retries` (default `budget.max_loop_retries`), else `else`.
 * Any other object is a plain forward move. A transition with ADR-0009 `requirements` enters a
 * review step; one with ADR-0011 `requires` (not a fallback route) enters a move step, after its
 * counter if counted. An unmapped outcome (or an exhausted loop without `else`) goes to the
 * fallback human state: every failure path ends at a human.
 * `opts.move`: the named transition (ADR-0011), recorded on `state_entered`; `opts.kind`
 * overrides the input_request kind of a human target (a `question: true` transition).
 */
function takeOutcome(
  st: Step,
  outcome: string,
  info: OutcomeInfo,
  opts: {
    move?: MoveRecord;
    record?: MoveFields;
    kind?: InputRequestKind;
    /** ADR-0037 P1: land here instead of the transition's own `goto` (a watch's `return_to`). */
    goto?: string;
    /** ADR-0041: the agent's recommended answer (null/absent: none, so no default). */
    recommended?: string | null;
  } = {},
): void {
  const from = st.stateName ?? st.def.start;
  const state = st.state;
  const t = state && state.type !== 'terminal' ? state.on?.[outcome] : undefined;
  const kind = opts.kind ?? kindForOutcome(outcome);
  // ADR-0043: a triage's escalate verdict leads with its diagnosis and the evidence.
  const question =
    isTriageState(state) && kind === 'approval'
      ? triageQuestion(st, from, outcome, info)
      : questionFor(from, outcome, kind, info);
  // A named transition is recorded as taken; an outcome conductor produced itself (a timeout, a
  // failed process) as an engine move with its detail; any other unnamed outcome (a legacy `done`,
  // an event's name) as a transition taken by the state's own actor (ADR-0037 P7).
  const engineOutcome = outcomeRecord(outcome, info);
  const base: MoveFields =
    opts.move !== undefined
      ? named(opts.move)
      : (opts.record ??
        engineOutcome ?? {
          cause: 'transition',
          transition: outcome,
          reason: info.detail ?? null,
          actor:
            t !== undefined
              ? transitionActor(st.def, from, outcome, t)
              : state?.type === 'agent'
                ? 'agent'
                : 'system',
        });
  // ADR-0043 (FR-5): every move out of a triage state records the failure it judged.
  const judged = isTriageState(state) ? triageOf(st.s.context) : null;
  const record: MoveFields =
    judged !== null
      ? { ...base, triage: { failure_cause: judged.cause, gate_transition: judged.transition } }
      : base;
  // ADR-0043: a triage verdict (or a leg's) back to the failed state or gate.
  if (t !== undefined && isTriageTarget(transitionGoto(t))) {
    takeTriageRoute(st, from, outcome, t, record, info);
    return;
  }
  const notify = notifyFor(outcome, t);
  // Questions UX: only the agent's own question carries its options.
  const options =
    kind === 'agent_question' && info.options !== undefined ? { options: info.options } : {};

  if (t === undefined) {
    // No route for it: a named move keeps its record, anything else is the fallback.
    toFallbackHuman(
      st,
      kind,
      question,
      opts.move !== undefined
        ? named(opts.move)
        : (opts.record ??
            engineMove(
              engineOutcome?.cause === 'timeout' ? 'timeout' : 'fallback',
              outcome,
              info.detail ?? question,
            )),
      info.options,
    );
    return;
  }
  if (typeof t === 'string') {
    enter(st, opts.goto ?? t, {
      ...NO_ROUTE,
      kind,
      question,
      ...options,
      attachment: null,
      outcome,
      info,
      record,
    });
    return;
  }
  const gate = t.requirements;
  const moveStep = gate === undefined && runsRequirements(outcome, t);
  // A move step always records who took it (a system outcome's actor when not named); an
  // ADR-0009 review keeps the outcome's record.
  const stepMove: MoveRecord | undefined = moveStep
    ? (opts.move ?? {
        transition: outcome,
        reason: info.detail ?? null,
        actor: transitionActor(st.def, from, outcome, t),
      })
    : undefined;
  const target = opts.goto ?? t.goto;
  // ADR-0041: a question with a `default` and a recommended answer arms it on landing.
  const dflt = defaultFor(st, from, outcome, t, opts.recommended ?? null);
  const step = (attachment: PromptAttachment | null) =>
    enterStep(st, {
      kind: moveStep ? 'move' : 'transition',
      from,
      outcome,
      to: target,
      attachment,
      info,
      ...(stepMove !== undefined ? { move: stepMove } : {}),
      record: stepMove !== undefined ? named(stepMove) : record,
    });
  // ADR-0009 / ADR-0011: an object that isn't a counted loop is a plain forward transition, like
  // a string target: no counter on its goto leg (requirement retries count under their own key).
  if (!isCountedTransition(t)) {
    if (gate !== undefined || moveStep) {
      step(null);
      return;
    }
    enter(st, target, {
      ...NO_ROUTE,
      kind,
      question,
      ...options,
      attachment: null,
      outcome,
      info,
      record,
      ...notify,
      ...dflt,
    });
    return;
  }
  const key = `${from}->${t.goto}`;
  const cap = t.retries ?? st.def.budget.max_loop_retries;
  const taken = st.s.retry_counters[key] ?? 0;
  if (taken < cap) {
    st.s.retry_counters = { ...st.s.retry_counters, [key]: taken + 1 };
    const attachment: PromptAttachment | null =
      t.attach === 'output'
        ? { from, detail: info.detail ?? outcome, output: info.output ?? '' }
        : null;
    if (gate !== undefined || moveStep) {
      step(attachment);
      return;
    }
    enter(st, target, {
      ...NO_ROUTE,
      kind,
      question,
      ...options,
      attachment,
      outcome,
      info,
      record,
      ...notify,
      ...dflt,
    });
    return;
  }
  const fixes = t.attach === 'result' ? fixesLines(info.result) : [];
  const exhausted =
    withOutput(
      `"${from}" failed ${taken} time${taken === 1 ? '' : 's'} (${info.detail ?? outcome}; retry limit ${cap}). Retry, skip, or abort?`,
      info.output,
    ) + (fixes.length > 0 ? `\n${fixes.join('\n')}` : '');
  const loopOut = engineMove(
    'retries_exhausted',
    outcome,
    `${info.detail ?? outcome} (retry limit ${cap})`,
  );
  if (t.else !== undefined) {
    enter(st, t.else, {
      ...NO_ROUTE,
      kind: 'retries_exhausted',
      question: exhausted,
      outcome,
      info,
      record: loopOut,
      ...notify,
    });
  } else {
    toFallbackHuman(st, 'retries_exhausted', exhausted, loopOut);
  }
}

/**
 * ADR-0041: `{default}` for `enter` when transition `t` (`outcome` out of `from`) declares one, the
 * agent gave a recommended answer, it has no `requires` (rule 31), and the defaults taken for
 * questions from `from` are still under `budget.max_loop_retries` (bounded: once they run out,
 * the question waits for a human). Else `{}`.
 */
function defaultFor(
  st: Step,
  from: string,
  outcome: string,
  t: TransitionObject,
  recommended: string | null,
): { default?: NonNullable<EnterOpts['default']> } {
  const spec = t.default;
  if (spec === undefined || recommended === null || t.requires !== undefined) return {};
  const taken = st.s.retry_counters[defaultCounterKey(from)] ?? 0;
  if (taken >= st.def.budget.max_loop_retries) return {};
  return { default: { recommended, after: spec.after, transition: outcome } };
}

function kindForOutcome(outcome: string): InputRequestKind {
  switch (outcome) {
    case 'ask_user':
      return 'agent_question';
    case 'timeout':
      return 'timeout';
    case 'fail':
    case 'error':
      // NEW UNKNOWN (reported): no kind for "failed without a retry loop" (guard, agent exit).
      return 'retries_exhausted';
    default:
      return 'approval';
  }
}

function questionFor(from: string, outcome: string, kind: InputRequestKind, info: OutcomeInfo) {
  if (isAgentRequest(kind) && info.question !== undefined) return info.question;
  const why = info.detail ? ` (${info.detail})` : '';
  if (kind === 'timeout') return `"${from}" timed out${why}. Retry, skip, or abort?`;
  if (kind === 'retries_exhausted') {
    return withOutput(`"${from}" failed${why}. Retry, skip, or abort?`, info.output);
  }
  return `"${from}" finished with "${outcome}"${why}. Continue, skip, or abort?`;
}

function withOutput(text: string, output: string | undefined): string {
  return output ? `${text}\n\nLast output:\n${output}` : text;
}

function toFallbackHuman(
  st: Step,
  kind: InputRequestKind,
  question: string,
  record: MoveFields,
  options?: QuestionOptions,
): void {
  const target = fallbackHumanState(st.def);
  if (target === null) {
    failSession(st, 'failed', `no human state to route to: ${question}`);
    return;
  }
  enter(st, target, {
    ...NO_ROUTE,
    kind,
    question,
    ...(kind === 'agent_question' && options !== undefined ? { options } : {}),
    skipEntry: true,
    record,
  });
}

// ---------------------------------------------------------------- gate steps (ADR-0009, ADR-0010)
//
// A gate step stands between an outcome and the state it selects. Two kinds, one representation
// (`session.step`, GateStepSchema):
// - `transition` (ADR-0009, older versions): an outcome selected a transition carrying
//   `requirements`. The step only runs a reviewer.
// - `entry` (ADR-0010): an outcome selected a state with `entry` requirements. The step runs the
//   checks (one run_cmd each, in the worktree), then the reviewer (if `review`), then conductor's
//   actions (one run_action each, e.g. open_pr), one `phase` at a time.
// While the step runs, `workflow_state` is its label (reviewStateLabel / entryStateLabel), status
// `running`, and the card stays in the source column with a `checking` badge. Its outcomes are the
// only things that move the ticket: a check's exit code, the reviewer's verdict, an action's
// result. Everything passes → enter `to`. A failed check or unmet item → `on_unmet.goto` with the
// evidence (counter `entry:<to>` / `requirements:<from>:<outcome>`, capped at `on_unmet.retries`),
// then `on_unmet.else` (a human state). A failed action, a timeout, no verdict → `else` directly.
// Every other event is ignored while the step runs.

function gateOf(def: WorkflowDefinition, from: string, outcome: string): RequirementsGate | null {
  const state = def.states[from];
  if (state === undefined || state.type === 'terminal') return null;
  const t = state.on?.[outcome];
  return typeof t === 'object' ? (t.requirements ?? null) : null;
}

/** The step's spec, with the repo's check override pinned on the step applied (ADR-0030). */
function gateSpecOf(def: WorkflowDefinition, r: GateStep): GateSpec | null {
  const spec = definitionSpecOf(def, r);
  return spec === null ? null : withTicketRequirements(applyRepoChecks(spec, r.repo_checks), r);
}

/**
 * ADR-0045: a step with a review also checks the ticket's requirements the step pinned, after the
 * gate's own items (one already among them, normalised, is not asked twice). No review → as is.
 */
function withTicketRequirements(spec: GateSpec, r: GateStep): GateSpec {
  const pinned = r.requirements ?? [];
  if (spec.review === null || pinned.length === 0) return spec;
  const own = new Set(spec.review.items.map(normRequirement));
  const extra = pinned.filter((t) => !own.has(normRequirement(t)));
  if (extra.length === 0) return spec;
  return { ...spec, review: { ...spec.review, items: [...spec.review.items, ...extra] } };
}

function definitionSpecOf(def: WorkflowDefinition, r: GateStep): GateSpec | null {
  if (r.kind === 'move') return moveSpecOf(def, r);
  if (r.kind === 'transition') {
    const gate = gateOf(def, r.from, r.outcome);
    if (gate === null) return null;
    return {
      title: r.to,
      goal: `enter "${r.to}"`,
      checks: [],
      setup: null,
      review: { items: gate.items, model: gate.model },
      actions: [],
      conditions: [],
      on_unmet: gate.on_unmet,
    };
  }
  const entry = def.states[r.to]?.entry;
  if (entry === undefined) return null;
  const title = stateTitle(def, r.to);
  return {
    title,
    goal: `enter "${title}"`,
    // An entry without checks still pins the commit first (review-only / action-only): a no-op
    // clean-tree check reports HEAD, so open_pr always pushes a recorded commit.
    checks: entry.checks !== undefined && entry.checks.length > 0 ? entry.checks : [PIN_CHECK],
    setup: entry.setup ?? null,
    review: entry.review ?? null,
    actions: entry.actions ?? [],
    conditions: [],
    on_unmet: entry.on_unmet,
  };
}

function noGate(r: GateStep): string {
  switch (r.kind) {
    case 'transition':
      return `no requirements gate on "${r.from}" outcome "${r.outcome}"`;
    case 'entry':
      return `no entry requirements on "${r.to}"`;
    case 'move':
      return `no requirements on "${r.from}" transition "${moveName(r)}"`;
  }
}

/** Start a gate step instead of entering `to` (the source state is still `workflow_state`). */
function enterStep(
  st: Step,
  p: {
    kind: GateStep['kind'];
    from: string;
    outcome: string;
    to: string;
    attachment: PromptAttachment | null;
    info: OutcomeInfo;
    /** ADR-0011 (`kind: 'move'`): the transition taken, by whom and why. */
    move?: MoveRecord;
    /** ADR-0037 P7: the step's own `state_entered` record (what started it). */
    record: MoveFields;
  },
): void {
  const s = st.s;
  const label =
    p.kind === 'entry'
      ? entryStateLabel(p.from, p.to)
      : p.kind === 'move'
        ? moveStateLabel(p.from, p.to, p.move?.transition ?? p.outcome)
        : reviewStateLabel(p.from, p.to);
  disarmWatch(st);
  addWallTime(st);
  const visit = (s.state_visits[label] ?? 0) + 1;
  s.state_visits = { ...s.state_visits, [label]: visit };
  s.workflow_state = label;
  s.return_to = null;
  s.pending_answer = null;
  // The worker is done with this visit: kill exactly its process (it would end itself after
  // complete_state, but it must not keep writing the worktree while the step checks it), and detach
  // it, so its late exit is a command_id_mismatch and never reads as the step's outcome. The
  // wrapper also bumps the fencing token (10-contracts §EngineService wrapper).
  if (s.machine_id !== null && s.agent_command_id !== null) {
    st.emit({
      type: 'kill',
      reason: 'gate step started: the worker is done',
      target_command_id: s.agent_command_id,
    });
  }
  s.agent_command_id = null;
  s.agent_process_live = false;
  s.step = {
    kind: p.kind,
    from: p.from,
    outcome: p.outcome,
    to: p.to,
    attachment: p.attachment,
    subject: reviewSubject({
      detail: p.info.detail ?? p.outcome,
      result: p.info.result,
      output: p.info.output,
    }),
    claude_session_id: null,
    nudged: false,
    phase: p.kind === 'transition' ? 'review' : 'checks',
    index: 0,
    head_sha: null,
    transition: p.move?.transition ?? null,
    actor: p.move?.actor ?? null,
    reason: p.move?.reason ?? null,
    conditions: [],
    conditions_deadline: null,
    conditions_poll_ms: null,
    conditions_started_at: null,
    conditions_note: null,
    approvals: null,
    // ADR-0030: pinned for this step; the next attempt reads the session's again.
    repo_checks: s.repo_checks ?? null,
    repo_checks_meta: s.repo_checks_meta ?? null,
    started_at: st.now.toISOString(),
    hold: null,
    held: false,
    restart_retries: 0,
    skipped_checks: [],
    // ADR-0045: the ticket's requirements as they are now; this step's review checks exactly these.
    requirements: requirementTexts(requirementsOfContext(s.context)),
  };
  st.emit({ type: 'state_entered', from: p.from, to: label, visit, ...moveFields(p.record) });
  // ADR-0037 P4: `requires.concurrency` first holds the move (no machine needed to wait).
  const conc = p.kind === 'move' ? gateSpecOf(st.def, s.step)?.concurrency : undefined;
  if (conc !== undefined) {
    s.step.phase = 'held';
    s.step.hold = {
      behind: [],
      since: st.now.toISOString(),
      deadline: deadlineIn(st.now, conc.hold_timeout),
    };
    startHeld(st);
    return;
  }
  if (s.machine_id === null) {
    st.setDeadline(label, null);
    requeue(st);
    return;
  }
  runPhase(st, false);
}

function deadlineIn(now: Date, duration: string): string {
  return new Date(now.getTime() + parseDuration(duration)).toISOString();
}

/**
 * Run the step's current phase from `index`: emit the next check's run_cmd, the reviewer's
 * start_session or the next action's run_action; a phase with nothing (left) to do moves on to the
 * next. All done → enter `to`. `assigning`: a re-claim (`session.assigned`) after a requeue.
 */
function runPhase(st: Step, assigning: boolean): void {
  const s = st.s;
  const r = s.step!;
  const spec = gateSpecOf(st.def, r);
  if (spec === null) {
    failSession(st, 'failed', noGate(r));
    return;
  }
  const label = s.workflow_state!;
  if (r.phase === 'held') {
    // A re-claim while held keeps waiting: the hold needs no machine.
    startHeld(st);
    return;
  }
  for (;;) {
    if (r.phase === 'checks') {
      const check = spec.checks[r.index];
      if (check !== undefined) {
        st.emit({
          type: 'run_cmd',
          state: label,
          cmd: check.cmd,
          cwd: null,
          timeout_ms: parseDuration(check.timeout ?? DEFAULT_CHECK_TIMEOUT),
          // Only committed changes are checked (and pushed): the daemon refuses a dirty tree.
          require_clean: true,
          // Ben, 2026-10-26: every real check runs in a fresh checkout of the one recorded commit
          // (the implicit pin check doesn't: it only records the clean HEAD).
          ...(check === PIN_CHECK
            ? {}
            : {
                checkout: {
                  sha: r.head_sha,
                  setup: spec.setup,
                  last: r.index === spec.checks.length - 1,
                  // R3: the daemon skips the check when no change matches its globs.
                  ...(check.paths !== undefined && check.paths.length > 0
                    ? { paths: check.paths }
                    : {}),
                },
              }),
        });
        // The daemon enforces the check's timeout (`cmd_exit timed_out`), as for command states.
        st.setDeadline(label, null);
        st.setStatus('running');
        return;
      }
      r.phase = 'review';
      r.index = 0;
      continue;
    }
    if (r.phase === 'review') {
      if (spec.review !== null) {
        r.claude_session_id = null;
        r.nudged = false;
        emitReviewer(st, spec, null);
        if (assigning) {
          st.setStatus('assigned');
          st.setDeadline(label, deadlineIn(st.now, REVIEW_TIMEOUT));
        } else {
          st.setDeadline(label, deadlineIn(st.now, REVIEW_TIMEOUT));
          st.setStatus('running');
        }
        return;
      }
      r.phase = 'actions';
      r.index = 0;
      continue;
    }
    if (r.phase === 'actions') {
      const action = spec.actions[r.index];
      if (action === undefined) {
        r.phase = 'conditions';
        r.index = 0;
        continue;
      }
      if (!AVAILABLE_TRANSITION_ACTIONS.includes(action)) {
        // Parsed but refused by the validator until M5 (rule 14): never reached on a valid version.
        stepFail(
          st,
          spec,
          'retries_exhausted',
          `Conductor cannot ${actionLabel(action)} yet, so it did not ${spec.goal}. Retry, skip, or abort?`,
          false,
          'action_failed',
        );
        return;
      }
      if (spec.checks.length > 0 && r.head_sha === null) {
        // The pushed commit must be the checked one; without it, nothing is pushed.
        stepFail(
          st,
          spec,
          'retries_exhausted',
          `Conductor could not tell which commit the checks for "${spec.title}" ran on, so it did not ${actionLabel(action)}. Retry, skip, or abort?`,
          false,
          'action_failed',
        );
        return;
      }
      st.emit(runAction(st, r, action));
      st.setDeadline(label, deadlineIn(st.now, ENTRY_ACTION_TIMEOUT));
      st.setStatus('running');
      return;
    }
    // ADR-0011 conditions (a move's `requires.conditions`; none for older kinds).
    startConditions(st, spec);
    return;
  }
}

/** Every requirement met: enter `to` (an ADR-0009 review's target may still have its own entry). */
function passStep(st: Step): void {
  const r = st.s.step!;
  const label = st.s.workflow_state!;
  leaveStep(st, false);
  if (r.kind === 'move') {
    passMove(st, r, label);
    return;
  }
  const kind = kindForOutcome(r.outcome);
  const raw = onOf(st.def, r.from)?.[r.outcome];
  enter(st, r.to, {
    ...NO_ROUTE,
    kind,
    question: questionFor(r.from, r.outcome, kind, {}),
    attachment: r.attachment,
    auditFrom: label,
    skipEntry: r.kind === 'entry',
    outcome: r.outcome,
    record: {
      cause: 'transition',
      transition: r.outcome,
      reason: null,
      actor: raw !== undefined ? transitionActor(st.def, r.from, r.outcome, raw) : 'system',
    },
    // An entry step (or ADR-0009 review) ran for the transition `r.outcome` out of `r.from`.
    ...notifyFor(r.outcome, raw),
  });
}

/**
 * ADR-0011: a move's requirements are met: enter its target as the transition would have. A
 * `question: true` transition opens the agent's question; a human's text reaches an agent target
 * as an answer in its rendered prompt (the step ended the parked process, so it starts afresh).
 */
function passMove(st: Step, r: GateStep, label: string): void {
  const name = moveName(r);
  const move: MoveRecord = { transition: name, reason: r.reason, actor: r.actor ?? 'agent' };
  const raw = onOf(st.def, r.from)?.[name];
  const t = raw === undefined ? undefined : transitionObject(raw);
  // A question or an ADR-0037 hand-off opens the agent's own text, with its own kind.
  const handoff = t?.handoff === true;
  const question = t?.question === true || handoff;
  const kind = handoff ? 'handoff' : question ? 'agent_question' : kindForOutcome(name);
  const humanText =
    move.actor === 'human' && r.reason !== null && st.def.states[r.to]?.type === 'agent'
      ? { input_request_id: null, answer: r.reason }
      : null;
  enter(st, r.to, {
    ...NO_ROUTE,
    kind,
    question:
      question && t !== undefined
        ? transitionQuestion(name, t, r.reason)
        : questionFor(r.from, name, kind, r.reason !== null ? { detail: r.reason } : {}),
    attachment: r.attachment,
    answer: humanText,
    continuation: false,
    auditFrom: label,
    outcome: name,
    // ADR-0037 P4: a move that was held lands as released from the queue.
    record: r.held ? { ...named(move), cause: 'concurrency_released' } : named(move),
    ...notifyFor(name, raw),
  });
}

/** The `on` map of a state, or undefined (terminal / unknown). */
function onOf(def: WorkflowDefinition, state: string) {
  const s = def.states[state];
  return s === undefined || s.type === 'terminal' ? undefined : s.on;
}

/**
 * The reviewer's start_session. `nudge` null → a fresh reviewer with the full prompt. Otherwise
 * resume the reviewer's OWN conversation with the nudge (or, before its id is known, a fresh one
 * with the full prompt plus the nudge). Never the worker's `claude_session_id`.
 */
function emitReviewer(st: Step, spec: GateSpec, nudge: string | null): void {
  const r = st.s.step!;
  const review = spec.review!;
  const resume = nudge !== null ? r.claude_session_id : null;
  const full = () =>
    renderReviewPrompt({
      from: r.from,
      outcome: r.outcome,
      to: r.to,
      items: review.items,
      ticket: st.s.ticket,
      subject: r.subject,
      ...(r.kind === 'entry' ? { entering: spec.title, commit: r.head_sha } : {}),
      ...(r.kind === 'move' ? { commit: r.head_sha } : {}),
    });
  const prompt = nudge === null ? full() : resume !== null ? nudge : `${full()}\n\n${nudge}`;
  st.emit({
    type: 'start_session',
    state: st.s.workflow_state ?? reviewStateLabel(r.from, r.to),
    prompt,
    tools: [...REVIEW_TOOLS],
    resume_claude_session_id: resume,
    ...(review.model !== undefined ? { model: review.model } : {}),
    review: true,
  });
}

function handleStep(
  st: Step,
  e: Exclude<EngineEvent, { type: 'machine.lost' }>,
): ApplyIgnoreReason | null {
  const s = st.s;
  const r = s.step!;
  const spec = gateSpecOf(st.def, r);
  if (spec === null) {
    failSession(st, 'failed', noGate(r));
    return null;
  }
  switch (e.type) {
    case 'session.assigned':
      // Re-claim after a requeue: run the current phase again (a fresh reviewer, the same check).
      if (s.status !== 'queued') return 'wrong_status';
      s.machine_id = e.machine_id;
      runPhase(st, true);
      return null;
    case 'command.refused':
      switch (e.command_kind) {
        case 'kill':
          return 'kill_refused';
        case 'send_message':
          return 'message_refused';
        case 'start_session':
          if (e.command_id !== s.agent_command_id || s.agent_process_live) {
            return 'command_id_mismatch';
          }
          s.agent_command_id = null;
          s.agent_process_live = false;
          s.machine_id = null;
          // A resumed reviewer's conversation isn't on the claiming machine: forget the
          // reviewer's id (never the worker's `claude_session_id`).
          if (e.reason === NO_CONVERSATION_REASON && r.claude_session_id !== null) {
            const old = r.claude_session_id;
            r.claude_session_id = null;
            conversationReset(st, old);
          }
          if (startFailedTooOften(st, e.reason)) {
            stepFail(
              st,
              spec,
              'retries_exhausted',
              startFailedQuestion(`the reviewer to ${spec.goal}`, e.reason),
              false,
              'retries_exhausted',
            );
            return null;
          }
          requeue(st);
          return null;
        case 'run_cmd': {
          const check = r.phase === 'checks' ? spec.checks[r.index] : undefined;
          if (check === undefined || s.status !== 'running') return 'unexpected_event';
          // The machine could not run it: not the agent's fault, so a human decides.
          stepFail(
            st,
            spec,
            'retries_exhausted',
            `Could not run the check "${check.name}" (\`${check.cmd}\`) to ${spec.goal}: the daemon refused it (${e.reason}). Retry, skip, or abort?`,
            false,
            'check_failed',
          );
          return null;
        }
        case 'run_action': {
          if (r.phase === 'conditions') {
            if (!evaluationInFlight(r) || s.status !== 'waiting_external') {
              return 'unexpected_event';
            }
            conditionsNoAnswer(st, spec, r, CONDITIONS_NO_MACHINE_NOTE);
            return null;
          }
          const action = r.phase === 'actions' ? spec.actions[r.index] : undefined;
          if (action === undefined || s.status !== 'running') return 'unexpected_event';
          stepFail(
            st,
            spec,
            'retries_exhausted',
            `Conductor could not ${actionLabel(action)} to ${spec.goal}: the daemon refused it (${e.reason}). Retry, skip, or abort?`,
            false,
            'action_failed',
          );
          return null;
        }
        default:
          return 'unexpected_event';
      }
    case 'session.started':
      return onStarted(st, e.command_id);
    case 'agent.claude_session_id':
      // The reviewer's conversation, kept apart from the worker's (never resumed into it).
      if (r.phase !== 'review') return 'unexpected_event';
      rememberConversation(st, e.claude_session_id, e.runtime);
      r.claude_session_id = e.claude_session_id;
      return null;
    case 'spend.reported':
      onSpend(st, e.claude_session_id, e.total_usd);
      return null;
    case 'agent.complete_state':
      if (r.phase !== 'review') return 'unexpected_event';
      if (!AGENT_ACTIVE.has(s.status)) return 'wrong_status';
      onVerdict(st, spec, r, e.result);
      return null;
    case 'agent.ask_user':
      if (r.phase !== 'review') return 'unexpected_event';
      if (!AGENT_ACTIVE.has(s.status)) return 'wrong_status';
      reviewNoVerdict(
        st,
        spec,
        r,
        'the reviewer called ask_user instead of reporting a verdict',
        true,
      );
      return null;
    case 'agent.no_outcome':
      // Only ordinary missing outcomes have already had a daemon nudge (U-028).
      if (r.phase !== 'review') return 'unexpected_event';
      if (!AGENT_ACTIVE.has(s.status)) return 'wrong_status';
      if (e.review_failure) {
        const { kind, reason } = e.review_failure;
        const problem =
          kind === 'sandbox'
            ? 'Requirements review sandbox could not start'
            : 'Requirements review complete_state rejected';
        const question = `${problem}: ${reason}. Check the machine configuration before retrying.`;
        const record = engineMove('review_unmet', gateTransition(r), question);
        leaveStep(st, true);
        if (st.def.states[spec.on_unmet.else]?.type === 'human') {
          enter(st, spec.on_unmet.else, {
            ...NO_ROUTE,
            kind: 'retries_exhausted',
            question,
            record,
            skipEntry: true,
          });
        } else toFallbackHuman(st, 'retries_exhausted', question, record);
        return null;
      }
      reviewNoVerdict(st, spec, r, 'the reviewer stopped without reporting a verdict', false);
      return null;
    case 'agent.exited': {
      if (s.agent_command_id === null || e.command_id !== s.agent_command_id) {
        return 'command_id_mismatch';
      }
      s.agent_process_live = false;
      if (r.phase !== 'review' || !AGENT_ACTIVE.has(s.status)) return null;
      reviewNoVerdict(st, spec, r, `the reviewer exited (${exitHow(e)}) without a verdict`, true);
      return null;
    }
    case 'command.exited': {
      const check = r.phase === 'checks' ? spec.checks[r.index] : undefined;
      if (check === undefined) return 'unexpected_event';
      if (s.status !== 'running') return 'wrong_status';
      onCheckExited(st, spec, r, check, e);
      return null;
    }
    case 'action.completed': {
      if (r.phase === 'conditions') {
        // TD-103: the answer isn't matched to its command (e.command_id is ignored), so a late
        // answer from a timed-out visit, or a second evaluation sent by a re-claim, can be taken
        // as this visit's answer.
        if (e.action !== EVALUATE_CONDITIONS || !evaluationInFlight(r)) return 'unexpected_event';
        if (s.status !== 'waiting_external') return 'wrong_status';
        onConditionsResult(st, spec, r, e);
        return null;
      }
      const action = r.phase === 'actions' ? spec.actions[r.index] : undefined;
      if (action === undefined || action !== e.action) return 'unexpected_event';
      if (s.status !== 'running') return 'wrong_status';
      onActionCompleted(st, spec, r, action, e);
      return null;
    }
    case 'watch.fired':
      // A gate step is never a watched state (the watch was disarmed when it started).
      return 'stale_timer';
    case 'timer.fired': {
      const current = s.state_deadline;
      if (
        e.state !== s.workflow_state ||
        current === null ||
        Date.parse(e.deadline) !== Date.parse(current) ||
        s.status === 'queued'
      ) {
        return 'stale_timer';
      }
      if (r.phase === 'held') {
        // The wrapper turns this timer into `concurrency.checked`; one it didn't (no holders
        // known) can only time the hold out, never release it.
        heldTimer(st, spec, r);
        return null;
      }
      if (r.phase === 'conditions') {
        onConditionsTimer(st, spec, r, e.deadline);
        return null;
      }
      if (r.phase === 'review') {
        const question =
          r.kind === 'transition'
            ? `The requirements review for "${r.from}" → "${r.to}" timed out (review timed out after ${REVIEW_TIMEOUT}). Retry, skip, or abort?`
            : `The requirements review to ${spec.goal} timed out (review timed out after ${REVIEW_TIMEOUT}). Retry, skip, or abort?`;
        stepFail(st, spec, 'timeout', question, true, 'timeout');
      } else {
        const action = spec.actions[r.index];
        const what =
          action !== undefined
            ? actionLabel(action)
            : r.kind === 'move'
              ? 'finish the move step'
              : 'finish the entry step';
        stepFail(
          st,
          spec,
          'timeout',
          `Conductor did not ${what} to ${spec.goal} in time (timed out after ${ENTRY_ACTION_TIMEOUT}). Retry, skip, or abort?`,
          true,
          'timeout',
        );
      }
      return null;
    }
    case 'concurrency.checked':
      return onConcurrencyChecked(st, spec, r, e);
    case 'budget.exceeded': {
      const target = st.def.states[st.def.on_budget_exceeded];
      leaveStep(st, target?.type !== 'agent' && target?.type !== 'command');
      return onBudget(st);
    }
    case 'operator.cancel':
      failSession(st, 'cancelled', e.reason ?? 'operator_cancel');
      return null;
    case 'operator.pause':
    case 'operator.resume':
    case 'agent.usage_limited':
    case 'pause.elapsed':
      // `handle` takes these before a step is looked at.
      return 'wrong_status';
    case 'operator.message':
      // A human's message hands the ticket back to the worker (out of an agent state): while the
      // conditions are pending or the move is held (ADR-0027), and while conductor runs the checks
      // or the review, which it stops (ADR-0044). The actions phase refuses it.
      return messageDuringStep(st, r, e.text);
    case 'input.provided':
    case 'human.transition':
    case 'human.fresh_conversation':
    case 'gate.retry':
    case 'human.overrule':
      return 'wrong_status';
    case 'human.requirements':
      // ADR-0045: the reviewer judges the list the step pinned; an edit waits until it is done.
      return r.phase === 'review' ? 'wrong_status' : onRequirements(st, e);
    case 'default.fired':
      // ADR-0041: a gate step is never a human state with an open question.
      return 'stale_timer';
    case 'external.event':
      return conditionsOverride(st, r, e.name, e.data);
  }
}

// ---------------------------------------------------------------- the held phase (ADR-0037 P4)
//
// The first phase of a move whose transition has `requires.concurrency`. Paused like the
// conditions phase (U-059): status `waiting_external`, no worker, no wall time, no machine needed.
// apply cannot see other sessions: it arms `state_deadline` ("check me"), and the EngineService
// wrapper answers that timer with `concurrency.checked {holders}` (the sessions in flight on the
// same key ahead of this one, `holdersOf`). Below `max_in_flight` → the checks; at or above it →
// wait, re-checked every `condition_poll` and at once when a same-repo session leaves a state;
// `hold_timeout` → `on_unmet.else`, kind `timeout`. Silent: a hold opens no request and pushes
// nothing (`hold_changed` is audit only).

/** Wait in the held phase: paused, and checked at the next sweep tick. */
function startHeld(st: Step): void {
  const s = st.s;
  const r = s.step!;
  if (r.hold === null) {
    // A step persisted without its hold record (never written by T7): nothing to wait on.
    releaseHold(st, r);
    return;
  }
  bankWallTime(st, r.from);
  st.setStatus('waiting_external');
  st.setDeadline(s.workflow_state!, st.now.toISOString());
}

/** The wrapper's answer: release, keep holding, or time out. */
function onConcurrencyChecked(
  st: Step,
  spec: GateSpec,
  r: GateStep,
  e: Extract<EngineEvent, { type: 'concurrency.checked' }>,
): ApplyIgnoreReason | null {
  const s = st.s;
  const current = s.state_deadline;
  if (
    r.phase !== 'held' ||
    r.hold === null ||
    spec.concurrency === undefined ||
    e.state !== s.workflow_state ||
    current === null ||
    Date.parse(e.deadline) !== Date.parse(current) ||
    s.status !== 'waiting_external'
  ) {
    return 'stale_timer';
  }
  const verdict = heldVerdict(spec.concurrency, e.holders, st.now, r.hold);
  if (verdict === 'release') {
    releaseHold(st, r);
    return null;
  }
  r.hold = { ...r.hold, behind: e.holders.map((h) => h.ticket_id) };
  if (verdict === 'timeout') {
    holdTimedOut(st, spec, r);
    return null;
  }
  if (!r.held) {
    r.held = true;
    st.emit({
      type: 'hold_changed',
      state: s.workflow_state,
      held: true,
      behind: r.hold.behind,
      since: r.hold.since,
    });
  }
  armHoldPoll(st, spec, r);
  return null;
}

/** A held step's raw `timer.fired`: past the hold's deadline → the timeout; else wait on. */
function heldTimer(st: Step, spec: GateSpec, r: GateStep): void {
  if (r.hold === null || st.now.getTime() >= Date.parse(r.hold.deadline)) {
    holdTimedOut(st, spec, r);
    return;
  }
  armHoldPoll(st, spec, r);
}

/** The next check: `now + condition_poll`, never past the hold's deadline. */
function armHoldPoll(st: Step, spec: GateSpec, r: GateStep): void {
  const until = r.hold?.deadline ?? st.now.toISOString();
  st.setDeadline(
    st.s.workflow_state!,
    pollDeadline(st.now, basePollMs(spec.condition_poll), until),
  );
}

/** Audit the end of a real hold (once): `hold_changed {held: false, cause}`. */
function endHold(st: Step, r: GateStep, cause: HoldEndCause): void {
  if (r.hold !== null && r.held) {
    st.emit({
      type: 'hold_changed',
      state: st.s.workflow_state!,
      held: false,
      behind: r.hold.behind,
      since: r.hold.since,
      cause,
      held_ms: Math.max(0, st.now.getTime() - Date.parse(r.hold.since)),
    });
  }
  r.hold = null;
}

/** Below `max_in_flight`: on to the checks (a requeue first when the session has no machine). */
function releaseHold(st: Step, r: GateStep): void {
  const s = st.s;
  endHold(st, r, 'concurrency_released');
  // The hold was paused time (banked at its start): the checks count from now.
  s.state_entered_at = st.now.toISOString();
  r.phase = 'checks';
  r.index = 0;
  if (s.machine_id === null) {
    requeue(st);
    return;
  }
  runPhase(st, false);
}

/** `hold_timeout` passed while still at `max_in_flight`: `on_unmet.else`, kind `timeout`. */
function holdTimedOut(st: Step, spec: GateSpec, r: GateStep): void {
  const behind = r.hold?.behind ?? [];
  endHold(st, r, 'timeout');
  const who =
    behind.length > 0 ? ` behind ${behind.map((id) => `#${shortTicketId(id)}`).join(', ')}` : '';
  const after = spec.concurrency?.hold_timeout ?? 'the hold timeout';
  stepFail(
    st,
    spec,
    'timeout',
    `Waited ${after}${who} to ${spec.goal}: too many tickets on the same repo were in flight. Retry, skip, or abort?`,
    false,
    'timeout',
  );
}

// ---------------------------------------------------------------- the conditions phase (ADR-0011)
//
// The last phase of a move step (05 §Conditions; conditions.ts holds the pure parts). The session
// is paused (U-059): status `waiting_external`, the worker already ended by the step, no wall time,
// the card in the source column with the checklist (`step.conditions`). One `run_action
// evaluate_conditions` per poll on the session's machine; the timer is the next poll, never past
// `conditions_deadline`. All met → `to`; any failed → `on_unmet.goto` with the evidence (counter
// `move:<from>:<name>`), then `else`; the timeout → `on_unmet.else` (kind `timeout`, U-063).

const EVALUATE_CONDITIONS = 'evaluate_conditions';

/**
 * Start the conditions phase (or, after a re-claim, resume it without resetting its deadline).
 * No enabled condition → pass. Enabled PR conditions without conductor's PR → failed at once.
 */
function startConditions(st: Step, spec: GateSpec): void {
  const s = st.s;
  const r = s.step!;
  if (enabledIndexes(spec.conditions).length === 0) {
    passStep(st);
    return;
  }
  if (r.conditions_deadline === null) {
    // U-059: paused from here. Bank the step's time so far, as `enter` would on leaving it.
    bankWallTime(st, r.from);
    r.conditions = initialStatuses(spec.conditions);
    r.conditions_deadline = deadlineIn(
      st.now,
      spec.condition_timeout ?? FALLBACK_CONDITION_TIMEOUT,
    );
    r.conditions_poll_ms = basePollMs(spec.condition_poll);
    r.conditions_started_at = st.now.toISOString();
    r.conditions_note = null;
    const failed = failWithoutPr(s, spec.conditions, r.conditions, st.now);
    if (failed !== null) {
      // The agent can't create conductor's PR, so retrying would only use up retries: straight
      // to `on_unmet.else` (a human), uncounted (lead decision).
      r.conditions = failed;
      const lines = [
        `Conductor could not check the conditions to ${spec.goal}:`,
        ...failed
          .filter((c) => c.status === 'failed')
          .map((c) => {
            const ev = failedEvidence(c);
            return `- ${ev.item}: ${ev.reason}`;
          }),
        '',
        'Retry, skip, or abort?',
      ];
      stepFail(st, spec, 'retries_exhausted', lines.join('\n'), false, 'condition_unmet');
      return;
    }
  }
  // A step persisted before `conditions_started_at` existed counts from its resume.
  r.conditions_started_at ??= st.now.toISOString();
  st.setStatus('waiting_external');
  evaluateConditions(st, spec, r);
}

/**
 * One evaluation on the session's machine, then the next poll timer. Without a machine nothing is
 * sent; the checklist says so (U-058) and the timeout keeps running.
 */
function evaluateConditions(st: Step, spec: GateSpec, r: GateStep): void {
  const s = st.s;
  const label = s.workflow_state!;
  if (daemonIndexes(spec.conditions).length === 0) {
    // ADR-0037: only engine-side conditions (`age_below`): nothing to send, answer now.
    applyConditionsVerdict(
      st,
      spec,
      r,
      mergeResults(r.conditions, spec.conditions, null, st.now, {
        startedAt: r.conditions_started_at,
        stateEnteredAt: s.state_entered_at,
      }),
    );
    return;
  }
  if (s.machine_id === null) {
    r.conditions_note = CONDITIONS_NO_MACHINE_NOTE;
  } else {
    // TD-104: conditions are re-checked on the session's machine only; ADR-0016 §Execution wants any
    // online machine of the account with the capability (M2: accounts, more than one machine).
    r.conditions = markRunning(r.conditions);
    st.emit({
      type: 'run_action',
      state: label,
      target_state: r.to,
      action: EVALUATE_CONDITIONS,
      idempotency_key: conditionsIdempotencyKey(s.id, label, st.now),
      // ADR-0037 P2: `cmd` conditions use the repo's setup when it has its own checks (ADR-0030).
      args: evaluateConditionsArgs(s, r, spec.conditions, {
        setup:
          r.repo_checks !== null && r.repo_checks !== undefined
            ? (r.repo_checks.setup ?? null)
            : spec.setup,
      }),
      expected_sha: r.head_sha,
    });
  }
  armConditionsPoll(st, spec, r);
}

/** The next poll: `now + conditions_poll_ms`, never past `conditions_deadline`. */
function armConditionsPoll(st: Step, spec: GateSpec, r: GateStep): void {
  const poll = r.conditions_poll_ms ?? basePollMs(spec.condition_poll);
  r.conditions_poll_ms = poll;
  const until = r.conditions_deadline ?? deadlineIn(st.now, FALLBACK_CONDITION_TIMEOUT);
  r.conditions_deadline = until;
  st.setDeadline(st.s.workflow_state!, pollDeadline(st.now, poll, until));
}

/** An evaluation's answer: all met → `to`; any failed → unmet; else pending (backoff). */
function onConditionsResult(
  st: Step,
  spec: GateSpec,
  r: GateStep,
  e: Extract<EngineEvent, { type: 'action.completed' }>,
): void {
  if (e.error !== null) {
    conditionsNoAnswer(st, spec, r, `the last check failed: ${e.error}`);
    return;
  }
  applyConditionsVerdict(
    st,
    spec,
    r,
    mergeResults(r.conditions, spec.conditions, e.result, st.now, {
      startedAt: r.conditions_started_at,
      stateEnteredAt: st.s.state_entered_at,
    }),
  );
}

function applyConditionsVerdict(st: Step, spec: GateSpec, r: GateStep, v: ConditionsVerdict): void {
  if (v.type === 'malformed') {
    conditionsNoAnswer(st, spec, r, `the last check returned an unusable result (${v.why})`);
    return;
  }
  r.conditions = v.statuses;
  r.conditions_note = null;
  if (v.outcome === 'failed') {
    conditionsFailed(st, spec, r);
    return;
  }
  if (v.outcome === 'met') {
    passStep(st);
    return;
  }
  // `pending` and `unsupported`: poll again, doubling after an unchanged answer.
  r.conditions_poll_ms = nextPollMs(
    r.conditions_poll_ms,
    basePollMs(spec.condition_poll),
    v.unchanged,
  );
  armConditionsPoll(st, spec, r);
}

/**
 * The evaluation was refused, errored or unusable: still pending (not a requeue), a note on the
 * checklist, and the next poll (which sends a new evaluation).
 */
function conditionsNoAnswer(st: Step, spec: GateSpec, r: GateStep, note: string): void {
  r.conditions = unmarkRunning(r.conditions);
  r.conditions_note = note;
  armConditionsPoll(st, spec, r);
}

/**
 * The poll timer: past `conditions_deadline` → the timeout. Otherwise a new evaluation, unless
 * the last one is still unanswered (or there is no machine): the dispatcher never refuses a
 * `run_action` to an offline machine (only start_session ack timeouts become `command.refused`),
 * it waits in the outbox until the machine is back, so another one would only pile up. The
 * checklist then says "waiting for a machine" and the timer re-arms.
 */
function onConditionsTimer(st: Step, spec: GateSpec, r: GateStep, deadline: string): void {
  const until = r.conditions_deadline;
  if (until === null || Date.parse(deadline) >= Date.parse(until)) {
    conditionsTimedOut(st, spec, r);
    return;
  }
  if (st.s.machine_id === null || evaluationInFlight(r)) {
    // TD-105: an evaluation the daemon acked but never answered stays `running` until the timeout
    // (no re-send while one is in flight; the dispatcher has no run_action ack timeout).
    r.conditions_note = CONDITIONS_NO_MACHINE_NOTE;
    armConditionsPoll(st, spec, r);
    return;
  }
  evaluateConditions(st, spec, r);
}

/** U-063: the timeout → `on_unmet.else`, kind `timeout`, the checklist as the question. Kills nothing. */
function conditionsTimedOut(st: Step, spec: GateSpec, r: GateStep): void {
  const lines = [
    `The conditions to ${spec.goal} were not all met within ${spec.condition_timeout ?? FALLBACK_CONDITION_TIMEOUT}:`,
    ...checklistLines(unmarkRunning(r.conditions)),
  ];
  if (r.conditions_note !== null) lines.push('', `Note: ${r.conditions_note}.`);
  lines.push('', 'Retry, skip, or abort?');
  stepFail(st, spec, 'timeout', lines.join('\n'), false, 'condition_timeout');
}

/**
 * ADR-0027 / ADR-0044: a human's message during a gate step out of an agent state. The step ends
 * (in the checks or review phase the running check or reviewer is killed; a paused conditions or
 * held phase has nothing running) and the source agent resumes its own conversation with the
 * message as its prompt. Uncounted: each pass back needs a human. The agent finishes the move
 * again, which re-runs the step.
 */
function messageDuringStep(st: Step, r: GateStep, text: string): ApplyIgnoreReason | null {
  const source = st.def.states[r.from];
  if (source?.type !== 'agent') return 'wrong_status';
  let kill: boolean;
  if (r.phase === 'conditions' || r.phase === 'held') {
    // ADR-0027: paused, nothing runs (an evaluation in flight comes back stale).
    if (st.s.status !== 'waiting_external') return 'wrong_status';
    kill = false;
  } else if (r.phase === 'checks' || r.phase === 'review') {
    // ADR-0044: stop the running check (and its fresh checkout) or the reviewer. A requeued step
    // has no machine: `leaveStep` kills nothing then.
    if (!STEP_INTERRUPTIBLE.has(st.s.status)) return 'wrong_status';
    kill = true;
  } else {
    // The actions phase (open_pr) is seconds long and pushes: not interrupted.
    return 'wrong_status';
  }
  const label = st.s.workflow_state!;
  leaveStep(st, kill);
  enter(st, r.from, {
    ...NO_ROUTE,
    answer: { input_request_id: null, answer: text },
    continuation: true,
    auditFrom: label,
    skipEntry: true,
    record: named({ transition: MESSAGE_MOVE, reason: text, actor: 'human' }),
  });
  return null;
}

/** U-063: a condition is false → `on_unmet.goto` with the evidence (counted), then `else`. */
function conditionsFailed(st: Step, spec: GateSpec, r: GateStep): void {
  stepUnmet(st, spec, r, r.conditions.filter((c) => c.status === 'failed').map(failedEvidence));
}

/**
 * An `external.event` while the conditions are pending, out of an event state that awaits it:
 * still taken (a human's `ui.approve` overrides the conditions). The step ends; when the event is
 * the move being checked, its target is entered, else the event is taken as usual.
 */
function conditionsOverride(
  st: Step,
  r: GateStep,
  name: string,
  data: JsonObject | undefined,
): ApplyIgnoreReason | null {
  const source = st.def.states[r.from];
  if (r.phase !== 'conditions' || source?.type !== 'event') return 'unexpected_event';
  if (!source.wait_for.includes(name)) return 'not_awaited';
  const label = st.s.workflow_state!;
  leaveStep(st, false);
  if (name !== moveName(r)) return onExternal(st, name, data);
  if (data !== undefined) {
    st.s.context = {
      ...st.s.context,
      [r.from]: { ...(st.s.context[r.from] ?? {}), event: name, ...data },
    };
  }
  passMove(st, { ...r, reason: `${name} received while the conditions were pending` }, label);
  return null;
}

/** Add the time since `state_entered_at` as if `from` were being left (10 §Wall time), then restart. */
function bankWallTime(st: Step, from: string): void {
  const s = st.s;
  const fromState = st.def.states[from];
  if (
    fromState !== undefined &&
    fromState.type !== 'human' &&
    fromState.type !== 'event' &&
    s.status !== 'queued'
  ) {
    const elapsed = (st.now.getTime() - Date.parse(s.state_entered_at)) / 1000;
    if (elapsed > 0) s.wall_seconds += elapsed;
  }
  s.state_entered_at = st.now.toISOString();
}

/** A check's exit: 0 → the next check (or phase); anything else is unmet with its output tail. */
function onCheckExited(
  st: Step,
  spec: GateSpec,
  r: GateStep,
  check: EntryCheck,
  e: Extract<EngineEvent, { type: 'command.exited' }>,
): void {
  // The fresh checkout's setup failed. The daemon ran it once more on the base branch's tip:
  // failing there too, it is conductor's check config (a human, uncounted); else the branch's.
  if (e.setup_failed === true) {
    if (r.index === 0) r.head_sha = e.head_sha ?? null;
    const how = e.timed_out
      ? 'timed out'
      : e.exit_code === null
        ? 'killed by a signal'
        : `exit code ${e.exit_code}`;
    const msg = setupFailureMessage({
      cmd: e.setup_cmd ?? (spec.setup !== null && spec.setup !== '' ? spec.setup : null),
      source: setupSource({
        repoChecks: r.repo_checks,
        meta: r.repo_checks_meta,
        workflowSetup: definitionSpecOf(st.def, r)?.setup ?? null,
        at: gateAt(st.def, r),
        repo: st.s.ticket.repo,
      }),
      repo: st.s.ticket.repo,
      how,
      check: check.cmd,
      onBase: e.setup_on_base,
      baseRef: e.base_ref,
    });
    if (msg.config) {
      stepConfigFailed(st, spec, r, msg, e.output_tail);
      return;
    }
    stepUnmet(st, spec, r, [
      { item: 'Setup', reason: msg.text, output: e.output_tail, config: true },
    ]);
    return;
  }
  // A dirty worktree: the check did not run. Only committed changes are checked and pushed, and
  // committing is the agent's job, so it is unmet (counted), back to on_unmet.goto.
  if (e.dirty !== undefined && e.dirty.length > 0) {
    stepUnmet(st, spec, r, [
      {
        item: 'Committed work',
        reason:
          'Uncommitted changes in the worktree: commit your work; only committed changes are checked and pushed. `git status --porcelain`:',
        output: e.dirty.join('\n'),
      },
    ]);
    return;
  }
  // No commits ahead of the default branch: nothing to check or to open a PR for. The agent
  // can't fix that by retrying (a no-code spike), so a human decides, up front.
  if (e.no_commits === true) {
    if (r.index === 0) r.head_sha = e.head_sha ?? null;
    stepFail(
      st,
      spec,
      'retries_exhausted',
      `${e.not_run ?? 'The session branch has no commits ahead of the default branch'}. There is nothing to check or to open a pull request for. If this ticket changes no code (a spike or grooming), skip or abort this move; otherwise commit the work and retry. Retry, skip, or abort?`,
      false,
      'check_failed',
    );
    return;
  }
  // The check did not run (no fresh checkout, a missing package manager, …): unmet with the
  // reason, never "killed by a signal" for a command that never started.
  if (e.not_run !== undefined) {
    if (r.index === 0) r.head_sha = e.head_sha ?? null;
    stepUnmet(st, spec, r, [
      { item: check.name, reason: `\`${check.cmd}\` did not run: ${e.not_run}` },
    ]);
    return;
  }
  // The first check records the commit the checks run on; later checks must see the same one.
  const head = e.head_sha ?? null;
  if (r.index === 0) {
    r.head_sha = head;
  } else if (head === null || head !== r.head_sha) {
    // A later check must run on the same, known commit (a null head is never "the same").
    stepUnmet(st, spec, r, [
      {
        item: check.name,
        reason:
          head === null
            ? 'conductor could not tell which commit this check ran on; nothing may change the branch after you finish'
            : `the branch moved while the checks ran (from ${r.head_sha ?? 'unknown'} to ${head}); nothing may change it after you finish`,
      },
    ]);
    return;
  }
  // R3: no change matched the check's `paths`: it counts as passed, and the checklist says so.
  if (e.skipped !== undefined) {
    r.skipped_checks = [...r.skipped_checks, { index: r.index, reason: e.skipped }];
    r.index += 1;
    runPhase(st, false);
    return;
  }
  if (e.exit_code === 0 && !e.timed_out) {
    r.index += 1;
    runPhase(st, false);
    return;
  }
  const detail = e.timed_out
    ? `timed out after ${check.timeout ?? DEFAULT_CHECK_TIMEOUT}`
    : e.exit_code === null
      ? 'killed by a signal'
      : `exit code ${e.exit_code}`;
  stepUnmet(st, spec, r, [
    { item: check.name, reason: `\`${check.cmd}\` failed (${detail})`, output: e.output_tail },
  ]);
}

/** Where a gate is in the workflow, for a setup failure's source. */
function gateAt(def: WorkflowDefinition, r: GateStep): string {
  if (r.kind === 'move') return `"${r.from}" → ${moveName(r)}`;
  if (r.kind === 'entry') return `the entry of "${stateTitle(def, r.to)}"`;
  return `"${r.from}" → "${r.to}"`;
}

/**
 * A setup that fails on the base branch too: conductor's check config, not the branch. Straight to
 * `on_unmet.else` (a human), kind `check_config`, never counted against `on_unmet.retries`; the
 * gate is remembered (`context.__check_config`) so `gate.retry` can run it again once fixed.
 */
function stepConfigFailed(
  st: Step,
  spec: GateSpec,
  r: GateStep,
  msg: { summary: string; text: string },
  output: string,
): void {
  const label = st.s.workflow_state!;
  const gate = {
    kind: r.kind,
    from: r.from,
    outcome: r.outcome,
    to: r.to,
    transition: r.transition,
    actor: r.actor,
    reason: r.reason,
  };
  const question =
    output.trim() === '' ? msg.text : `${msg.text}\n\nLast output of the setup:\n${output}`;
  leaveStep(st, false);
  enter(st, spec.on_unmet.else, {
    ...NO_ROUTE,
    kind: 'check_config',
    question,
    auditFrom: label,
    skipEntry: true,
    record: engineMove('check_failed', gateTransition(r), msg.summary),
  });
  const at = st.s.workflow_state;
  if (at === null || st.s.status !== 'needs_input') return;
  st.s.context = {
    ...st.s.context,
    [CHECK_CONFIG_KEY]: { ...gate, at, visit: st.s.state_visits[at] ?? 0 },
  };
}

/**
 * `gate.retry`: run the gate remembered by `stepConfigFailed` again, from its source state, with
 * the session's current repo checks (enterStep pins them). Only while the session still waits in
 * the very visit of the human state that setup failure opened.
 */
function onGateRetry(st: Step): ApplyIgnoreReason | null {
  const s = st.s;
  const raw = s.context[CHECK_CONFIG_KEY];
  if (s.status !== 'needs_input' || raw === undefined) return 'wrong_status';
  const g = raw as {
    kind?: unknown;
    from?: unknown;
    outcome?: unknown;
    to?: unknown;
    transition?: unknown;
    actor?: unknown;
    reason?: unknown;
    at?: unknown;
    visit?: unknown;
  };
  if (
    g.at !== s.workflow_state ||
    g.visit !== s.state_visits[s.workflow_state ?? ''] ||
    (g.kind !== 'entry' && g.kind !== 'move' && g.kind !== 'transition') ||
    typeof g.from !== 'string' ||
    typeof g.outcome !== 'string' ||
    typeof g.to !== 'string' ||
    st.def.states[g.from] === undefined
  ) {
    return 'wrong_status';
  }
  const rest = { ...s.context };
  delete rest[CHECK_CONFIG_KEY];
  s.context = rest;
  const transition = typeof g.transition === 'string' ? g.transition : null;
  const actor = g.actor === 'agent' || g.actor === 'human' || g.actor === 'system' ? g.actor : null;
  retryGate(
    st,
    {
      kind: g.kind,
      from: g.from,
      outcome: g.outcome,
      to: g.to,
      transition,
      actor,
      reason: typeof g.reason === 'string' ? g.reason : null,
    },
    'retry the checks after a check-config fix',
    engineMove('retry', transition ?? g.outcome, 'checks retried after a check-config fix'),
  );
  return null;
}

/**
 * Run a remembered gate step again from its source state (`gate.retry`, ADR-0043 `$gate`). The
 * step runs on the session's machine, or requeues without one (enterStep).
 */
function retryGate(st: Step, g: TriageGate, detail: string, record: MoveFields): void {
  const transition = g.transition;
  enterStep(st, {
    kind: g.kind,
    from: g.from,
    outcome: g.outcome,
    to: g.to,
    attachment: null,
    info: { detail },
    ...(g.kind === 'move'
      ? {
          move: {
            transition: transition ?? g.outcome,
            actor: g.actor ?? 'human',
            reason: g.reason,
          },
        }
      : {}),
    record,
  });
}

/**
 * An action's result: success → recorded and the next action; failure → else. open_pr's URL is
 * recorded only under `context.__pr` (PR_CONTEXT_KEY), and only a GitHub PR URL; anything else is
 * a failed action.
 */
function onActionCompleted(
  st: Step,
  spec: GateSpec,
  r: GateStep,
  action: TransitionAction,
  e: Extract<EngineEvent, { type: 'action.completed' }>,
): void {
  if (e.error !== null || e.result === null) {
    stepFail(
      st,
      spec,
      'retries_exhausted',
      `Conductor could not ${actionLabel(action)} to ${spec.goal}: ${e.error ?? 'no result'}. Retry, skip, or abort?`,
      false,
      'action_failed',
    );
    return;
  }
  const s = st.s;
  switch (action) {
    case 'open_pr': {
      const url = e.result.pr_url;
      if (!isGithubPrUrl(url)) {
        stepFail(
          st,
          spec,
          'retries_exhausted',
          `Conductor could not ${actionLabel(action)} to ${spec.goal}: it reported no valid pull request URL. Retry, skip, or abort?`,
          false,
          'action_failed',
        );
        return;
      }
      // ADR-0020 §2: the pushed commit, which a QA state reviews (the daemon's, else the checked one
      // when the move enters QA; older moves keep M1b's shape).
      const pushed = GitShaSchema.safeParse(e.result.head_sha);
      const head = pushed.success
        ? pushed.data
        : isQaState(st.def.states[r.to])
          ? r.head_sha
          : null;
      s.context = {
        ...s.context,
        [PR_CONTEXT_KEY]: {
          pr_url: url,
          state: r.to,
          ...(head !== null ? { head_sha: head } : {}),
        },
      };
      break;
    }
  }
  r.index += 1;
  runPhase(st, false);
}

function onVerdict(st: Step, spec: GateSpec, r: GateStep, result: JsonObject): void {
  const items = spec.review!.items;
  const verdict = parseVerdict(result, items);
  if (!verdict.ok) {
    reviewNoVerdict(st, spec, r, `malformed verdict: ${verdict.error}`, true);
    return;
  }
  const label = st.s.workflow_state!;
  // The verdict is kept for the Details panel, keyed by the step's label.
  st.s.context = {
    ...st.s.context,
    [label]: { verdict: verdict.items.map((v) => ({ ...v })) },
  };
  // ADR-0045: tick the ticket's requirements off (met or not) with this review's verdict.
  const reqs = requirementsOfContext(st.s.context);
  if (reqs !== null && r.requirements.length > 0) {
    st.s.context = withRequirements(st.s.context, recordVerdict(reqs, verdict.items, label));
  }
  const unmet = verdict.items
    .filter((v) => !v.met)
    .map((v) => ({ item: v.item, reason: v.reason }));
  if (unmet.length > 0) {
    stepUnmet(st, spec, r, unmet);
    return;
  }
  // All met: the reviewer is done (it ends itself); detach it and go on to the actions.
  st.s.agent_command_id = null;
  st.s.agent_process_live = false;
  r.phase = 'actions';
  r.index = 0;
  runPhase(st, false);
}

/**
 * Unmet (a failed check, unmet review items): back to `on_unmet.goto` with the evidence while the
 * counter allows, else `on_unmet.else` with a question listing what is unmet.
 */
function stepUnmet(st: Step, spec: GateSpec, r: GateStep, unmet: ReviewFeedback['unmet']): void {
  const label = st.s.workflow_state!;
  const feedback: ReviewFeedback = {
    heading: feedbackHeading({ kind: r.kind, from: r.from, to: r.to, title: spec.title }),
    unmet,
    // ADR-0037 P5: a `$instructions.<slug>` ref resolves now, against the pinned definition, and
    // the text is frozen into the feedback, so a later version doesn't change this ticket.
    instruction: resolveInstruction(st.def, spec.on_unmet.instruction) ?? null,
  };
  const key =
    r.kind === 'entry'
      ? entryCounterKey(r.to)
      : r.kind === 'move'
        ? moveCounter(r)
        : reviewCounterKey(r.from, r.outcome);
  const cap = spec.on_unmet.retries;
  const taken = st.s.retry_counters[key] ?? 0;
  if (taken < cap) {
    st.s.retry_counters = { ...st.s.retry_counters, [key]: taken + 1 };
    leaveStep(st, false);
    enter(st, spec.on_unmet.goto, {
      ...NO_ROUTE,
      kind: 'retries_exhausted',
      question: `${renderReviewFeedback(feedback)}\n\nRetry, skip, or abort?`,
      feedback,
      auditFrom: label,
      skipEntry: true,
      record: engineMove(unmetCause(r), gateTransition(r), unmetReason(unmet)),
    });
    return;
  }
  const n = taken + 1;
  const head =
    r.kind === 'transition'
      ? `Requirements for "${r.from}" → "${r.to}" were not met after ${n} review${n === 1 ? '' : 's'} (retry limit ${cap}):`
      : `Requirements to ${spec.goal} were not met after ${n} attempt${n === 1 ? '' : 's'} (retry limit ${cap}):`;
  const lines = [head, ...unmet.map((u) => `- ${u.item}: ${u.reason || '(no reason given)'}`)];
  for (const u of unmet) if (u.output) lines.push('', `Last output of "${u.item}":`, u.output);
  lines.push('', 'Retry, skip, or abort?');
  leaveStep(st, false);
  enter(st, spec.on_unmet.else, {
    ...NO_ROUTE,
    kind: 'retries_exhausted',
    question: lines.join('\n'),
    // A human target ignores it; a triage target (ADR-0043) keeps the unmet items as evidence.
    feedback,
    auditFrom: label,
    skipEntry: true,
    record: engineMove(
      'retries_exhausted',
      gateTransition(r),
      `${unmetReason(unmet)} (retry limit ${cap})`,
    ),
  });
}

function reviewNoVerdict(
  st: Step,
  spec: GateSpec,
  r: GateStep,
  why: string,
  canNudge: boolean,
): void {
  if (canNudge && !r.nudged) {
    r.nudged = true;
    emitReviewer(st, spec, reviewNudge(why, spec.review!.items));
    return;
  }
  const question =
    r.kind === 'transition'
      ? `The requirements review for "${r.from}" → "${r.to}" produced no verdict (${why}). Retry, skip, or abort?`
      : `The requirements review to ${spec.goal} produced no verdict (${why}). Retry, skip, or abort?`;
  stepFail(st, spec, 'retries_exhausted', question, true, 'review_unmet');
}

/** A step that can't finish (timeout, no verdict, a failed or refused action) → `on_unmet.else`. */
function stepFail(
  st: Step,
  spec: GateSpec,
  kind: InputRequestKind,
  question: string,
  kill: boolean,
  cause: MoveCause,
): void {
  const label = st.s.workflow_state!;
  const transition = gateTransition(st.s.step!);
  leaveStep(st, kill);
  enter(st, spec.on_unmet.else, {
    ...NO_ROUTE,
    kind,
    question,
    auditFrom: label,
    skipEntry: true,
    record: engineMove(cause, transition, `${kind}: ${question}`),
  });
}

/** ADR-0037 P7: the transition a gate step ran for (a move's name, else the outcome). */
function gateTransition(r: GateStep): string {
  return r.kind === 'move' ? moveName(r) : r.outcome;
}

/** ADR-0037 P7: why a gate step's requirements were unmet, by the phase that found it. */
function unmetCause(r: GateStep): MoveCause {
  switch (r.phase) {
    case 'review':
      return 'review_unmet';
    case 'conditions':
      return 'condition_unmet';
    case 'actions':
      return 'action_failed';
    default:
      return 'check_failed';
  }
}

/**
 * End the gate step: back in its source state (so `enter` counts the step's wall time and a human
 * target's `return_to` is the source), the reviewer process detached (its late exit is a
 * `command_id_mismatch`), optionally killed (a timed-out reviewer, check or action).
 */
function leaveStep(st: Step, kill: boolean): void {
  const s = st.s;
  const r = s.step!;
  if (kill && s.machine_id !== null && (s.agent_command_id !== null || r.phase !== 'review')) {
    st.emit({
      type: 'kill',
      reason:
        r.kind === 'transition'
          ? 'requirements review ended'
          : r.kind === 'move'
            ? 'move step ended'
            : 'entry step ended',
    });
  }
  // U-059: a started conditions phase is paused time. Its start banked the step's earlier time,
  // so restart the clock: `enter` then adds nothing for the wait.
  if (r.phase === 'conditions' && r.conditions_deadline !== null) {
    s.state_entered_at = st.now.toISOString();
  }
  // ADR-0037 P4: so is a hold (banked when it started); a hold that really held ends here.
  if (r.phase === 'held') {
    endHold(st, r, 'left');
    s.state_entered_at = st.now.toISOString();
  }
  s.workflow_state = r.from;
  st.lastStep = r;
  s.step = null;
  s.agent_command_id = null;
  s.agent_process_live = false;
}

function actionLabel(action: TransitionAction): string {
  switch (action) {
    case 'open_pr':
      return 'open the pull request';
    case 'update_jira':
      return 'update the Jira issue';
    case 'slack_message':
      return 'send the Slack message';
    // TD: M2r-T01 stub so the switch stays exhaustive; M2r-T04 owns these actions.
    case 'inspect_pr':
      return 'inspect the pull request';
    case 'merge_pr':
      return 'merge the pull request';
    case 'close_pr':
      return 'close the pull request';
  }
}

/**
 * The run_action effect (05 §Idempotency: `<session_id>:<state>:<visit>`, the step's visit). An
 * entry keys on its target; a move on its label, since two transitions may share a target.
 */
function runAction(
  st: Step,
  r: GateStep,
  action: TransitionAction,
): Extract<Effect, { type: 'run_action' }> {
  const s = st.s;
  const label = s.workflow_state!;
  const visit = s.state_visits[label] ?? 1;
  return {
    type: 'run_action',
    state: label,
    target_state: r.to,
    action,
    idempotency_key: `${s.id}:${r.kind === 'move' ? label : r.to}:${visit}`,
    args: actionArgs(st, r, action),
    expected_sha: r.head_sha,
  };
}

/** open_pr: title = the ticket title; body = the source state's summary + the ticket ref. */
function actionArgs(st: Step, r: GateStep, action: TransitionAction): JsonObject {
  switch (action) {
    case 'open_pr': {
      const t = st.s.ticket;
      const summary = summaryOf(st.s.context, r.from);
      const ref = t.external_ref ?? `conductor ticket ${t.id}`;
      return {
        title: t.title,
        body: [summary ?? '(no summary)', '', `Ticket: ${ref}`, '', 'Opened by conductor.'].join(
          '\n',
        ),
      };
    }
    case 'update_jira':
    case 'slack_message':
    case 'inspect_pr': // TD: M2r-T01 stub; M2r-T04 builds these args (protocol/actions.ts).
    case 'merge_pr':
    case 'close_pr':
      return {};
  }
}

/** `context.<from>.summary`, else the last `summary` any state reported. */
function summaryOf(context: SessionSnapshot['context'], from: string): string | null {
  const own = context[from]?.summary;
  if (typeof own === 'string' && own.trim() !== '') return own;
  let found: string | null = null;
  for (const [key, value] of Object.entries(context)) {
    if (key.startsWith('__')) continue;
    const s = value.summary;
    if (typeof s === 'string' && s.trim() !== '') found = s;
  }
  return found;
}

// ---------------------------------------------------------------- entering a state

interface EnterOpts {
  /** input_request kind/question if the target is a human state. */
  kind: InputRequestKind;
  question: string;
  /** Questions UX: the agent question's options (only with kind `agent_question`). */
  options?: QuestionOptions;
  /** `attach: output` for an agent target. */
  attachment: PromptAttachment | null;
  /** input.provided: the answer to deliver (send_input or the start_session prompt). */
  answer: PendingAnswer | null;
  /** input.provided back into the live agent of `return_to`: send_input, no new process. */
  sendInput: boolean;
  /**
   * input.provided back into `return_to` (the agent that asked): a resume's prompt is the bare
   * answer. A `goto` into another agent state renders that state's prompt with the answer in it.
   */
  continuation: boolean;
  /** session.assigned: an agent target goes to `assigned`, not `running`. */
  assigning: boolean;
  /** ADR-0009/0010: the unmet requirements that routed to an agent target (`on_unmet.goto`). */
  feedback?: ReviewFeedback | null;
  /** `state_entered.from` when it differs from the state being left (a gate step's label). */
  auditFrom?: string;
  /**
   * ADR-0010: enter the target even if it has `entry` requirements (a passed entry step, and
   * every failure route to a human: fallback, budget, on_unmet).
   */
  skipEntry?: boolean;
  /** The outcome that selected the target (an entry step's `outcome`). */
  outcome?: string;
  /** What the source state reported (an entry step's reviewer subject). */
  info?: OutcomeInfo;
  /**
   * ADR-0011 / ADR-0037 P7: the `state_entered` record: a named transition (`named`), an engine
   * route (`engineMove`), a start or an answer. Required, so every entry says why.
   */
  record: MoveFields;
  /** U-068: no deadline in the target (a lost-machine park: parked time doesn't count). */
  noDeadline?: boolean;
  /**
   * The name of the transition that led here when it has `notify: true` (`notifyFor`): recorded
   * as `state_entered.notify`. Lost when `enter` runs an entry step instead; `passStep` finds it
   * again from the step's source state and outcome.
   */
  notify?: string;
  /** ADR-0041: arm a default answer on the request a human target opens. */
  default?: { recommended: string; after: string; transition: string };
  /** ADR-0041: this entry is the default's delivery: keep `__default_taken` (set after it). */
  keepDefaultTaken?: boolean;
}

/** `{notify: name}` when the transition `name` has `notify: true`, else `{}` (an EnterOpts part). */
function notifyFor(name: string, t: Transition | undefined): { notify?: string } {
  return t !== undefined && typeof t === 'object' && t.notify === true ? { notify: name } : {};
}

/**
 * ADR-0037 P6: `{notify_decision}` for an effect (`{}` in legacy mode). A `once` push is
 * remembered on the snapshot so the transition stays silent for the rest of the ticket.
 */
function decisionFields(
  st: Step,
  decision: NotifyDecision | null,
): { notify_decision?: NotifyDecision } {
  if (decision === null) return {};
  if (decision.mode === 'once' && decision.decision === 'push') {
    const seen = st.s.notified_transitions ?? [];
    if (!seen.includes(decision.via)) st.s.notified_transitions = [...seen, decision.via];
  }
  return { notify_decision: decision };
}

/** The ADR-0011 / ADR-0037 P7 fields of a `state_entered` effect. */
function moveFields(move: MoveFields) {
  return {
    transition: move.transition,
    reason: move.reason,
    actor: move.actor,
    cause: move.cause,
    ...(move.triage !== undefined ? { triage: move.triage } : {}),
  };
}

/** What a `state_entered` records: why the session moved, who moved it, along what, and why. */
interface MoveFields {
  cause: MoveCause;
  transition: string | null;
  reason: string | null;
  actor: MoveActor;
  /** ADR-0043: a triage verdict's move: the failure it judged (the metrics' cause). */
  triage?: { failure_cause: MoveCause; gate_transition: string };
}

/** A named transition someone took (an agent, a human, an event): cause `transition`. */
function named(m: MoveRecord): MoveFields {
  return { cause: 'transition', transition: m.transition, reason: m.reason, actor: m.actor };
}

/** A recorded reason: one line, at most REASON_MAX characters. */
const REASON_MAX = 300;
function clipReason(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= REASON_MAX ? flat : flat.slice(0, REASON_MAX - 1) + '…';
}

/**
 * ADR-0037 P7: a route conductor took on its own, with why: actor `system`, `transition` the
 * gate's (or outcome's) transition name when there is one.
 */
function engineMove(cause: MoveCause, transition: string | null, reason: string): MoveFields {
  return { cause, transition, reason: clipReason(reason), actor: 'system' };
}

/** Outcomes conductor produces itself (a timer, a failed or killed process), not a transition someone named. */
const ENGINE_OUTCOMES: ReadonlySet<string> = new Set(['timeout', 'fail', 'error']);

/**
 * An engine outcome's record (cause `timeout`, or `retry` for a failure: the workflow's fail
 * route), the outcome as its transition and its detail as the reason; else undefined.
 */
function outcomeRecord(outcome: string, info: OutcomeInfo): MoveFields | undefined {
  if (!ENGINE_OUTCOMES.has(outcome)) return undefined;
  return engineMove(outcome === 'timeout' ? 'timeout' : 'retry', outcome, info.detail ?? outcome);
}

/** The unmet requirements, by name, for a recorded reason. */
function unmetReason(unmet: ReviewFeedback['unmet']): string {
  return unmet.map((u) => u.item).join(', ') || 'requirements not met';
}

/** EnterOpts without its record: every `enter` call adds one (ADR-0037 P7). */
const NO_ROUTE: Omit<EnterOpts, 'record'> = {
  kind: 'approval',
  question: '',
  attachment: null,
  answer: null,
  sendInput: false,
  continuation: true,
  assigning: false,
};

/**
 * Transition into `target`: wall time (10-contracts §Wall time), visit counter, `state_entered`,
 * `return_to`, deadline, then the target type's status and command.
 */
function enter(st: Step, target: string, opts: EnterOpts): void {
  const s = st.s;
  const toState = st.def.states[target];
  if (toState === undefined) {
    failSession(st, 'failed', `workflow has no state "${target}"`);
    return;
  }
  const from = s.workflow_state;
  // ADR-0037 P1: leaving a watched state disarms its watch (an entry step disarms it too).
  disarmWatch(st);
  // ADR-0041: any move ends an armed default, and (but for its own delivery) the overrule window.
  if (defaultRuntime(s.context) !== null) s.context = withDefault(s.context, null);
  if (opts.keepDefaultTaken !== true && defaultTakenOf(s.context) !== null) {
    s.context = withDefaultTaken(s.context, null);
  }
  // ADR-0010: an outcome into a state with `entry` requirements runs the entry step first; the
  // session stays in `from` (its column) until every requirement is met.
  if (toState.entry !== undefined && opts.skipEntry !== true && !opts.assigning && from !== null) {
    enterStep(st, {
      kind: 'entry',
      from,
      outcome: opts.outcome ?? 'routed',
      to: target,
      attachment: opts.attachment,
      info: opts.info ?? {},
      record: opts.record,
    });
    return;
  }
  if (isQaState(toState) && !enterQa(st, target)) return;
  updateTriage(st, from, target, toState, opts);
  addWallTime(st);
  // ADR-0037 P6: under a `notify` policy, decide on the real landing (never on a gate step);
  // null = legacy mode, where `opts.notify` (a `notify: true` transition) is all there is.
  const decision = notifyDecision(st.def, s.notified_transitions, {
    ...opts.record,
    from,
  });
  const notify = decisionFields(st, decision);
  const visit = (s.state_visits[target] ?? 0) + 1;
  s.state_visits = { ...s.state_visits, [target]: visit };
  s.workflow_state = target;
  s.return_to = toState.type === 'human' ? from : null;
  // ADR-0037 P1: a broken watch's way back is used up once the ticket reaches a human (or ends).
  if (toState.type === 'human' || toState.type === 'terminal') {
    s.context = withWatchReturn(s.context, null);
  }
  st.emit({
    type: 'state_entered',
    from: opts.auditFrom ?? from,
    to: target,
    visit,
    ...moveFields(opts.record),
    ...(decision !== null ? notify : opts.notify !== undefined ? { notify: opts.notify } : {}),
  });

  // 10-contracts §Pending answer: cleared when apply enters a different state, unless this apply
  // delivers an answer (input.provided). A same-state re-entry keeps it for the re-answer.
  if (from !== target && opts.answer === null) s.pending_answer = null;

  // Agent and command states need a machine. Without one (e.g. an answer routed while the session
  // was requeued) the session waits in the queue; the next session.assigned re-emits.
  const needsMachine = toState.type === 'agent' || toState.type === 'command';
  if (needsMachine && s.machine_id === null) {
    if (toState.type === 'agent') s.pending_answer = opts.answer ?? s.pending_answer;
    else s.pending_answer = null;
    st.setDeadline(target, null);
    requeue(st);
    return;
  }

  st.setDeadline(target, opts.noDeadline === true ? null : deadlineFor(toState, st.now));

  switch (toState.type) {
    case 'agent': {
      if (
        opts.sendInput &&
        opts.answer !== null &&
        opts.answer.input_request_id !== null &&
        !isQaState(toState)
      ) {
        // Live process of return_to: the answer goes to stdin; it stays pending until the agent's
        // next complete_state / ask_user (§Pending answer).
        s.pending_answer = opts.answer;
        st.emit({
          type: 'send_input',
          input_request_id: opts.answer.input_request_id,
          text: opts.answer.answer,
        });
      } else {
        const answer = opts.answer ?? s.pending_answer;
        s.pending_answer = answer;
        st.emit(
          startFor(st, target, toState, {
            attachment: opts.attachment,
            answer: answer?.answer ?? null,
            verbatim: opts.continuation,
            feedback: opts.feedback ?? null,
          }),
        );
      }
      st.setStatus(opts.assigning ? 'assigned' : 'running');
      return;
    }
    case 'command':
      s.pending_answer = null;
      st.emit(runCmd(target, toState));
      st.setStatus('running');
      return;
    case 'connector':
      s.pending_answer = null;
      st.emit(connectorCall(st, target, toState));
      st.setStatus('running');
      return;
    case 'event':
      s.pending_answer = null;
      st.setStatus('waiting_external');
      armWatch(st, target);
      return;
    case 'human': {
      s.pending_answer = null;
      armWatch(st, target);
      const dflt = armDefault(st, target, from, visit, opts.default);
      st.emit({
        type: 'create_input_request',
        kind: opts.kind,
        question: opts.question || `Waiting in "${target}".`,
        return_to: from,
        ...(opts.options !== undefined ? { options: opts.options } : {}),
        // ADR-0037 P6: the landing's decision; the request pushes only when it says so.
        ...(decision !== null ? { notify_decision: decision } : {}),
        ...(dflt !== null ? { default: { answer: dflt.recommended, at: dflt.at } } : {}),
      });
      st.setStatus('needs_input');
      return;
    }
    case 'terminal':
      s.pending_answer = null;
      releaseAgent(st, 'session done');
      st.setStatus('done');
      st.ticket('done');
      return;
  }
}

/**
 * BUG-1: a session that ends must not leave its live agent process behind (a parked ADR-0007
 * process waits on stdin forever). Kill exactly that start_session's process, then detach it. A
 * start not yet `started` needs no kill here: the wrapper fences a terminal session, so its late
 * `started` is stale and the gateway kills it (10-contracts §Orphaned processes rule 6).
 */
function releaseAgent(st: Step, reason: string): void {
  const s = st.s;
  if (s.machine_id !== null && s.agent_command_id !== null && s.agent_process_live) {
    st.emit({ type: 'kill', reason, target_command_id: s.agent_command_id });
  }
  s.agent_command_id = null;
  s.agent_process_live = false;
}

/**
 * 10-contracts §Wall time: add `now - state_entered_at` for the state being left unless it is a
 * parked (`human` / `event`) state or the session waits in the queue (its requeue banked the time
 * before), then restart the clock. A review step is not in `def.states`; its time is added when
 * it is left, after `leaveReview` has put its source state back.
 */
function addWallTime(st: Step): void {
  const s = st.s;
  const from = s.workflow_state;
  const fromState = from === null ? undefined : st.def.states[from];
  if (
    fromState !== undefined &&
    fromState.type !== 'human' &&
    fromState.type !== 'event' &&
    s.status !== 'queued'
  ) {
    const elapsed = (st.now.getTime() - Date.parse(s.state_entered_at)) / 1000;
    if (elapsed > 0) s.wall_seconds += elapsed;
  }
  s.state_entered_at = st.now.toISOString();
}

/**
 * When the state's timeout fires (null = no timer). Command states hand their timeout to the
 * daemon (`run_cmd.timeout_ms` → `cmd_exit timed_out`) instead: `command.exited` carries no
 * run_cmd id, so a timer that left the state could let a late exit land on a later visit.
 * A human state is timed only if it maps `timeout`.
 */
export function deadlineFor(state: WorkflowState, now: Date): string | null {
  if (state.type === 'terminal' || state.type === 'command' || state.timeout === undefined) {
    return null;
  }
  if (state.type === 'human' && state.on?.timeout === undefined) return null;
  return new Date(now.getTime() + parseDuration(state.timeout)).toISOString();
}

/** `retry_counters` key of the consecutive `start_failed` refusals of the current start. */
export const START_FAILED_COUNTER = 'start_failed';
/** A start the daemon fails this many times in a row goes to a human instead of the queue. */
export const MAX_START_FAILURES = 3;

/**
 * A daemon refusal that the same machine will repeat (`start_failed: …`, e.g. `spawn
 * ENAMETOOLONG`) is counted; `MAX_START_FAILURES` in a row → true, the counter reset, and the
 * caller routes to a human instead of requeueing (05 §Invariants: every loop bounded, every
 * failure path ends at a human). Other reasons (`ack_timeout`, `no_conversation`) stay a plain
 * requeue: they clear on their own or are handled by the caller.
 */
function startFailedTooOften(st: Step, reason: string): boolean {
  if (!reason.startsWith('start_failed')) return false;
  const n = (st.s.retry_counters[START_FAILED_COUNTER] ?? 0) + 1;
  if (n < MAX_START_FAILURES) {
    st.s.retry_counters = { ...st.s.retry_counters, [START_FAILED_COUNTER]: n };
    return false;
  }
  clearStartFailed(st);
  return true;
}

function clearStartFailed(st: Step): void {
  const counters = { ...st.s.retry_counters };
  delete counters[START_FAILED_COUNTER];
  st.s.retry_counters = counters;
}

function startFailedQuestion(what: string, reason: string): string {
  return `Could not start ${what}: the machine refused it ${MAX_START_FAILURES} times in a row (${reason}). Retry, skip, or abort?`;
}

/**
 * Back to the queue: the ticket is re-claimable and no timer runs while queued. The wall clock
 * stops (10-contracts §Wall time): the time so far is banked here, and the re-claim restarts it.
 */
function requeue(st: Step): void {
  const s = st.s;
  if (s.status === 'assigned' || s.status === 'running') {
    const name = s.step !== null ? s.step.from : s.workflow_state;
    const state = name === null ? undefined : st.def.states[name];
    if (state !== undefined && state.type !== 'human' && state.type !== 'event') {
      const elapsed = (st.now.getTime() - Date.parse(s.state_entered_at)) / 1000;
      if (elapsed > 0) s.wall_seconds += elapsed;
    }
    s.state_entered_at = st.now.toISOString();
  }
  st.setStatus('queued');
  st.ticket('ready');
  if (st.s.state_deadline !== null && st.stateName !== null) st.setDeadline(st.stateName, null);
}

/**
 * → failed; kill whatever runs on the machine (`kill` false: the caller already decided, e.g. a
 * lost machine). Cancel → ticket `cancelled`, else `failed`.
 */
function failSession(st: Step, ticket: TicketStatus, reason: string, kill = true): void {
  const s = st.s;
  // The session kill (null target) covers the agent process too (BUG-1); then detach it. A lost
  // machine's caller has already decided (its `machine_lost` kill, or none for a revoked one).
  if (kill && s.machine_id !== null) st.emit({ type: 'kill', reason });
  s.agent_command_id = null;
  s.agent_process_live = false;
  if (s.state_deadline !== null && s.workflow_state !== null)
    st.setDeadline(s.workflow_state, null);
  s.pending_answer = null;
  // ADR-0037 P4: a hold that really held ends here (audit).
  if (s.step !== null && s.step.phase === 'held') endHold(st, s.step, 'left');
  s.step = null;
  disarmWatch(st);
  st.setStatus('failed');
  st.ticket(ticket);
}

// ---------------------------------------------------------------- default answers (ADR-0041)
//
// A question whose transition declares `default` and whose agent gave a recommended answer arms
// `context.__default` when it lands in the human state; the request carries `default_at`, the
// sweep's timer. Any move disarms it (`enter`). `default.fired` delivers the answer to
// `return_to` as `input.provided` would, recorded as cause `default_taken`, actor `system`; the
// wrapper closes the request (answered_by `system`) and pushes. Afterwards `human.overrule`
// hands a human's correction to the agent while it is still on that visit.

/** Arm the default for the request `target` is about to open, or null. */
function armDefault(
  st: Step,
  target: string,
  from: string | null,
  visit: number,
  spec: EnterOpts['default'],
): DefaultRuntime | null {
  if (spec === undefined || from === null || st.def.states[from] === undefined) return null;
  const rt: DefaultRuntime = {
    state: target,
    visit,
    return_to: from,
    transition: spec.transition,
    recommended: spec.recommended,
    after: spec.after,
    at: new Date(st.now.getTime() + parseDuration(spec.after)).toISOString(),
  };
  st.s.context = withDefault(st.s.context, rt);
  return rt;
}

/** `default.fired`: deliver the recommended answer, unless the timer is stale. */
function onDefaultFired(
  st: Step,
  e: Extract<EngineEvent, { type: 'default.fired' }>,
): ApplyIgnoreReason | null {
  const s = st.s;
  const rt = defaultRuntime(s.context);
  const name = st.stateName;
  if (
    rt === null ||
    name === null ||
    s.status !== 'needs_input' ||
    st.state?.type !== 'human' ||
    rt.state !== name ||
    rt.visit !== (s.state_visits[name] ?? 0) ||
    Date.parse(rt.at) !== Date.parse(e.deadline) ||
    s.return_to !== rt.return_to
  ) {
    return 'stale_timer';
  }
  const target = rt.return_to;
  const targetState = st.def.states[target];
  if (targetState === undefined) return 'stale_timer';
  const text = defaultAnswerText(rt.recommended, rt.after);
  const earlier = leaveLostPark(
    st,
    targetState.type === 'agent' || targetState.type === 'command',
    targetState.type === 'agent',
  );
  const answer: PendingAnswer = {
    input_request_id: e.input_request_id,
    answer: earlier !== null ? combineLostAnswer(earlier.answer, earlier.machine, text) : text,
  };
  leaveParkedAgent(st, targetState);
  enter(st, target, {
    ...NO_ROUTE,
    kind: 'approval',
    question: `Routed here by conductor's default answer: ${rt.recommended}`,
    answer,
    sendInput: s.agent_process_live,
    continuation: true,
    outcome: 'default_taken',
    info: { detail: `conductor answered for a human: ${rt.recommended}` },
    record: engineMove('default_taken', null, rt.recommended),
    keepDefaultTaken: true,
  });
  const key = defaultCounterKey(target);
  s.retry_counters = { ...s.retry_counters, [key]: (s.retry_counters[key] ?? 0) + 1 };
  s.context = withDefaultTaken(s.context, {
    input_request_id: e.input_request_id,
    state: target,
    visit: s.state_visits[target] ?? 1,
    answer: rt.recommended,
    at: st.now.toISOString(),
  });
  st.emit({
    type: 'default_taken',
    state: rt.state,
    to: target,
    input_request_id: e.input_request_id,
    answer: rt.recommended,
    after: rt.after,
  });
  return null;
}

// ---------------------------------------------------------------- requirements (ADR-0045)

/**
 * An agent's result and the ticket's requirements checklist. A planning state (`plan_template`)
 * sets or replaces the list with `requirements`. Any other agent may only propose a change: with a
 * question (`asking`) a changed list becomes the open proposal a human applies; on any other
 * transition it is ignored, and the attempt is kept so the board can say so.
 */
function noteRequirements(
  st: Step,
  name: string,
  state: AgentState,
  result: JsonObject,
  asking: boolean,
): void {
  const prev = requirementsOfContext(st.s.context);
  if (state.prompt === PLAN_TEMPLATE) {
    const texts = parseRequirementList(result[REQUIREMENTS_RESULT_KEY]);
    if (texts !== null) {
      st.s.context = withRequirements(
        st.s.context,
        setRequirements(prev, texts, { set_by: 'agent', set_in: name }),
      );
    }
    return;
  }
  const texts = proposedOfResult(result);
  if (texts === null || sameList(texts, requirementTexts(prev))) return;
  const base = prev ?? {
    items: [],
    set_by: 'agent' as const,
    set_in: name,
    revision: 0,
    proposed: null,
    ignored: null,
  };
  st.s.context = withRequirements(
    st.s.context,
    asking
      ? { ...base, proposed: { items: texts, from_state: name, revision_of: base.revision } }
      : { ...base, ignored: { items: texts, from_state: name, revision_of: base.revision } },
  );
}

/** `human.requirements`: a human sets the checklist, or applies the agent's proposal (ADR-0045). */
function onRequirements(
  st: Step,
  e: Extract<EngineEvent, { type: 'human.requirements' }>,
): ApplyIgnoreReason | null {
  const prev = requirementsOfContext(st.s.context);
  const texts =
    e.apply_proposal === true ? (prev?.proposed?.items ?? null) : parseRequirementList(e.items);
  if (texts === null) return 'invalid_requirements';
  const next = setRequirements(prev, texts, { set_by: 'human', set_in: e.actor });
  st.s.context = withRequirements(st.s.context, next);
  // A running worker hears about it now; anyone else reads the list in their next prompt.
  if (
    st.s.step === null &&
    st.s.status === 'running' &&
    st.state?.type === 'agent' &&
    st.s.agent_process_live &&
    !isQaState(st.state)
  ) {
    st.emit({
      type: 'send_message',
      text: `A human changed the ticket's requirements.\n\n${renderRequirementsSection(next)}`,
    });
  }
  return null;
}

/** `human.overrule`: hand the correction to the agent the default answered (ADR-0041). */
function onOverrule(
  st: Step,
  e: Extract<EngineEvent, { type: 'human.overrule' }>,
): ApplyIgnoreReason | null {
  const s = st.s;
  const taken = canOverrule(s);
  const text = e.text.trim();
  if (taken === null || taken.input_request_id !== e.input_request_id || text === '') {
    return 'wrong_status';
  }
  const correction = overruleText(taken.answer, text);
  if (s.status === 'running') {
    // ADR-0020 §2: a QA state judges on its own (never the target of an answer anyway).
    if (isQaState(st.state)) return 'wrong_status';
    st.emit({ type: 'send_message', text: correction });
    return null;
  }
  // Queued: the next start delivers the pending answer, now with the correction after it.
  const pending = s.pending_answer;
  s.pending_answer = {
    input_request_id: pending?.input_request_id ?? e.input_request_id,
    answer: pending !== null ? `${pending.answer}\n\n${correction}` : correction,
  };
  return null;
}

// ---------------------------------------------------------------- watch (ADR-0037 P1, T6)
//
// A human or event state keeps checking the conditions its `watch` lists while a ticket waits in
// it (watch.ts holds the pure parts; 05 §Watch). Entering the state arms `watch_deadline` (the
// first check is one poll after entry); leaving it disarms. Each `watch.fired` checks the
// conditions in declared order and stops at the first one not met: engine-only ones (`age_below`)
// here, the rest in one `run_action evaluate_conditions` (`short_circuit`) on the session's
// machine. `failed` takes `on_broken`; anything else (pending, an error, no machine, no answer
// yet) re-arms with a note: the watch never fires on missing evidence. A watch never kills a
// process (human and event states run none).

/** Arm `state`'s watch, if it has one: fresh statuses, the base poll, the first check one poll out. */
function armWatch(st: Step, state: string): void {
  const w = watchOf(st.def, state);
  if (w === undefined) return;
  const s = st.s;
  const rt = freshWatch(state, s.state_visits[state] ?? 1, w, basePollMs(w.poll));
  s.context = withWatch(s.context, rt);
  st.setWatchDeadline(new Date(st.now.getTime() + rt.poll_ms).toISOString());
}

/** Leave the watch: no runtime, no timer (a late answer then finds nothing `running`). */
function disarmWatch(st: Step): void {
  const s = st.s;
  if (watchRuntime(s.context) !== null) s.context = withWatch(s.context, null);
  if (s.watch_deadline != null) st.setWatchDeadline(null);
}

/** Store `rt` and arm the next check, `poll_ms` from now. */
function rearmWatch(st: Step, rt: WatchRuntime): void {
  st.s.context = withWatch(st.s.context, rt);
  st.setWatchDeadline(new Date(st.now.getTime() + rt.poll_ms).toISOString());
}

/** The session is parked in `state` (human: needs_input, event: waiting_external). */
function parkedIn(st: Step, state: string): boolean {
  const def = st.def.states[state];
  if (def?.type === 'human') return st.s.status === 'needs_input';
  if (def?.type === 'event') return st.s.status === 'waiting_external';
  return false;
}

/** Statuses as observed (value and detail per enabled one), to tell an unchanged answer. */
function sameAnswers(a: WatchRuntime['conditions'], b: WatchRuntime['conditions']): boolean {
  return a.every(
    (c, i) =>
      c.checked_at !== null &&
      b[i] !== undefined &&
      c.status === b[i].status &&
      c.value === b[i].value &&
      c.detail === b[i].detail,
  );
}

/** The poll after an answer: back to the base after a change, doubled (capped) when unchanged. */
function nextWatchPoll(w: Watch, rt: WatchRuntime, unchanged: boolean): number {
  return nextPollMs(rt.poll_ms, basePollMs(w.poll), unchanged);
}

/** `watch.fired`: one check of the watch, unless the timer is stale. */
function onWatchTimer(st: Step, state: string, deadline: string): ApplyIgnoreReason | null {
  const s = st.s;
  const current = s.watch_deadline ?? null;
  const rt = watchRuntime(s.context);
  if (
    state !== st.stateName ||
    current === null ||
    Date.parse(deadline) !== Date.parse(current) ||
    rt === null ||
    rt.state !== state ||
    !parkedIn(st, state)
  ) {
    return 'stale_timer';
  }
  const w = watchOf(st.def, state);
  if (w === undefined) {
    // The definition was repinned to one without this watch.
    disarmWatch(st);
    return null;
  }
  // A repinned definition whose conditions differ: start its checklist afresh.
  const live = watchMatches(rt, w) ? rt : freshWatch(state, rt.visit, w, basePollMs(w.poll));
  if (live !== rt) live.escalated = rt.escalated;
  const pre = prefixVerdict(w.conditions, live.conditions, s.state_entered_at, st.now);
  const checked: WatchRuntime = { ...live, conditions: pre.statuses };
  switch (pre.outcome) {
    case 'failed':
      checked.last_checked_at = st.now.toISOString();
      checked.note = null;
      watchBroken(st, w, checked);
      return null;
    case 'pending':
    case 'met': {
      const unchanged = sameAnswers(live.conditions, pre.statuses);
      checked.last_checked_at = st.now.toISOString();
      checked.note = null;
      checked.poll_ms = nextWatchPoll(w, live, unchanged);
      rearmWatch(st, checked);
      return null;
    }
    case 'continue':
      break;
  }
  if (s.machine_id === null || live.conditions.some((c) => c.status === 'running')) {
    // TD-105 applies: an evaluation the daemon never answers stays `running`, and no second one is
    // sent while it is in flight. Without a machine nothing can be checked (TD-104). A check that
    // came due meanwhile (e.g. a merge's nudge) is remembered: the answer re-arms at once.
    rearmWatch(st, {
      ...checked,
      note: CONDITIONS_NO_MACHINE_NOTE,
      recheck: s.machine_id !== null,
    });
    return null;
  }
  st.emit({
    type: 'run_action',
    state,
    target_state: state,
    action: EVALUATE_CONDITIONS,
    idempotency_key: conditionsIdempotencyKey(s.id, state, st.now),
    // ADR-0037 P1: never pinned to a commit (a human pushing to a PR in review isn't a break); a
    // `cmd` runs in a fresh checkout of the PR head, after the repo's setup (ADR-0030).
    args: evaluateConditionsArgs(s, null, w.conditions, {
      setup: s.repo_checks?.setup ?? null,
      short_circuit: true,
    }),
    expected_sha: null,
  });
  rearmWatch(st, { ...checked, conditions: markRunning(checked.conditions), recheck: false });
  return null;
}

/** `action.completed` outside a gate step: a watch's `evaluate_conditions` answer, if one is out. */
function onWatchResult(
  st: Step,
  e: Extract<EngineEvent, { type: 'action.completed' }>,
): ApplyIgnoreReason | null {
  const s = st.s;
  const state = st.stateName;
  const rt = watchRuntime(s.context);
  // TD-103 applies: the answer isn't matched to its command, only to an evaluation in flight here.
  if (
    e.action !== EVALUATE_CONDITIONS ||
    state === null ||
    rt === null ||
    rt.state !== state ||
    !rt.conditions.some((c) => c.status === 'running')
  ) {
    return 'unexpected_event';
  }
  const w = watchOf(st.def, state);
  if (w === undefined || !watchMatches(rt, w)) {
    disarmWatch(st);
    armWatch(st, state);
    return null;
  }
  if (!parkedIn(st, state)) return 'wrong_status';
  if (e.error !== null) return watchNoAnswer(st, `the last check failed: ${e.error}`);
  const v = mergeResults(rt.conditions, w.conditions, e.result, st.now, {
    stateEnteredAt: s.state_entered_at,
  });
  if (v.type === 'malformed') {
    return watchNoAnswer(st, `the last check returned an unusable result (${v.why})`);
  }
  const ordered = inOrderOutcome(w.conditions, v.statuses);
  const checked: WatchRuntime = {
    ...rt,
    conditions: ordered.statuses,
    note: null,
    last_checked_at: st.now.toISOString(),
  };
  if (ordered.outcome === 'failed') {
    watchBroken(st, w, checked);
    return null;
  }
  checked.poll_ms = nextWatchPoll(w, rt, v.unchanged);
  rearmWatch(st, checked);
  if (rt.recheck) recheckNow(st);
  return null;
}

/** A check came due while the last evaluation was out: check again on the next sweep. */
function recheckNow(st: Step): void {
  const rt = watchRuntime(st.s.context);
  if (rt === null) return;
  st.s.context = withWatch(st.s.context, { ...rt, recheck: false });
  st.setWatchDeadline(st.now.toISOString());
}

/**
 * The evaluation came back without an answer (refused, an error, unusable): unchanged statuses,
 * a note, the next check one poll out. Ignored when no watch evaluation is in flight.
 */
function watchNoAnswer(st: Step, note: string): ApplyIgnoreReason | null {
  const rt = watchRuntime(st.s.context);
  if (
    rt === null ||
    rt.state !== st.stateName ||
    !rt.conditions.some((c) => c.status === 'running')
  ) {
    return 'unexpected_event';
  }
  rearmWatch(st, { ...rt, conditions: unmarkRunning(rt.conditions), note });
  if (rt.recheck) recheckNow(st);
  return null;
}

/**
 * A watched condition is false: `on_broken`. The escalate form notifies once per stay and keeps
 * watching. The move form enters `goto` as an engine move (`watch_broken`, counted under
 * `watch:<state>`) with the failed conditions and the instruction as the agent's feedback, then
 * `else` (a human, rule 19) once the retries are used up.
 */
function watchBroken(st: Step, w: Watch, rt: WatchRuntime): void {
  const s = st.s;
  const state = rt.state;
  const evidence = rt.conditions.filter((c) => c.status === 'failed').map(failedEvidence);
  const ob = w.on_broken;
  if (!('goto' in ob)) {
    if (!rt.escalated) {
      st.emit({
        type: 'watch_escalated',
        state,
        visit: rt.visit,
        reason: clipReason(
          `Waiting in ${stateTitle(st.def, state)}: ${evidence
            .map((u) => `${u.item} ${u.reason}`)
            .join('; ')}`,
        ),
        notify_decision: { via: NOTIFY_VIA_WATCH_ESCALATE, mode: 'every', decision: 'push' },
      });
    }
    rearmWatch(st, { ...rt, escalated: true });
    return;
  }
  // A revoked machine's park is Cancel only (10-contracts §Lost machines): keep watching.
  if (isRevokedPark(s)) {
    rearmWatch(st, rt);
    return;
  }
  const key = watchCounterKey(state);
  const taken = s.retry_counters[key] ?? 0;
  const cap = ob.retries;
  const goto = ob.goto;
  const target = st.def.states[goto];
  if (taken < cap && target !== undefined) {
    s.retry_counters = { ...s.retry_counters, [key]: taken + 1 };
    const feedback: ReviewFeedback = {
      heading: watchFeedbackHeading(stateTitle(st.def, state)),
      unmet: evidence,
      // ADR-0037 P5: resolved now against the pinned definition, frozen into the feedback.
      instruction: resolveInstruction(st.def, ob.instruction) ?? null,
    };
    const toAgent = target.type === 'agent';
    leaveLostPark(st, toAgent || target.type === 'command', false);
    leaveParkedAgent(st, target);
    enter(st, goto, {
      ...NO_ROUTE,
      kind: 'retries_exhausted',
      question: `${renderReviewFeedback(feedback)}\n\nRetry, skip, or abort?`,
      feedback,
      // Without a machine `enter` requeues and only a pending answer survives the claim.
      answer:
        toAgent && s.machine_id === null
          ? { input_request_id: null, answer: renderReviewFeedback(feedback) }
          : null,
      skipEntry: true,
      record: engineMove('watch_broken', null, unmetReason(evidence)),
    });
    if (ob.return_to !== undefined && toAgent) {
      const back = ob.return_to === '$self' ? state : ob.return_to;
      if (st.def.states[back] !== undefined) {
        s.return_to = back;
        s.context = withWatchReturn(s.context, { state: back, from_watch: state });
      }
    }
    return;
  }
  const n = taken + 1;
  const lines = [
    `The watch on ${stateTitle(st.def, state)} broke ${n} time${n === 1 ? '' : 's'} (retry limit ${cap}):`,
    ...evidence.map((u) => `- ${u.item}: ${u.reason}`),
    '',
    'Retry, skip, or abort?',
  ];
  const elseTarget = st.def.states[ob.else];
  if (elseTarget === undefined) {
    toFallbackHuman(
      st,
      'retries_exhausted',
      lines.join('\n'),
      engineMove('retries_exhausted', null, `${unmetReason(evidence)} (retry limit ${cap})`),
    );
    return;
  }
  leaveLostPark(st, elseTarget.type === 'agent' || elseTarget.type === 'command', false);
  leaveParkedAgent(st, elseTarget);
  enter(st, ob.else, {
    ...NO_ROUTE,
    kind: 'retries_exhausted',
    question: lines.join('\n'),
    skipEntry: true,
    record: engineMove('retries_exhausted', null, `${unmetReason(evidence)} (retry limit ${cap})`),
  });
}

// ---------------------------------------------------------------- triage (ADR-0043, triage.ts)

/**
 * `context.__triage` on an entry: a failure route (an engine cause) into a triage state writes
 * the evidence (the gate step `leaveStep` just ended, the question a human would have got, the
 * unmet items) and detaches the previous agent. Leaving the triage state and its legs clears it,
 * except into a human state the triage escalated to (its answer comes back to triage).
 */
function updateTriage(
  st: Step,
  from: string | null,
  target: string,
  toState: WorkflowState,
  opts: EnterOpts,
): void {
  const s = st.s;
  const step = st.lastStep;
  st.lastStep = null;
  if (isTriageState(toState)) {
    if (!ENGINE_CAUSES.includes(opts.record.cause)) return;
    s.context = withTriage(
      s.context,
      planTriageEntry({
        step,
        from: from ?? target,
        cause: opts.record.cause,
        transition: opts.record.transition,
        question: opts.question,
        unmet: opts.feedback?.unmet ?? [],
      }),
    );
    if (s.machine_id !== null && s.agent_command_id !== null) {
      st.emit({
        type: 'kill',
        reason: 'triage started: the previous agent is done',
        target_command_id: s.agent_command_id,
      });
    }
    s.agent_command_id = null;
    s.agent_process_live = false;
    return;
  }
  if (triageOf(s.context) !== null && !keepsTriage(st.def, from, target)) {
    s.context = withTriage(s.context, null);
  }
}

/** A triage verdict into a human state (escalate): the agent's reason as the diagnosis, first. */
function triageQuestion(st: Step, from: string, outcome: string, info: OutcomeInfo): string {
  const t = triageOf(st.s.context);
  const head = `Triage diagnosis (${stateTitle(st.def, from)}, "${outcome}"): ${info.detail ?? '(no reason given)'}`;
  if (t === null) return head;
  return `${head}\n\nWhat failed: "${t.transition}" in "${stateTitle(st.def, t.return_to)}" (${t.cause}).\n\n${t.question}`;
}

/**
 * ADR-0043: a verdict naming `$return_to` (back to the failed state, the instruction attached, the
 * worker's own conversation resumed) or `$gate` (the failed gate step again). Counted per verdict
 * and failure under `<from>-><target>:<failed transition>`; past `retries` it takes `else` (a
 * human), never the loop. Without a recorded failure it goes to a human (`fallback`).
 */
function takeTriageRoute(
  st: Step,
  from: string,
  outcome: string,
  t: Transition,
  record: MoveFields,
  info: OutcomeInfo,
): void {
  const goto = transitionGoto(t);
  const obj = transitionObject(t);
  const tri = triageOf(st.s.context);
  const gate = tri?.gate ?? null;
  if (tri === null || (goto === GATE && gate === null)) {
    const q =
      tri === null
        ? `"${stateTitle(st.def, from)}" chose "${outcome}" (${goto}), but conductor has no failure on record to go back to. Retry, skip, or abort?`
        : `"${stateTitle(st.def, from)}" chose "${outcome}" (${goto}), but "${tri.transition}" did not fail in a gate step, so there is nothing to run again.\n\n${tri.question}\n\nRetry, skip, or abort?`;
    toFallbackHuman(st, 'retries_exhausted', q, engineMove('fallback', outcome, q));
    return;
  }
  // Only a triage state's own verdict records the failure it judged (a leg's move is no verdict).
  const triage = isTriageState(st.def.states[from])
    ? { triage: { failure_cause: tri.cause, gate_transition: tri.transition } }
    : {};
  const key = `${from}->${goto}:${tri.transition}`;
  const cap = obj.retries ?? st.def.budget.max_loop_retries;
  const taken = st.s.retry_counters[key] ?? 0;
  if (taken >= cap) {
    const reason = info.detail !== undefined ? ` Its reason: ${info.detail}` : '';
    const q = `"${stateTitle(st.def, from)}" chose "${outcome}" for "${tri.transition}" ${taken} time${taken === 1 ? '' : 's'} already (limit ${cap}).${reason}\n\n${tri.question}\n\nRetry, skip, or abort?`;
    const out: MoveFields = {
      ...engineMove('retries_exhausted', outcome, `${outcome} (retry limit ${cap})`),
      ...triage,
    };
    if (obj.else !== undefined) {
      enter(st, obj.else, { ...NO_ROUTE, kind: 'retries_exhausted', question: q, record: out });
    } else {
      toFallbackHuman(st, 'retries_exhausted', q, out);
    }
    return;
  }
  st.s.retry_counters = { ...st.s.retry_counters, [key]: taken + 1 };
  const move: MoveFields = { ...record, ...triage };
  if (goto === GATE) {
    retryGate(st, gate!, `${outcome}: run "${tri.transition}" again`, move);
    return;
  }
  const instruction = triageInstruction(info.result, info.detail);
  const unmet =
    tri.unmet.length > 0
      ? tri.unmet.map((u) => ({
          item: u.item,
          reason: u.reason,
          ...(u.output !== undefined ? { output: u.output } : {}),
        }))
      : [{ item: tri.transition, reason: tri.cause, output: tri.question }];
  enter(st, tri.return_to, {
    ...NO_ROUTE,
    question: instruction ?? tri.question,
    feedback: {
      heading: `Sent back by ${stateTitle(st.def, from)} after "${tri.transition}" failed:`,
      unmet,
      instruction,
    },
    skipEntry: true,
    record: move,
  });
}

// ---------------------------------------------------------------- the QA state (ADR-0020 §2, qa.ts)

/**
 * Entering a `role: 'qa'` state: no PR (or no recorded commit) → a human, uncounted (false).
 * Otherwise the previous agent is done (kill exactly its process and detach it; the wrapper
 * fences the change, `qaFenceChanged`), `__qa` is written for this round and the nudge resets.
 */
function enterQa(st: Step, target: string): boolean {
  const s = st.s;
  const plan = planQaEntry(st.def, s, target);
  if (!plan.ok) {
    // It lands in a human state, so a parked agent is ended as on any such move (BUG-1).
    releaseAgent(st, 'nothing to QA');
    toFallbackHuman(
      st,
      'agent_question',
      plan.question,
      engineMove('fallback', null, plan.question),
    );
    return false;
  }
  if (s.machine_id !== null && s.agent_command_id !== null) {
    st.emit({
      type: 'kill',
      reason: 'QA started: the previous agent is done',
      target_command_id: s.agent_command_id,
    });
  }
  s.agent_command_id = null;
  s.agent_process_live = false;
  s.context = withQa(s.context, plan.qa);
  const counters = { ...s.retry_counters };
  delete counters[qaNudgeKey(target)];
  s.retry_counters = counters;
  return true;
}

/** A QA result that doesn't parse or match its transition: one nudge, then a human (uncounted). */
function qaNoVerdict(st: Step, name: string, state: QaState, why: string): void {
  const key = qaNudgeKey(name);
  if ((st.s.retry_counters[key] ?? 0) === 0) {
    st.s.retry_counters = { ...st.s.retry_counters, [key]: 1 };
    st.emit(qaStartSession(st.def, st.s, name, state, { answer: null, nudge: qaNudge(why) }));
    return;
  }
  const q = qaNoVerdictQuestion(why);
  toFallbackHuman(st, 'retries_exhausted', q, engineMove('review_unmet', null, q));
}

/** 05 §Counting "Rounds": clear the gate and watch loop counters on a human's answer or move. */
function resetHumanRoundCounters(st: Step): void {
  st.s.retry_counters = withoutHumanRoundCounters(st.s.retry_counters);
}

function resetQaRounds(st: Step, goto: string): void {
  const keys = qaRoundResets(st.def, goto).filter((k) => k in st.s.retry_counters);
  if (keys.length === 0) return;
  const counters = { ...st.s.retry_counters };
  for (const k of keys) delete counters[k];
  st.s.retry_counters = counters;
}

/** The start of agent state `name`: a QA's own (fresh, review, checkout) or the worker's. */
function startFor(
  st: Step,
  name: string,
  state: AgentState,
  p: Parameters<typeof startSession>[3],
): Extract<Effect, { type: 'start_session' }> {
  if (isTriageState(state))
    return triageStartSession(st.def, st.s, name, state, { answer: p.answer });
  return isQaState(state)
    ? qaStartSession(st.def, st.s, name, state, { answer: p.answer })
    : startSession(st, name, state, p);
}

// ---------------------------------------------------------------- command effects

function startSession(
  st: Step,
  name: string,
  state: AgentState,
  p: {
    attachment: PromptAttachment | null;
    answer: string | null;
    verbatim?: boolean;
    feedback?: ReviewFeedback | null;
    /** ADR-0051: a usage-limit restart's hand-off section (fresh conversations only). */
    handoff?: string | null;
  },
): Extract<Effect, { type: 'start_session' }> {
  const resume = st.s.claude_session_id;
  // ADR-0011: one list for the prompt's "How to finish" and the daemon's check of the name.
  const transitions = promptTransitions(st.def, name, ticketKind(st.s));
  const model = st.s.ticket.model ?? state.model;
  // §Pending answer: a resume's prompt is the answer itself. A fresh Claude session (no id yet)
  // has no conversation to resume, and a `goto` into another agent state needs that state's
  // instructions, so both get the full rendered prompt with the answer in it.
  // TD: a re-claim after a refused `goto` start re-emits the bare answer (the snapshot doesn't
  // record that the answer came with a goto).
  const prompt =
    p.answer !== null && resume !== null && p.verbatim !== false
      ? p.answer
      : renderPrompt({
          stateName: name,
          state,
          snapshot: st.s,
          attachment: p.attachment,
          answer: p.answer,
          feedback: p.feedback ?? null,
          sentBack: sentBackFor(st.def, st.s.context, name),
          transitions,
          handoff: p.handoff ?? null,
        });
  return {
    type: 'start_session',
    state: name,
    prompt,
    tools: [...(state.tools ?? [])],
    mcp: resolveMcpPolicy(st.def, state),
    resume_claude_session_id: resume,
    // ADR-0032 amendment: the ticket's model (a schedule's) wins over the state's own.
    ...(model !== undefined ? { model } : {}),
    ...(state.max_turns !== undefined ? { max_turns: state.max_turns } : {}),
    ...(transitions !== null ? { transitions } : {}),
  };
}

function runCmd(
  name: string,
  state: Extract<WorkflowState, { type: 'command' }>,
): Extract<Effect, { type: 'run_cmd' }> {
  return {
    type: 'run_cmd',
    state: name,
    cmd: state.cmd,
    cwd: state.cwd ?? null,
    timeout_ms: state.timeout !== undefined ? parseDuration(state.timeout) : null,
  };
}

/** 05 §Idempotency: `<session_id>:<state>:<visit_n>`. No connector results reach apply in M1. */
function connectorCall(
  st: Step,
  name: string,
  state: Extract<WorkflowState, { type: 'connector' }>,
): Extract<Effect, { type: 'connector_call' }> {
  const actions = state.actions ?? (state.action !== undefined ? [state.action] : []);
  const visit = st.s.state_visits[name] ?? 1;
  return {
    type: 'connector_call',
    state: name,
    actions: actions.length > 0 ? actions : [name],
    args: state.args ?? {},
    idempotency_key: `${st.s.id}:${name}:${visit}`,
  };
}
