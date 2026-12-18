import { randomUUID } from 'node:crypto';
import {
  RETRY_CHECKS,
  apply as sharedApply,
  commandPayloadForEffect,
  eventPayload,
  moveSpecOf,
  notifyBucketKey,
  parseDuration,
  pausedMarkOf,
  sessionBranch,
  usageLimitResumeAt,
  stateTitle,
  toBoardCard,
  transitionTitle,
  type ApplyFn,
  type BoardCard,
  type BoardSseEventDraft,
  type EngineEvent,
  type JsonObject,
  type MachineCommandEffect,
  type SessionSnapshot,
} from '@conductor/shared';
import {
  insertBoardEvents,
  type ApplyEventOptions,
  type ApplyEventResult,
  type BoardBus,
  type EngineService,
  type Queryable,
} from '../contracts.js';
import { withTransaction } from '../db/index.js';
import type { InputRequestRow } from '../db/types.js';
import type { Db } from '../main.js';
import { expireOnApply, readCardPermission, withPermission } from '../permissions/store.js';
import {
  enqueueNeedsInputPush,
  enqueueTransitionPush,
  enqueueWatchEscalatePush,
  enqueueDefaultTakenPush,
} from '../push/enqueue.js';
import {
  defaultTakenPayload,
  defaultTakenTag,
  transitionPayload,
  watchEscalatePayload,
  watchEscalateTag,
} from '../push/payload.js';
import { nudgeSameRepoWatches, nudgesWatches } from './watch-nudge.js';
import { nudgeSameRepoHolds, releasesHolds, withHolders } from './concurrency.js';
import { CardViews, MachineCardFields } from './board-view.js';
import {
  DefinitionCache,
  lockSession,
  readRepoChecksWithMeta,
  readOpenInput,
  readSession,
  readTicket,
  toSnapshot,
  writeSession,
} from './rows.js';
import { repinParked } from './repin.js';
import { storeProposedChecks } from './check-proposals.js';
import { withMessageAttachments, withStartAttachments } from './attachments.js';
import { withSkipPermissions } from './skip-permissions.js';
import { withAgentRuntime } from './agent-runtime.js';
import { withMemoryFeature, withUserMemories } from './memories.js';
import { withPagesFeature } from './pages.js';
import { withRunGateFeature } from './run-gate.js';
import { withTriageFeature } from './triage-feature.js';

/** Session statuses after which apply ignores every event. */
const TERMINAL: ReadonlySet<string> = new Set(['done', 'failed', 'lost']);

// The transactional shell around the pure apply() (M1-T04b; 05 §Execution, 10-contracts
// §EngineService wrapper, §Board events). One transaction:
//   lock session → fencing check → input.provided checks → apply → engine event row →
//   wrapper writes (ids, outbox, input_request, ticket, started columns, token bump) →
//   UPDATE session → board rows (insertBoardEvents, last) → COMMIT → BoardBus.publish.

export interface EngineServiceCoreDeps {
  db: Db;
  boardBus: BoardBus;
  now: () => Date;
  /** The pure FSM step; defaults to the shared export (M1-T04a). */
  apply?: ApplyFn;
  /** Called after a wrapper-owned COMMIT that wrote outbox rows (wakes the dispatcher). */
  onOutboxWritten?: () => void;
  /** UX-15: Web Push is configured; a new input_request enqueues push_needs_input rows. */
  pushEnabled?: boolean;
  /** Called after a wrapper-owned COMMIT that wrote push rows (wakes the push dispatcher). */
  onPushWritten?: () => void;
}

/** BoardCard minus `updated_at` (which moves on every applied event), for change detection. */
function cardKey(card: BoardCard): string {
  return JSON.stringify({ ...card, updated_at: null });
}

export class EngineServiceImpl implements EngineService {
  private readonly defs = new DefinitionCache();
  private readonly applyFn: ApplyFn;

  constructor(private readonly deps: EngineServiceCoreDeps) {
    this.applyFn = deps.apply ?? sharedApply;
  }

  get pushEnabled(): boolean {
    return this.deps.pushEnabled === true;
  }

  pushWritten(): void {
    this.deps.onPushWritten?.();
  }

  async applyEvent(
    sessionId: string,
    event: EngineEvent,
    opts: ApplyEventOptions = {},
  ): Promise<ApplyEventResult> {
    if (opts.tx) {
      const { result } = await this.applyInTx(opts.tx, sessionId, event, opts);
      return result; // caller publishes result.boardEvents after its COMMIT
    }
    const { result, wroteOutbox, wrotePush } = await withTransaction(this.deps.db, (tx) =>
      this.applyInTx(tx, sessionId, event, opts),
    );
    if (result.status === 'applied') {
      for (const ev of result.boardEvents) this.deps.boardBus.publish(ev);
    }
    if (wroteOutbox) this.deps.onOutboxWritten?.();
    if (wrotePush) this.deps.onPushWritten?.();
    return result;
  }

  private async applyInTx(
    tx: Queryable,
    sessionId: string,
    incoming: EngineEvent,
    opts: ApplyEventOptions,
  ): Promise<{ result: ApplyEventResult; wroteOutbox: boolean; wrotePush?: boolean }> {
    const rejected = (reason: Extract<ApplyEventResult, { status: 'rejected' }>['reason']) => ({
      result: { status: 'rejected' as const, reason },
      wroteOutbox: false,
    });

    let event = incoming;
    const locked = await lockSession(tx, sessionId);
    if (!locked) return rejected('unknown_session');
    const { session, ticket } = locked;
    if (opts.fencingToken !== undefined && opts.fencingToken < Number(session.fencing_token)) {
      return rejected('stale_fencing_token');
    }
    let def = await this.defs.get(
      tx,
      session.account_id,
      session.workflow_id,
      session.workflow_version,
    );
    // M2-T34: a human acting on a parked session moves it (and its ticket) to the newest version.
    const repinned = await repinParked(tx, session, def, event);
    if (repinned !== null) {
      await tx.query(
        "INSERT INTO event (session_id, type, payload) VALUES ($1, 'workflow.repinned', $2)",
        [sessionId, JSON.stringify({ from: session.workflow_version, to: repinned })],
      );
      await tx.query('UPDATE session SET workflow_version = $2 WHERE id = $1', [
        sessionId,
        repinned,
      ]);
      await tx.query('UPDATE ticket SET workflow_version = $2, updated_at = now() WHERE id = $1', [
        ticket.id,
        repinned,
      ]);
      session.workflow_version = repinned;
      ticket.workflow_version = repinned;
      def = await this.defs.get(tx, session.account_id, session.workflow_id, repinned);
    }

    let inputRow: InputRequestRow | null = null;
    if (event.type === 'input.provided') {
      const r = await tx.query<InputRequestRow>(
        'SELECT * FROM input_request WHERE id = $1 AND session_id = $2 FOR UPDATE',
        [event.input_request_id, sessionId],
      );
      inputRow = r.rows[0] ?? null;
      if (!inputRow) return rejected('input_request_not_found');
      if (inputRow.answer !== null) return rejected('input_already_answered');
      if (event.goto !== undefined && !(event.goto in def.states)) return rejected('invalid_goto');
    }

    const now = this.deps.now();
    // ADR-0030: the repo's check override; a gate step starting now pins it.
    const repoChecks = await readRepoChecksWithMeta(tx, ticket.account_id, ticket.repo);
    const before = toSnapshot(session, ticket, repoChecks.checks, repoChecks.meta);
    // ADR-0010: the card's column comes from the board's columns and the pinned definition.
    const view = await new CardViews(tx, session.account_id, this.defs).view(
      session.workflow_id,
      session.workflow_version,
    );
    // M2-T16a: alerts and the Queued routing badge, read once for the before and after cards.
    const machineFields = new MachineCardFields(tx);
    const cardBefore = await machineFields.apply(
      withPermission(
        toBoardCard(ticket, session, await readOpenInput(tx, sessionId), view),
        await readCardPermission(tx, sessionId),
      ),
      ticket,
    );
    // ADR-0037 P4: a held move step's timer is its "check me": answer it with the holders,
    // computed here under the repo's lock (the event row records `concurrency.checked`).
    event = await withHolders(tx, event, {
      accountId: ticket.account_id,
      repo: ticket.repo,
      before,
      conc: before.step !== null ? moveSpecOf(def, before.step)?.concurrency : undefined,
    });
    const res = this.applyFn(def, before, event, now);

    const ev = await tx.query<{ id: string }>(
      'INSERT INTO event (session_id, type, payload, fencing_token) VALUES ($1, $2, $3, $4) ' +
        'RETURNING id',
      [
        sessionId,
        event.type,
        JSON.stringify(eventPayload(event, res.ignored)),
        opts.fencingToken ?? null,
      ],
    );
    const eventId = Number(ev.rows[0]!.id);
    if (res.ignored !== null) {
      return {
        result: { status: 'ignored', eventId, reason: res.ignored, snapshot: before },
        wroteOutbox: false,
      };
    }

    // ---- wrapper-owned writes (10-contracts §EngineService wrapper)
    const s1: SessionSnapshot = structuredClone(res.snapshot);
    let token = session.fencing_token;
    // Gate steps (ADR-0009 review, ADR-0010 entry) are fenced: entering, leaving or switching a
    // step bumps the token, so the worker process (between its complete_state and its exit) can
    // never report into the step (e.g. supply the reviewer's verdict), and a finished reviewer
    // can never report into the worker's next visit. Their late events are stale_fencing_token
    // (the gateway kills them); every command of this apply carries the new token.
    const stepFenced =
      (before.step !== null || s1.step !== null) &&
      (before.step === null || s1.step === null || before.workflow_state !== s1.workflow_state);
    // BUG-1: a session that becomes terminal is fenced, so a process still running for it is
    // stale and the heartbeat backstop kills it (10-contracts §Orphaned processes rules 4, 6).
    // M2-T20 owns this fencing list.
    const becameTerminal = !TERMINAL.has(before.status) && TERMINAL.has(s1.status);
    if (
      (event.type === 'command.refused' && event.command_kind === 'start_session') ||
      // A fresh conversation replaces the parked agent: its old process (killed by apply) is
      // stale, so nothing it still sends can reach the new visit (10-contracts §Fresh conversation).
      event.type === 'human.fresh_conversation' ||
      // ADR-0048: a pause kills what ran for the session; nothing it still sends may land.
      ((event.type === 'operator.pause' || event.type === 'agent.usage_limited') &&
        s1.status === 'paused') ||
      // 10-contracts §Fencing (R5): an applied machine.lost fences the lost worker, so the kill
      // row, a re-run gate check and every later command carry the new token, and anything the
      // old process still sends is stale_fencing_token.
      event.type === 'machine.lost' ||
      stepFenced ||
      becameTerminal
    ) {
      const r = await tx.query<{ t: string }>("SELECT nextval('fencing_seq')::text AS t");
      token = r.rows[0]!.t;
    }
    s1.fencing_token = Number(token);
    // ADR-0050: the machine's Claude account is out of its usage window: the claim gives it no
    // work until the window has reset (only ever moved later; a by-hand pause still marks it).
    if (event.type === 'agent.usage_limited' && s1.status === 'paused' && before.machine_id) {
      const until =
        pausedMarkOf(s1.context)?.resume_at ??
        usageLimitResumeAt(now, event.resets_at).toISOString();
      await tx.query(
        'UPDATE machine SET usage_limited_until = GREATEST(COALESCE(usage_limited_until, $2), $2) ' +
          'WHERE id = $1',
        [before.machine_id, until],
      );
    }

    const drafts: BoardSseEventDraft[] = [];
    /** `transition.notified` drafts: written after card.upserted, so the card is current. */
    const notices: BoardSseEventDraft[] = [];
    let wrotePush = false;
    const commands: { effect: MachineCommandEffect; commandId: string }[] = [];
    // ADR-0037 P6: under a workflow `notify` policy, one push per positive decision. A landing
    // that opens an input request pushes the question; otherwise the transition pushes.
    const opensRequest = res.effects.some(
      (e) => e.type === 'create_input_request' && e.notify_decision !== undefined,
    );
    const coalesce = def.notify?.coalesce;
    const pushKey = (state: string): string | undefined =>
      coalesce === undefined
        ? undefined
        : notifyBucketKey(ticket.id, state, now, parseDuration(coalesce) / 1000);
    // ADR-0037 P1: a watch moved the ticket out of the human state it waited in. Nobody answered
    // its question, so close it here (before the landing opens its own, if any).
    if (
      (event.type === 'watch.fired' || event.type === 'action.completed') &&
      before.step === null &&
      before.status === 'needs_input' &&
      s1.workflow_state !== before.workflow_state
    ) {
      const closed = await tx.query<InputRequestRow>(
        "UPDATE input_request SET answer = '[the watch moved the ticket]', answered_by = 'system', " +
          'answered_at = $2 WHERE session_id = $1 AND answer IS NULL RETURNING *',
        [sessionId, now],
      );
      for (const row of closed.rows) {
        drafts.push({
          type: 'input.answered',
          session_id: sessionId,
          input_request_id: row.id,
          answered_by: 'system',
        });
      }
    }
    // ADR-0041: conductor answered on a human's behalf: close the request with its default.
    if (event.type === 'default.fired') {
      const closed = await tx.query<InputRequestRow>(
        "UPDATE input_request SET answer = default_answer, answered_by = 'system', " +
          'answered_at = $3 WHERE id = $2 AND session_id = $1 AND answer IS NULL RETURNING *',
        [sessionId, event.input_request_id, now],
      );
      for (const row of closed.rows) {
        drafts.push({
          type: 'input.answered',
          session_id: sessionId,
          input_request_id: row.id,
          answered_by: 'system',
        });
      }
    }
    // ADR-0041: a human overruled that answer (audit; the correction is the send_message or the
    // pending answer apply wrote).
    if (event.type === 'human.overrule') {
      await tx.query(
        'UPDATE input_request SET overruled_at = $3 WHERE id = $2 AND session_id = $1',
        [sessionId, event.input_request_id, now],
      );
      await tx.query(
        "INSERT INTO event (session_id, type, payload) VALUES ($1, 'question.overruled', $2)",
        [
          sessionId,
          JSON.stringify({
            input_request_id: event.input_request_id,
            text: event.text,
            actor: event.actor,
          }),
        ],
      );
    }
    for (const effect of res.effects) {
      switch (effect.type) {
        case 'start_session': {
          const commandId = randomUUID();
          s1.agent_command_id = commandId;
          s1.agent_process_live = false;
          commands.push({ effect, commandId });
          break;
        }
        case 'send_input':
        case 'send_message':
        case 'run_cmd':
        case 'run_action':
        case 'kill':
          commands.push({ effect, commandId: randomUUID() });
          break;
        case 'connector_call':
          // TD: connectors are not in M1 (10-contracts); the row is written for the record and
          // never dispatched (the dispatcher only sends `machine:` targets).
          await tx.query(
            'INSERT INTO outbox (command_id, target, kind, session_id, payload, idempotency_key) ' +
              "VALUES ($1, $2, 'connector_call', $3, $4, $5)",
            [
              randomUUID(),
              `connector:${effect.actions[0]!.split('.')[0]!}`,
              sessionId,
              JSON.stringify({ state: effect.state, actions: effect.actions, args: effect.args }),
              effect.idempotency_key,
            ],
          );
          break;
        case 'create_input_request': {
          const r = await tx.query<InputRequestRow>(
            'INSERT INTO input_request (id, session_id, kind, question, return_to, created_at, ' +
              'options, notify, default_answer, default_at) ' +
              'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *',
            [
              randomUUID(),
              sessionId,
              effect.kind,
              effect.question,
              effect.return_to,
              now,
              // Questions UX: an agent question's clickable options (jsonb), else NULL.
              effect.options === undefined ? null : JSON.stringify(effect.options),
              // ADR-0037 P6: the decision of the move that opened it (null in legacy mode).
              effect.notify_decision === undefined ? null : JSON.stringify(effect.notify_decision),
              // ADR-0041: the recommended answer and when the sweep delivers it.
              effect.default?.answer ?? null,
              effect.default === undefined ? null : new Date(effect.default.at),
            ],
          );
          const row = r.rows[0]!;
          // UX-15: "needs input" pushes to the account's subscribed users, in this transaction:
          // every request in legacy mode, under a P6 policy only when it decided to push.
          const pushes =
            effect.notify_decision === undefined || effect.notify_decision.decision === 'push';
          if (this.deps.pushEnabled && pushes) {
            const n = await enqueueNeedsInputPush(tx, {
              accountId: ticket.account_id,
              sessionId,
              ticketId: ticket.id,
              ticketTitle: ticket.title,
              // The asking step (the request returns there), else the state it waits in.
              agent: effect.return_to ?? s1.workflow_state,
              inputRequestId: row.id,
              question: row.question,
              now,
              ...(effect.notify_decision !== undefined
                ? { idempotencyKey: pushKey(s1.workflow_state ?? 'needs_input') }
                : {}),
            });
            if (n > 0) wrotePush = true;
          }
          // An agent's proposed repo checks, linked to this ticket and request (never applied here).
          if (event.type === 'agent.ask_user' && event.proposed_checks !== undefined) {
            row.question = await storeProposedChecks(tx, {
              accountId: ticket.account_id,
              ticketId: ticket.id,
              repo: ticket.repo,
              inputRequestId: row.id,
              question: row.question,
              proposed: event.proposed_checks,
            });
          }
          drafts.push({
            type: 'input.requested',
            session_id: sessionId,
            input_request_id: row.id,
            kind: row.kind,
            question: row.question,
            created_at: row.created_at.toISOString(),
            // ADR-0037 P6: the tab skips a silent request's notification, like Web Push.
            ...(effect.notify_decision !== undefined ? { notify: effect.notify_decision } : {}),
          });
          break;
        }
        case 'set_deadline':
          if (effect.state === s1.workflow_state) s1.state_deadline = effect.deadline;
          break;
        case 'state_entered': {
          const entered = await tx.query<{ id: string }>(
            "INSERT INTO event (session_id, type, payload) VALUES ($1, 'state.entered', $2) " +
              'RETURNING id',
            [
              sessionId,
              // ADR-0011: the move's transition, reason and actor when apply set them, and
              // ADR-0037 P7 its cause, always (StateEnteredPayload; the detail panel's `moves`,
              // absent ≡ null).
              JSON.stringify({
                from: effect.from,
                to: effect.to,
                visit: effect.visit,
                ...(effect.transition !== undefined ? { transition: effect.transition } : {}),
                ...(effect.reason !== undefined ? { reason: effect.reason } : {}),
                ...(effect.actor !== undefined ? { actor: effect.actor } : {}),
                cause: effect.cause,
                // ADR-0043: a triage verdict's judged failure (metrics by cause).
                ...(effect.triage !== undefined ? { triage: effect.triage } : {}),
                // ADR-0037 P6: the notify policy's decision (absent in legacy mode).
                ...(effect.notify_decision !== undefined ? { notify: effect.notify_decision } : {}),
              }),
            ],
          );
          // A transition with `notify: true` (05 §Transitions; legacy mode), or a positive P6
          // decision on a landing that opens no request: in-tab and Web Push.
          const notifyName =
            effect.notify ??
            (effect.notify_decision?.decision === 'push' && !opensRequest
              ? effect.notify_decision.via
              : undefined);
          if (notifyName !== undefined && effect.from !== null) {
            const enteredId = Number(entered.rows[0]!.id);
            // A gate step's label isn't a state: name the column the transition left.
            const fromName =
              def.states[effect.from] !== undefined
                ? effect.from
                : (before.step?.from ?? effect.from);
            const notification = transitionPayload({
              ticketId: ticket.id,
              ticketTitle: ticket.title,
              transitionTitle: transitionTitle(
                notifyName,
                def.states[fromName] !== undefined && def.states[fromName].type !== 'terminal'
                  ? def.states[fromName].on?.[notifyName]
                  : undefined,
              ),
              fromTitle: stateTitle(def, fromName),
              toTitle: stateTitle(def, effect.to),
              eventId: enteredId,
            });
            if (this.deps.pushEnabled) {
              // The human.transition event names no user (actor 'ui'), so the person who took a
              // move is notified too; their focused tab skips the in-tab one.
              const n = await enqueueTransitionPush(tx, {
                accountId: ticket.account_id,
                sessionId,
                ticketId: ticket.id,
                eventId: enteredId,
                notification,
                now,
                ...(effect.notify_decision !== undefined
                  ? { idempotencyKey: pushKey(effect.to) }
                  : {}),
              });
              if (n > 0) wrotePush = true;
            }
            notices.push({
              type: 'transition.notified',
              session_id: sessionId,
              ticket_id: ticket.id,
              from: fromName,
              to: effect.to,
              transition: notifyName,
              title: notification.title,
              body: notification.body,
              tag: notification.tag,
            });
          }
          break;
        }
        case 'conversation_reset':
          // Audit only (ConversationResetPayload): a start refused `no_conversation`, or a human's
          // "Start fresh conversation…", made apply forget the Claude conversation; the next start
          // is a fresh one.
          await tx.query(
            "INSERT INTO event (session_id, type, payload) VALUES ($1, 'conversation.reset', $2)",
            [
              sessionId,
              JSON.stringify({
                claude_session_id: effect.claude_session_id,
                reason: effect.reason,
              }),
            ],
          );
          break;
        case 'session_status':
          drafts.push({
            type: 'session.status',
            session_id: sessionId,
            from: effect.from,
            to: effect.to,
            workflow_state: s1.workflow_state,
          });
          break;
        case 'ticket_status':
          await tx.query('UPDATE ticket SET status = $2, updated_at = $3 WHERE id = $1', [
            ticket.id,
            effect.to,
            now,
          ]);
          break;
        case 'hold_changed':
          // ADR-0037 P4: audit only (never a push); Insights' `queued` bucket reads these rows.
          await tx.query('INSERT INTO event (session_id, type, payload) VALUES ($1, $2, $3)', [
            sessionId,
            effect.held ? 'concurrency.held' : 'concurrency.released',
            JSON.stringify({
              state: effect.state,
              behind: effect.behind,
              since: effect.since,
              ...(effect.cause !== undefined ? { cause: effect.cause } : {}),
              ...(effect.held_ms !== undefined ? { held_ms: effect.held_ms } : {}),
            }),
          ]);
          break;
        case 'default_taken': {
          // ADR-0041: audit, and always a push (an answer nobody gave must be visible), once per
          // request (the tag is the idempotency key).
          await tx.query(
            "INSERT INTO event (session_id, type, payload) VALUES ($1, 'question.default_taken', $2)",
            [
              sessionId,
              JSON.stringify({
                input_request_id: effect.input_request_id,
                state: effect.state,
                to: effect.to,
                answer: effect.answer,
                after: effect.after,
              }),
            ],
          );
          const tag = defaultTakenTag(effect.input_request_id);
          const notification = defaultTakenPayload({
            ticketId: ticket.id,
            ticketTitle: ticket.title,
            after: effect.after,
            answer: effect.answer,
            tag,
          });
          if (this.deps.pushEnabled) {
            const n = await enqueueDefaultTakenPush(tx, {
              accountId: ticket.account_id,
              sessionId,
              ticketId: ticket.id,
              notification,
              idempotencyKey: tag,
              now,
            });
            if (n > 0) wrotePush = true;
          }
          notices.push({
            type: 'transition.notified',
            session_id: sessionId,
            ticket_id: ticket.id,
            from: effect.state,
            to: effect.to,
            transition: 'default_taken',
            title: notification.title,
            body: notification.body,
            tag: notification.tag,
          });
          break;
        }
        case 'watch_escalated': {
          // ADR-0037 P1 / P6: a watch's `notify: escalate` always pushes (the user asked for it),
          // in legacy mode too; once per stay (the tag is the idempotency key).
          await tx.query(
            "INSERT INTO event (session_id, type, payload) VALUES ($1, 'watch.escalated', $2)",
            [
              sessionId,
              JSON.stringify({
                state: effect.state,
                visit: effect.visit,
                reason: effect.reason,
                notify: effect.notify_decision,
              }),
            ],
          );
          const tag = watchEscalateTag(sessionId, effect.state, effect.visit);
          const notification = watchEscalatePayload({
            ticketId: ticket.id,
            ticketTitle: ticket.title,
            stateTitle: stateTitle(def, effect.state),
            reason: effect.reason,
            tag,
          });
          if (this.deps.pushEnabled) {
            const n = await enqueueWatchEscalatePush(tx, {
              accountId: ticket.account_id,
              sessionId,
              ticketId: ticket.id,
              notification,
              idempotencyKey: tag,
              now,
            });
            if (n > 0) wrotePush = true;
          }
          notices.push({
            type: 'transition.notified',
            session_id: sessionId,
            ticket_id: ticket.id,
            from: effect.state,
            to: effect.state,
            transition: effect.notify_decision.via,
            title: notification.title,
            body: notification.body,
            tag: notification.tag,
          });
          break;
        }
      }
    }

    if (event.type === 'session.started') {
      const { base, count } = event.port_range;
      await tx.query(
        'UPDATE session SET worktree_path = $2, branch = $3, ' +
          "port_range = int4range($4, $5, '[)') WHERE id = $1",
        [sessionId, event.worktree_path, event.branch, base, base + count],
      );
    }
    if (event.type === 'input.provided' && inputRow) {
      await tx.query(
        'UPDATE input_request SET answer = $2, answered_by = $3, answered_at = $4 WHERE id = $1',
        [inputRow.id, event.answer, opts.actor ?? null, now],
      );
      drafts.push({
        type: 'input.answered',
        session_id: sessionId,
        input_request_id: inputRow.id,
        answered_by: opts.actor ?? null,
      });
    }
    // ADR-0011: a human transition taken from a human state answers its open input_request
    // (answer = the text, else "[<name>]"; answered_by = the event's actor), like input.provided.
    // "Start fresh conversation…" answers it the same way (answer = the text).
    if (
      event.type === 'human.transition' ||
      event.type === 'human.fresh_conversation' ||
      event.type === 'gate.retry'
    ) {
      const answerText =
        event.type === 'human.transition'
          ? (event.text ?? `[${event.name}]`)
          : event.type === 'gate.retry'
            ? `[${RETRY_CHECKS}]`
            : event.text;
      const r = await tx.query<InputRequestRow>(
        'UPDATE input_request SET answer = $2, answered_by = $3, answered_at = $4 ' +
          'WHERE session_id = $1 AND answer IS NULL RETURNING *',
        [sessionId, answerText, event.actor, now],
      );
      for (const row of r.rows) {
        drafts.push({
          type: 'input.answered',
          session_id: sessionId,
          input_request_id: row.id,
          answered_by: event.actor,
        });
      }
    }

    await writeSession(tx, s1, token, now);
    // ADR-0037 P1 (Q1): a merge or a push on this repo: check the repo's other watched tickets now.
    if (nudgesWatches(event, before, s1)) {
      await nudgeSameRepoWatches(tx, {
        accountId: ticket.account_id,
        repo: ticket.repo,
        exceptSessionId: sessionId,
        now,
      });
    }
    // ADR-0037 P4: a session on this repo left a state (merged, sent back, cancelled…): re-check
    // the repo's held moves at the next sweep tick.
    if (nudgesWatches(event, before, s1) || releasesHolds(before, s1)) {
      await nudgeSameRepoHolds(tx, {
        accountId: ticket.account_id,
        repo: ticket.repo,
        exceptSessionId: sessionId,
        now,
      });
    }
    // ADR-0023: a session that no longer holds its agent process expires its pending permission
    // requests here, so the card never shows a prompt nobody can answer (10-contracts §Permission
    // prompts, Expiry).
    await expireOnApply(tx, sessionId, event.type, before, s1, now);

    // Outbox rows after the session row is final: the payload sees the post-apply snapshot (and
    // the started branch), the row carries the post-apply token (10-contracts §Effect → WS).
    const branch =
      event.type === 'session.started'
        ? event.branch
        : (session.branch ?? sessionBranch(ticket, sessionId));
    // The start_session prompt is apply's, rendered by shared `renderPrompt` (U-040: the one
    // renderer); the wrapper never re-renders it.
    for (const { effect, commandId } of commands) {
      const cmd = commandPayloadForEffect(effect, {
        command_id: commandId,
        snapshot: s1,
        branch,
      });
      // ADR-0010: an entry action carries its idempotency key (session + state + visit).
      const idem = effect.type === 'run_action' ? effect.idempotency_key : null;
      // 06 §Attachments: the ticket's files (or a note, for a daemon that can't fetch them).
      // ADR-0038: no `pages` tool for a daemon without publish_page (a note instead).
      // ADR-0039: skip permissions (a working agent on a daemon that honours it).
      // R4: a note instead of `run_gate` for a daemon without it.
      // ADR-0047: no `memory` tool for a daemon without save_memory (a note instead), then the
      // account's saved memories, for every agent session.
      // ADR-0051: the agent runtime (Codex only for a daemon that has it).
      const payload =
        cmd.kind === 'start_session'
          ? await withAgentRuntime(
              tx,
              await withUserMemories(
                tx,
                await withMemoryFeature(
                  tx,
                  await withSkipPermissions(
                    tx,
                    await withRunGateFeature(
                      tx,
                      await withPagesFeature(
                        tx,
                        // ADR-0043: `review` for a triage on a daemon without the `triage` alias.
                        await withTriageFeature(
                          tx,
                          await withStartAttachments(
                            tx,
                            cmd.payload as JsonObject,
                            ticket.id,
                            cmd.target,
                          ),
                          cmd.target,
                        ),
                        cmd.target,
                      ),
                      cmd.target,
                    ),
                    ticket.id,
                    cmd.target,
                  ),
                  cmd.target,
                ),
                ticket.account_id,
              ),
              ticket.id,
              cmd.target,
              s1.context,
              now,
            )
          : // 06 §Attachments (chat): the files the human sent with the message or answer.
            (cmd.kind === 'send_message' || cmd.kind === 'send_input') &&
              (event.type === 'operator.message' || event.type === 'input.provided') &&
              event.attachment_ids !== undefined
            ? await withMessageAttachments(
                tx,
                cmd.payload as JsonObject,
                ticket.id,
                event.attachment_ids,
                cmd.target,
              )
            : cmd.payload;
      await tx.query(
        'INSERT INTO outbox (command_id, target, kind, session_id, payload, fencing_token, ' +
          'next_attempt_at, created_at, idempotency_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)',
        [commandId, cmd.target, cmd.kind, sessionId, JSON.stringify(payload), token, now, idem],
      );
    }

    // card.upserted last, if any card field changed.
    const ticketAfter = await readTicket(tx, ticket.id);
    const cardAfter = await machineFields.apply(
      withPermission(
        toBoardCard(
          ticketAfter,
          await readSession(tx, sessionId),
          await readOpenInput(tx, sessionId),
          view,
        ),
        await readCardPermission(tx, sessionId),
      ),
      ticketAfter,
    );
    // ADR-0010: card.moved when the card's column (a state, or Queued / Done) changed.
    if (cardAfter.column !== cardBefore.column) {
      drafts.push({
        type: 'card.moved',
        session_id: sessionId,
        ticket_id: ticket.id,
        from: cardBefore.column,
        to: cardAfter.column,
      });
    }
    if (cardKey(cardAfter) !== cardKey(cardBefore)) {
      drafts.push({
        type: 'card.upserted',
        session_id: sessionId,
        ticket_id: ticket.id,
        card: cardAfter,
      });
    }
    drafts.push(...notices);
    const boardEvents = await insertBoardEvents(tx, drafts);

    return {
      result: { status: 'applied', eventId, snapshot: s1, effects: res.effects, boardEvents },
      wroteOutbox: commands.length > 0,
      wrotePush,
    };
  }
}
