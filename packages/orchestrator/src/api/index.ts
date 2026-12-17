import {
  API_PATHS,
  BOARD_COLUMN_PAGE_MAX,
  BOARD_TERMINAL_PAGE_SIZE,
  decodeBoardCursor,
  AdoptDefaultWorkflowRequestSchema,
  AnswerInputRequestSchema,
  ATTACHMENTS_ONLY_TEXT,
  CONDUCTOR_WORKFLOW_ID,
  ApproveProposalRequestSchema,
  ApproveSessionRequestSchema,
  CancelSessionRequestSchema,
  CancelTicketRequestSchema,
  PauseTicketRequestSchema,
  CreateTicketRequestSchema,
  DismissProposalRequestSchema,
  FreshConversationRequestSchema,
  OverruleDefaultRequestSchema,
  SetRequirementsRequestSchema,
  ReopenSessionRequestSchema,
  ReorderQueueRequestSchema,
  ReopenTicketRequestSchema,
  SaveWorkflowRequestSchema,
  SendMessageRequestSchema,
  TransitionSessionRequestSchema,
  UpdateTicketRequestSchema,
  TicketSearchQuerySchema,
  type TicketSearchResponse,
  UuidSchema,
  httpForApplyResult,
  type EngineEvent,
  type EngineRoute,
  type OkResponse,
  type QueueOrderResponse,
  type ReopenSessionResponse,
  type TranscriptResponse,
  RETRY_CHECKS,
} from '@conductor/shared';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { DEFAULT_AUTH, type AuthConfig } from '../auth/config.js';
import { authHook } from '../auth/middleware.js';
import { argon2Hasher, type PasswordHasher } from '../auth/password.js';
import { registerAuthRoutes } from '../auth/routes.js';
import { registerMcpRoutes } from '../mcp/endpoint.js';
import { registerOAuthRoutes } from '../oauth/routes.js';
import { registerRateLimit } from '../auth/throttle.js';
import type { ApplyEventOptions } from '../contracts.js';
import { reopenSession } from '../engine/reopen.js';
import type { MachineSockets } from '../gateway/revoke.js';
import type { PushConfig } from '../push/config.js';
import type { PushSender } from '../push/sender.js';
import { conductorDefaultAvailable } from '../engine/seed.js';
import type { CreateApi } from '../main.js';
import { parseLastEventId, serveBoardStream } from '../stream/board.js';
import { serveOutputStream } from '../stream/output.js';
import { SseHub } from '../stream/sse.js';
import { parseBody, pathString, sendError } from './errors.js';
import { adoptDefaultWorkflow, defaultComparison, saveWorkflowDefinition } from './workflows.js';
import { registerMachineRoutes } from './machines.js';
import {
  overruleDefault,
  provideAnswer,
  sendOperatorMessage,
  type ChatAttachments,
} from './messages.js';

import { registerPermissionRoutes } from './permissions.js';
import { registerPushRoutes } from './push.js';
import { listWorkflows, loadBoard, loadBoardColumnPage, loadWorkflowDetail } from './queries.js';
import { registerRepoChecksRoutes } from './repo-checks.js';
import { registerChangeProposalRoutes } from './change-proposals.js';
import { registerInsightsRoutes } from './insights.js';
import { registerScheduleRoutes } from './schedules.js';
import { registerRepoRoutes } from './repos.js';
import { httpSecurityFromEnv, securityHookFor, type HttpSecurityOptions } from './security.js';
import { loadSessionDetail, sessionInAccount } from './sessions.js';
import { approveProposal, dismissProposal } from './proposals.js';
import { reorderQueue, resetQueueOrder } from './queue-order.js';
import { createTicket, loadTicketDetail, updateTicket } from './tickets.js';
import { searchTickets, toSearchResult } from './ticket-search.js';
import { registerTeamRoutes } from './team.js';
import {
  cancelTicket,
  moveTicket,
  pauseTicket,
  reopenTicket,
  resumeTicket,
} from './ticket-lifecycle.js';
import { AttachmentLinkError, chatEchoText, registerAttachmentRoutes } from './attachments.js';
import { registerMemoryRoutes } from './memories.js';
import { registerPageRoutes } from './pages.js';
import { registerRunGateRoutes } from './run-gate.js';
import { registerSessionBranchRoutes } from './session-branch.js';
import { registerGithubWebhookRoutes } from './github-webhook.js';
import type { Mailer } from '../mail/resend.js';

// M1-T08: REST + SSE for the UI (03 §UI ↔ orchestrator), as the `CreateApi` factory (main.ts).

/** 06 §Attachments (chat): the request's uploads, from its account; undefined when none. */
function chatAttachments(
  req: FastifyRequest,
  ids: readonly string[] | undefined,
): ChatAttachments | undefined {
  if (!ids || ids.length === 0) return undefined;
  return { accountId: req.auth!.scope.account_id, ids };
}

/** Recorded as `input_request.answered_by` for answers from the web UI (no auth in M1, 09). */
export const UI_ACTOR = 'ui';

const OK: OkResponse = { ok: true };

type IdParams = { Params: { id: string } };

export {
  HttpGuard,
  SECURITY_HEADERS,
  hostedSecurityHook,
  httpSecurityFromEnv,
  securityHook,
  securityHookFor,
  type HttpSecurityOptions,
} from './security.js';

export interface ApiOptions {
  /** Host / Origin allow-lists (M1-T14). Default: httpSecurityFromEnv(process.env). */
  security?: HttpSecurityOptions;
  /** M2-T08: `local` (default) or `password` (ADR-0017 §Modes); from parseServerConfig. */
  auth?: AuthConfig;
  /** M2-T08: Fastify `trustProxy`, exactly this peer address (CONDUCTOR_TRUSTED_PROXY). */
  trustedProxy?: string | null;
  /** Clock for session expiry and login lockout (tests). */
  now?: () => Date;
  /** Password hashing (tests wrap it). Default argon2id. */
  hasher?: PasswordHasher;
  /** M2-T17: closes a revoked machine's daemon sockets (the gateway). Default: none open. */
  sockets?: MachineSockets;
  /**
   * M2-T17: the origin the install command downloads from. Default: the public URL in
   * `password` mode; in `local` mode the request's Host (the security hook allowed it).
   */
  installUrl?: string;
  /** M2-T17: the daemon version served (`servedVersion(build)`); null = none, never outdated. */
  servedVersion?: string | null;
  /** UX-15: Web Push (also a CreateApi dep); null = the /api/push/* routes answer push_disabled. */
  push?: PushConfig | null;
  /** UX-15: the push sender for POST /api/push/test (default: web-push with `push`). */
  pushSender?: PushSender;
  /** ADR-0046: emails invites (also a CreateApi dep); null = mail off. */
  mailer?: Mailer | null;
}

const NO_SOCKETS: MachineSockets = { disconnectMachine: () => undefined };

type ApiDeps = Parameters<CreateApi>[0] & ApiOptions;

export const createApi = (({
  db,
  engine,
  boardBus,
  outputBus,
  transcripts,
  security,
  auth = DEFAULT_AUTH,
  trustedProxy = null,
  now = () => new Date(),
  hasher = argon2Hasher,
  sockets = NO_SOCKETS,
  installUrl,
  servedVersion = null,
  machineTransport,
  push = null,
  pushSender,
  mailer = null,
}: ApiDeps) => {
  const app = Fastify({ logger: false, trustProxy: trustedProxy ?? false });
  // M1-T14 / M2-T08: Host / Origin / content-type guard before routing (09), then who is asking.
  app.addHook('onRequest', securityHookFor(auth, security ?? httpSecurityFromEnv()));
  app.decorateRequest('auth', null);
  app.addHook('onRequest', authHook({ db, auth, now }));
  registerRateLimit(app);
  void app.register(registerAuthRoutes, { db, auth, hasher, now, sockets, mailer });
  void app.register(registerMachineRoutes, {
    db,
    sockets,
    installUrl: (req) =>
      installUrl ??
      (auth.mode === 'password' ? auth.publicUrl.origin : `http://${req.headers.host ?? ''}`),
    servedVersion,
  });
  const hub = new SseHub();
  const logError = (err: unknown) => app.log.error(err);
  // M2-T29c (ADR-0023): the permission-prompt list and decision routes.
  void app.register(registerPermissionRoutes, {
    db,
    boardBus,
    ...(machineTransport ? { transport: machineTransport } : {}),
    now,
    log: (m) => console.warn(`[api] ${m}`),
  });
  // UX-15: Web Push subscriptions and the test push.
  void app.register(registerPushRoutes, {
    db,
    push,
    ...(pushSender ? { sender: pushSender } : {}),
    now,
  });
  // UX-13a: the account's agent team.
  void app.register(registerTeamRoutes, { db });
  // 06 §Attachments: uploads, their bytes, the daemon's download and its agent's attachments.
  void app.register(registerAttachmentRoutes, { db, auth, boardBus });
  // ADR-0038: hosted pages (the daemon's publish_page, the card's list and Share, GET /p/:id).
  void app.register(registerPageRoutes, { db, auth, now });
  // ADR-0047: user-level agent memories (the daemon's save_memory, the account's list/delete).
  void app.register(registerMemoryRoutes, { db, auth, now });
  void app.register(registerRunGateRoutes, { db, auth });
  // 10-contracts §Set branch: the daemon's side of an agent's set_branch.
  void app.register(registerSessionBranchRoutes, { db, auth, boardBus });
  // R11: GitHub webhooks (signed deliveries wake conditions and watches) and the account's secret.
  void app.register(registerGithubWebhookRoutes, { db, auth, now });
  // The create-ticket form's repo suggestions.
  void app.register(registerRepoRoutes, { db });
  // ADR-0030: per-repo check overrides (also MCP's list/get/set/clear_repo_checks).
  void app.register(registerRepoChecksRoutes, { db, engine });
  // ADR-0033 P3: the workflow advisor's change proposals (also MCP's propose_change, list_change_proposals, apply_change).
  void app.register(registerChangeProposalRoutes, { db, engine });
  // UXR-84: the advisor's metrics, findings, report and session insights (read-only).
  void app.register(registerInsightsRoutes, { db });
  // ADR-0032: recurring tickets (also MCP's list/save/delete_schedule, run_schedule_now).
  void app.register(registerScheduleRoutes, { db, boardBus, auth, now });
  // ADR-0028: the OAuth authorization server and the MCP endpoint it protects.
  void app.register(registerOAuthRoutes, { db, auth, now });
  void app.register(registerMcpRoutes, {
    db,
    engine,
    boardBus,
    outputBus,
    auth,
    now,
    ...(transcripts ? { transcripts } : {}),
  });

  // JSON bodies; an empty body (POST /cancel with no payload) is `{}`.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(text) as unknown);
    } catch {
      const err = new Error('body is not valid JSON') as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // ADR-0028: the OAuth token endpoint (RFC 6749) and the consent form post form-encoded bodies;
  // the security hook lets them through on those paths only.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      const text = typeof body === 'string' ? body : body.toString('utf8');
      done(null, Object.fromEntries(new URLSearchParams(text)));
    },
  );

  app.setNotFoundHandler((req, reply) =>
    sendError(reply, 404, 'not_found', `no route ${req.method} ${req.url}`),
  );
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode ?? 500;
    if (status === 429) return sendError(reply, 429, 'rate_limited', err.message);
    if (status >= 400 && status < 500) return sendError(reply, status, 'bad_request', err.message);
    logError(err);
    return sendError(reply, 500, 'internal', 'internal error');
  });

  /**
   * A session of the caller's account, or a 404 sent (M2-T21, ADR-0012 §Tenancy: another
   * account's session is "not found", like an unknown or malformed id).
   */
  const sessionId = async (
    id: string,
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<string | undefined> => {
    if (
      UuidSchema.safeParse(id).success &&
      (await sessionInAccount(db, id, req.auth!.scope.account_id))
    ) {
      return id;
    }
    void sendError(reply, 404, 'not_found', `session ${id} not found`);
    return undefined;
  };

  // ---------------------------------------------------------------- board

  // 11-web-ui §Board filters, sort and paging: Done (a terminal column) comes a page at a time.
  app.get(API_PATHS.board, (req) =>
    loadBoard(db, req.auth!.scope.account_id, { pageTerminal: true }),
  );

  app.get<IdParams & { Querystring: { cursor?: string; limit?: string } }>(
    API_PATHS.boardColumn(':id'),
    async (req, reply) => {
      const { cursor: rawCursor, limit: rawLimit } = req.query;
      const cursor =
        rawCursor === undefined || rawCursor === '' ? null : decodeBoardCursor(rawCursor);
      if (cursor === null && rawCursor !== undefined && rawCursor !== '') {
        return sendError(reply, 400, 'bad_request', 'cursor is not a board cursor');
      }
      const n =
        rawLimit === undefined || rawLimit === '' ? BOARD_TERMINAL_PAGE_SIZE : Number(rawLimit);
      if (!Number.isInteger(n) || n < 1) {
        return sendError(reply, 400, 'bad_request', 'limit must be a positive integer');
      }
      const page = await loadBoardColumnPage(
        db,
        req.auth!.scope.account_id,
        req.params.id,
        cursor,
        Math.min(n, BOARD_COLUMN_PAGE_MAX),
      );
      if (page === null) {
        return sendError(reply, 404, 'not_found', `no paged board column ${req.params.id}`);
      }
      return page;
    },
  );

  // ---------------------------------------------------------------- sessions

  app.get<IdParams>('/api/sessions/:id', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const detail = await loadSessionDetail(db, outputBus, id);
    if (!detail) return sendError(reply, 404, 'not_found', `session ${id} not found`);
    return detail;
  });

  /** Apply one engine event for a REST route and map the result (10-contracts §REST error map). */
  const applyFromRoute = async (
    reply: FastifyReply,
    route: EngineRoute,
    id: string,
    event: EngineEvent,
    opts: ApplyEventOptions = {},
  ) => {
    const result = await engine.applyEvent(id, event, opts);
    if (result.status === 'applied') return reply.code(202).send(OK);
    const { status, code } = httpForApplyResult(route, result);
    return sendError(reply, status, code, `${event.type}: ${result.reason}`);
  };

  app.post<IdParams>('/api/sessions/:id/input', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(AnswerInputRequestSchema, req.body, reply);
    if (!body) return reply;
    const event = {
      type: 'input.provided' as const,
      input_request_id: body.input_request_id,
      answer: body.answer,
      ...(body.goto !== undefined ? { goto: body.goto } : {}),
    };
    // As /messages: the answer shows in the Messages thread as a `user` chunk once applied.
    let result;
    try {
      result = await provideAnswer(
        { engine, outputBus, db, boardBus },
        id,
        event,
        { actor: UI_ACTOR },
        chatAttachments(req, body.attachment_ids),
      );
    } catch (err) {
      if (err instanceof AttachmentLinkError) {
        return sendError(reply, err.status, err.code, err.message);
      }
      throw err;
    }
    if (result.status === 'applied') return reply.code(202).send(OK);
    const { status, code } = httpForApplyResult('input', result);
    return sendError(reply, status, code, `${event.type}: ${result.reason}`);
  });

  /**
   * ADR-0011: a human takes a transition (a card button) → `human.transition {name, text, actor:
   * 'ui'}`. The open input_request (if any) rides along so apply can answer a parked agent with
   * `send_input` (10-contracts §Pending answer); the wrapper closes it either way.
   */
  app.post<IdParams>(API_PATHS.sessionTransition(':id'), async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(TransitionSessionRequestSchema, req.body, reply);
    if (!body) return reply;
    const open = await db.query<{ id: string }>(
      'SELECT id FROM input_request WHERE session_id = $1 AND answer IS NULL ' +
        'ORDER BY created_at DESC LIMIT 1',
      [id],
    );
    // A check-config request's "Retry checks" button re-runs the gate (not a workflow transition).
    const event: EngineEvent =
      body.name === RETRY_CHECKS
        ? { type: 'gate.retry', actor: UI_ACTOR }
        : {
            type: 'human.transition',
            name: body.name,
            text: body.text ?? null,
            actor: UI_ACTOR,
            input_request_id: open.rows[0]?.id ?? null,
          };
    return applyFromRoute(reply, 'transition', id, event, { actor: UI_ACTOR });
  });

  /**
   * "Start fresh conversation…" → `human.fresh_conversation {text, actor: 'ui'}` (10-contracts
   * §Fresh conversation). Like /transition, the open input_request rides along and the wrapper
   * closes it (answered_by = 'ui').
   */
  app.post<IdParams>(API_PATHS.sessionFreshConversation(':id'), async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(FreshConversationRequestSchema, req.body, reply);
    if (!body) return reply;
    const open = await db.query<{ id: string }>(
      'SELECT id FROM input_request WHERE session_id = $1 AND answer IS NULL ' +
        'ORDER BY created_at DESC LIMIT 1',
      [id],
    );
    const event: EngineEvent = {
      type: 'human.fresh_conversation',
      text: body.text,
      actor: UI_ACTOR,
      input_request_id: open.rows[0]?.id ?? null,
    };
    const result = await engine.applyEvent(id, event);
    if (result.status === 'applied') return reply.code(202).send(OK);
    const { status, code } = httpForApplyResult('fresh_conversation', result);
    const message =
      result.status === 'ignored' && result.reason !== 'session_terminal'
        ? 'the session is not waiting on a human with an agent to return to; a fresh ' +
          `conversation can only start then (${result.reason})`
        : `${event.type}: ${result.reason}`;
    return sendError(reply, status, code, message);
  });

  /**
   * ADR-0041: overrule the answer conductor gave on the human's behalf → `human.overrule {input_request_id,
   * text, actor: 'ui'}`; the text reaches the agent as a correction.
   */
  app.post<IdParams>(API_PATHS.sessionOverrule(':id'), async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(OverruleDefaultRequestSchema, req.body, reply);
    if (!body) return reply;
    const result = await overruleDefault({ engine, outputBus }, id, {
      type: 'human.overrule',
      input_request_id: body.input_request_id,
      text: body.text,
      actor: UI_ACTOR,
    });
    if (result.status === 'applied') return reply.code(202).send(OK);
    const { status, code } = httpForApplyResult('overrule', result);
    const message =
      result.status === 'ignored' && result.reason !== 'session_terminal'
        ? 'the agent has moved on since conductor answered for you (or is still starting); ' +
          'answer its new question or send it a message'
        : `human.overrule: ${result.reason}`;
    return sendError(reply, status, code, message);
  });

  /**
   * ADR-0045: set the ticket's requirements checklist, or apply the agent's proposed change →
   * `human.requirements {items | apply_proposal, actor: 'ui'}`. Nothing moves.
   */
  app.put<IdParams>(API_PATHS.sessionRequirements(':id'), async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(SetRequirementsRequestSchema, req.body, reply);
    if (!body) return reply;
    const event: EngineEvent =
      'items' in body
        ? { type: 'human.requirements', items: body.items, actor: UI_ACTOR }
        : { type: 'human.requirements', apply_proposal: true, actor: UI_ACTOR };
    const result = await engine.applyEvent(id, event);
    if (result.status === 'applied') return reply.code(202).send(OK);
    const { status, code } = httpForApplyResult('requirements', result);
    const message =
      result.status === 'ignored' && result.reason === 'invalid_requirements'
        ? 'apply_proposal' in body
          ? 'there is no proposed change to apply'
          : `give 1 to 30 requirements of at most 500 characters each (${result.reason})`
        : result.status === 'ignored' && result.reason === 'wrong_status'
          ? 'conductor is reviewing the requirements right now; edit them when the review is done'
          : `${event.type}: ${result.reason}`;
    return sendError(reply, status, code, message);
  });

  app.post<IdParams>('/api/sessions/:id/approve', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(ApproveSessionRequestSchema, req.body, reply);
    if (!body) return reply;
    const event: EngineEvent = {
      type: 'external.event',
      name: 'ui.approve',
      ...(body.comment !== undefined ? { data: { comment: body.comment } } : {}),
    };
    return applyFromRoute(reply, 'approve', id, event);
  });

  app.post<IdParams>('/api/sessions/:id/cancel', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(CancelSessionRequestSchema, req.body, reply);
    if (!body) return reply;
    const event: EngineEvent = {
      type: 'operator.cancel',
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    };
    return applyFromRoute(reply, 'cancel', id, event);
  });

  /** ADR-0007: a message to the running agent (`sendOperatorMessage`, shared with MCP). */
  app.post<IdParams>('/api/sessions/:id/messages', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(SendMessageRequestSchema, req.body, reply);
    if (!body) return reply;
    let result;
    try {
      result = await sendOperatorMessage(
        { engine, outputBus, db, boardBus },
        id,
        body.text,
        chatAttachments(req, body.attachment_ids),
        { interrupt: body.interrupt === true },
      );
    } catch (err) {
      if (err instanceof AttachmentLinkError) {
        return sendError(reply, err.status, err.code, err.message);
      }
      throw err;
    }
    if (result.status !== 'applied') {
      const { status, code } = httpForApplyResult('message', result);
      return sendError(reply, status, code, `operator.message: ${result.reason}`);
    }
    return reply.code(202).send(OK);
  });

  /**
   * ADR-0008: the session's history from Claude's own transcript on the machine that ran it.
   * A read-only WS request/response through the gateway; nothing is read from Postgres but the
   * session's machine.
   */
  app.get<IdParams>('/api/sessions/:id/transcript', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const r = await db.query<{ machine_id: string | null }>(
      'SELECT machine_id FROM session WHERE id = $1',
      [id],
    );
    const row = r.rows[0];
    if (!row) return sendError(reply, 404, 'not_found', `session ${id} not found`);
    const machine = row.machine_id;
    if (machine === null || !transcripts) {
      return sendError(reply, 503, 'machine_offline', `session ${id} is not on a machine`);
    }
    const res = await transcripts.fetchTranscript(machine, id);
    switch (res.status) {
      case 'ok': {
        // seq = position in this response (not an output-ring seq); ts = the transcript's own.
        const body: TranscriptResponse = {
          machine_id: machine,
          chunks: res.chunks.map((c, i) => ({ session_id: id, seq: i, ...c })),
          truncated: res.truncated,
        };
        return body;
      }
      case 'offline':
        return sendError(reply, 503, 'machine_offline', `machine ${machine} is offline`);
      case 'timeout':
        return sendError(reply, 504, 'timeout', `machine ${machine} did not answer in time`);
      case 'error':
        if (res.error === 'read_failed') {
          return sendError(reply, 502, 'internal', `machine ${machine} could not read it`);
        }
        return sendError(reply, 404, 'no_transcript', `machine ${machine} has no transcript`);
    }
  });

  /**
   * ADR-0008: reopen the ticket of a finished session (its latest, `done` or `failed`) with a new
   * session that resumes the same Claude conversation on the same branch and machine.
   */
  app.post<IdParams>('/api/sessions/:id/reopen', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const body = parseBody(ReopenSessionRequestSchema, req.body, reply);
    if (!body) return reply;
    let res;
    try {
      res = await reopenSession(
        db,
        id,
        body.text === '' ? ATTACHMENTS_ONLY_TEXT : body.text,
        UI_ACTOR,
        chatAttachments(req, body.attachment_ids),
      );
    } catch (err) {
      if (err instanceof AttachmentLinkError) {
        return sendError(reply, err.status, err.code, err.message);
      }
      throw err;
    }
    if (res.status === 'not_found') {
      return sendError(reply, 404, 'not_found', `session ${id} not found`);
    }
    if (res.status === 'conflict') return sendError(reply, 409, 'conflict', res.reason);
    for (const ev of res.boardEvents) boardBus.publish(ev);
    // Claude does not echo user messages: show what the human asked, as for /messages.
    outputBus.append(res.sessionId, 'user', chatEchoText(body.text, res.attachmentNames));
    const out: ReopenSessionResponse = { session_id: res.sessionId };
    return reply.code(202).send(out);
  });

  // ---------------------------------------------------------------- tickets

  app.post(API_PATHS.tickets, async (req, reply) => {
    const body = parseBody(CreateTicketRequestSchema, req.body, reply);
    if (!body) return reply;
    const res = await createTicket({ db, boardBus, auth }, req.auth!.scope, body);
    if (!res.ok) return sendError(reply, res.status, res.code, res.message, res.details);
    return reply.code(201).send(res.dto);
  });

  // UXR-85: the search box and the Archive. The same query as MCP `search_tickets`.
  app.get(API_PATHS.tickets, async (req, reply) => {
    const q = TicketSearchQuerySchema.safeParse(req.query ?? {});
    if (!q.success) return sendError(reply, 400, 'bad_request', 'bad q, status, limit or cursor');
    const { rows, total } = await searchTickets(db, req.auth!.scope.account_id, {
      q: q.data.q,
      statuses: q.data.status,
      limit: q.data.limit,
      cursor: q.data.cursor,
    });
    const end = q.data.cursor + rows.length;
    const body: TicketSearchResponse = {
      tickets: rows.map((r) => toSearchResult(r, q.data.q)),
      next_cursor: end < total ? end : null,
      total,
    };
    return body;
  });

  /** A valid uuid or a 404 sent. */
  const ticketId = (id: string, reply: FastifyReply): string | undefined => {
    if (UuidSchema.safeParse(id).success) return id;
    void sendError(reply, 404, 'not_found', `ticket ${id} not found`);
    return undefined;
  };

  // Read a ticket in any column (a queued one has no session to open).
  app.get<IdParams>(API_PATHS.ticket(':id'), async (req, reply) => {
    const id = ticketId(req.params.id, reply);
    if (id === undefined) return reply;
    const detail = await loadTicketDetail(db, id, req.auth!.scope.account_id);
    if (!detail) return sendError(reply, 404, 'not_found', `ticket ${id} not found`);
    return detail;
  });

  // Edit title / body / priority / kind / base where the card's column allows it (`ticketEditable`).
  app.patch<IdParams>(API_PATHS.ticket(':id'), async (req, reply) => {
    const id = ticketId(req.params.id, reply);
    if (id === undefined) return reply;
    const body = parseBody(UpdateTicketRequestSchema, req.body, reply);
    if (!body) return reply;
    const res = await updateTicket(db, id, req.auth!.scope.account_id, body);
    switch (res.status) {
      case 'not_found':
        return sendError(reply, 404, 'not_found', `ticket ${id} not found`);
      case 'not_editable':
        return sendError(
          reply,
          403,
          'ticket_not_editable',
          `the ${res.detail.column_title} column does not allow editing the ticket`,
        );
      case 'conflict':
        return sendError(
          reply,
          409,
          'conflict',
          'the ticket changed since it was loaded; reload it and edit again',
        );
      case 'attachment_error':
        return sendError(reply, res.error.status, res.error.code, res.error.message);
      case 'bad_base':
        return sendError(
          reply,
          res.error.status,
          res.error.code,
          res.error.message,
          res.error.details,
        );
      case 'updated':
        for (const ev of res.events) boardBus.publish(ev);
        return res.detail;
    }
  });

  // 06 §Queue order: the order the account's ready tickets are picked up in. PUT puts the listed
  // ones first; DELETE goes back to priority order. Both answer the full order.
  app.put(API_PATHS.queueOrder, async (req, reply): Promise<QueueOrderResponse | FastifyReply> => {
    const body = parseBody(ReorderQueueRequestSchema, req.body, reply);
    if (!body) return reply;
    const res = await reorderQueue(db, req.auth!.scope.account_id, body.ticket_ids);
    if (res.skipped.length === body.ticket_ids.length) {
      return sendError(reply, 404, 'not_found', 'none of ticket_ids is a queued ticket');
    }
    for (const ev of res.events) boardBus.publish(ev);
    return { ticket_ids: res.ticket_ids, skipped: res.skipped };
  });

  app.delete(API_PATHS.queueOrder, async (req): Promise<QueueOrderResponse> => {
    const res = await resetQueueOrder(db, req.auth!.scope.account_id);
    for (const ev of res.events) boardBus.publish(ev);
    return { ticket_ids: res.ticket_ids, skipped: res.skipped };
  });

  // UXR-86: cancel / reopen the ticket itself, queued (no session) or not (ticket-lifecycle.ts).
  app.post<IdParams>(API_PATHS.ticketCancel(':id'), async (req, reply) => {
    const id = ticketId(req.params.id, reply);
    if (id === undefined) return reply;
    const body = parseBody(CancelTicketRequestSchema, req.body, reply);
    if (!body) return reply;
    const res = await cancelTicket(
      { db, engine },
      req.auth!.scope.account_id,
      id,
      body.reason,
      UI_ACTOR,
    );
    switch (res.status) {
      case 'not_found':
        return sendError(reply, 404, 'not_found', `ticket ${id} not found`);
      case 'conflict':
        return sendError(reply, 409, 'conflict', res.reason);
      case 'engine': {
        const { status, code } = httpForApplyResult('cancel', res.result);
        return sendError(reply, status, code, `operator.cancel: ${res.result.reason}`);
      }
      case 'applied':
        for (const ev of res.events) boardBus.publish(ev);
        return reply.code(202).send(OK);
    }
  });

  app.post<IdParams>(API_PATHS.ticketReopen(':id'), async (req, reply) => {
    const id = ticketId(req.params.id, reply);
    if (id === undefined) return reply;
    const body = parseBody(ReopenTicketRequestSchema, req.body, reply);
    if (!body) return reply;
    const res = await reopenTicket(db, req.auth!.scope.account_id, id, body.text, UI_ACTOR);
    switch (res.status) {
      case 'not_found':
        return sendError(reply, 404, 'not_found', `ticket ${id} not found`);
      case 'conflict':
        return sendError(reply, 409, 'conflict', res.reason);
      case 'applied':
        for (const ev of res.events) boardBus.publish(ev);
        // As POST /api/sessions/:id/reopen: Claude does not echo the prompt; show it.
        if (res.sessionId !== null && res.text !== null) {
          outputBus.append(res.sessionId, 'user', res.text);
        }
        return reply.code(202).send(OK);
    }
  });

  // ADR-0048: pause / resume the ticket in any column (ticket-lifecycle.ts).
  for (const [path, op] of [
    [API_PATHS.ticketPause(':id'), 'pause'],
    [API_PATHS.ticketResume(':id'), 'resume'],
  ] as const) {
    app.post<IdParams>(path, async (req, reply) => {
      const id = ticketId(req.params.id, reply);
      if (id === undefined) return reply;
      const account = req.auth!.scope.account_id;
      let res;
      if (op === 'pause') {
        const body = parseBody(PauseTicketRequestSchema, req.body ?? {}, reply);
        if (!body) return reply;
        res = await pauseTicket({ db, engine }, account, id, body.reason, UI_ACTOR);
      } else {
        res = await resumeTicket({ db, engine }, account, id, UI_ACTOR);
      }
      switch (res.status) {
        case 'not_found':
          return sendError(reply, 404, 'not_found', `ticket ${id} not found`);
        case 'conflict':
          return sendError(reply, 409, 'conflict', res.reason);
        case 'engine': {
          const { status, code } = httpForApplyResult('cancel', res.result);
          return sendError(reply, status, code, `operator.${op}: ${res.result.reason}`);
        }
        case 'applied':
          for (const ev of res.events) boardBus.publish(ev);
          return reply.code(202).send(OK);
      }
    });
  }

  // 06 §Backlog: move a session-less ticket between Queued and the Backlog (ticket-lifecycle.ts).
  for (const [path, to] of [
    [API_PATHS.ticketBacklog(':id'), 'backlog'],
    [API_PATHS.ticketEnqueue(':id'), 'queue'],
  ] as const) {
    app.post<IdParams>(path, async (req, reply) => {
      const id = ticketId(req.params.id, reply);
      if (id === undefined) return reply;
      const res = await moveTicket(db, req.auth!.scope.account_id, id, to, UI_ACTOR);
      switch (res.status) {
        case 'not_found':
          return sendError(reply, 404, 'not_found', `ticket ${id} not found`);
        case 'conflict':
          return sendError(reply, 409, 'conflict', res.reason);
        case 'applied':
          for (const ev of res.events) boardBus.publish(ev);
          return reply.code(202).send(OK);
      }
    });
  }

  // 06 §Proposed tickets: approve (creates the ticket) or dismiss an agent's proposed follow-up.
  // The parent ticket doesn't move. Both are idempotent on `proposal_id`.
  app.post<IdParams>(API_PATHS.ticketProposalApprove(':id'), async (req, reply) => {
    const id = ticketId(req.params.id, reply);
    if (id === undefined) return reply;
    const body = parseBody(ApproveProposalRequestSchema, req.body, reply);
    if (!body) return reply;
    const res = await approveProposal({ db, boardBus, auth }, req.auth!.scope, id, body);
    if (!res.ok) return sendError(reply, res.status, res.code, res.message, res.details);
    return reply.code(res.status).send(res.response);
  });

  app.post<IdParams>(API_PATHS.ticketProposalDismiss(':id'), async (req, reply) => {
    const id = ticketId(req.params.id, reply);
    if (id === undefined) return reply;
    const body = parseBody(DismissProposalRequestSchema, req.body, reply);
    if (!body) return reply;
    const res = await dismissProposal(
      { db, boardBus, auth },
      req.auth!.scope,
      id,
      body.proposal_id,
    );
    if (!res.ok) return sendError(reply, res.status, res.code, res.message, res.details);
    return res.proposal;
  });

  // ---------------------------------------------------------------- workflows

  // ADR-0010: the one workflow; `?all=1` also lists the older ones (kept for their tickets).
  app.get<{ Querystring: { all?: string } }>(API_PATHS.workflows, (req) =>
    listWorkflows(
      db,
      req.auth!.scope.account_id,
      req.query.all === '1' || req.query.all === 'true',
    ),
  );

  // ADR-0009: one workflow's definition, the latest version or `?version=N`.
  app.get<IdParams & { Querystring: { version?: string } }>(
    API_PATHS.workflow(':id'),
    async (req, reply) => {
      const raw = req.query.version;
      let version: number | null = null;
      if (raw !== undefined) {
        version = /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : NaN;
        if (Number.isNaN(version)) {
          return sendError(reply, 400, 'bad_request', 'version must be a positive integer', [
            { path: 'version', message: 'expected a positive integer' },
          ]);
        }
      }
      const accountId = req.auth!.scope.account_id;
      const detail = await loadWorkflowDetail(db, req.params.id, version, accountId);
      if (!detail) {
        const what = version === null ? '' : ` version ${version}`;
        return sendError(reply, 404, 'not_found', `no workflow ${req.params.id}${what}`);
      }
      // ADR-0011 (M1b-T09): the shipped default the user's edits kept the seed from inserting.
      return {
        ...detail,
        default_available: await conductorDefaultAvailable(db, detail.id, accountId),
      };
    },
  );

  // UXR-87: the newer shipped default, compared with the latest version (the editor's Compare).
  app.get<IdParams>(API_PATHS.workflowDefault(':id'), async (req, reply) => {
    const cmp = await defaultComparison(db, req.auth!.scope.account_id, req.params.id);
    if (cmp === null) {
      return sendError(reply, 404, 'not_found', `no newer default for ${req.params.id}`);
    }
    return cmp;
  });

  // UXR-87 / ADR-0030 amendment: adopt the default, as MCP `adopt_default_workflow` does
  // (M2-T12: into the caller's own account; the approval guard; only while `base_version` is the
  // latest).
  app.post<IdParams>(API_PATHS.workflowDefault(':id'), async (req, reply) => {
    const body = parseBody(AdoptDefaultWorkflowRequestSchema, req.body, reply);
    if (!body) return reply;
    if (req.params.id !== CONDUCTOR_WORKFLOW_ID) {
      return sendError(reply, 404, 'not_found', `no shipped default for ${req.params.id}`);
    }
    const res = await adoptDefaultWorkflow(db, {
      createdBy: `web:${req.auth!.user.email}`,
      baseVersion: body.base_version,
      accountId: req.auth!.scope.account_id,
    });
    if (!res.ok && res.code === 'conflict') {
      return sendError(
        reply,
        409,
        'conflict',
        `${req.params.id} changed since version ${body.base_version}: the latest is ${res.latest}`,
        [{ path: 'base_version', message: `the latest is ${res.latest}` }],
      );
    }
    if (!res.ok && res.code === 'approval_weakened') {
      return sendError(
        reply,
        409,
        'approval_weakened',
        `the default would remove a human approval (${res.transitions.join(', ')})`,
        res.transitions.map((t) => ({ path: t, message: 'approval removed' })),
      );
    }
    // UXR-67 rule 18: the default drops a column tickets are still in.
    if (!res.ok) {
      return sendError(
        reply,
        400,
        'invalid_workflow',
        'workflow definition is invalid',
        res.errors.map((e) => ({
          path: pathString(e.path),
          message: `rule ${e.rule}: ${e.message}`,
        })),
      );
    }
    return await reply.code(201).send({ id: res.id, version: res.version });
  });

  app.post(API_PATHS.workflows, async (req, reply) => {
    const body = parseBody(SaveWorkflowRequestSchema, req.body, reply);
    if (!body) return reply;
    // UXR-70: who saved it and their note, for the version history.
    const result = await saveWorkflowDefinition(db, body.definition, {
      createdBy: req.auth?.user.email ?? null,
      note: body.note ?? null,
      accountId: req.auth!.scope.account_id,
    });
    if (!result.ok && result.code === 'invalid_workflow') {
      return sendError(
        reply,
        400,
        'invalid_workflow',
        'workflow definition is invalid',
        result.errors.map((e) => ({
          path: pathString(e.path),
          message: `rule ${e.rule}: ${e.message}`,
        })),
      );
    }
    // No base_version over REST, so no conflict either.
    if (!result.ok) throw new Error(`unexpected workflow save result ${result.code}`);
    return await reply.code(201).send({
      id: result.id,
      version: result.version,
      // ADR-0039: problems that don't block the save, in the shape of a 400's `details`.
      ...(result.warnings !== undefined && result.warnings.length > 0
        ? {
            warnings: result.warnings.map((w) => ({
              path: pathString(w.path),
              message: `rule ${w.rule}: ${w.message}`,
            })),
          }
        : {}),
    });
  });

  // ---------------------------------------------------------------- SSE

  app.get(API_PATHS.boardStream, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const lastEventId =
      parseLastEventId(req.headers['last-event-id']) ?? parseLastEventId(query.last_event_id);
    const conn = hub.start(req, reply);
    await serveBoardStream(
      conn,
      { db, boardBus, accountId: req.auth!.scope.account_id, onError: logError },
      lastEventId,
    );
  });

  app.get<IdParams>('/api/stream/sessions/:id/output', async (req, reply) => {
    const id = await sessionId(req.params.id, req, reply);
    if (id === undefined) return reply;
    const conn = hub.start(req, reply);
    serveOutputStream(conn, outputBus, id);
  });

  // Open SSE responses are never idle, so end them before the server waits for connections.
  app.addHook('preClose', (done) => {
    hub.closeAll();
    done();
  });

  return {
    server: app.server,
    async listen(port, host = '127.0.0.1') {
      await app.listen({ port, host });
    },
    async close() {
      await app.close();
    },
  };
}) satisfies CreateApi;
