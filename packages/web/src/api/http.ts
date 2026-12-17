import {
  ATTACHMENT_FILENAME_HEADER,
  AttachmentDtoSchema,
  AdminUserListResponseSchema,
  ApproveProposalResponseSchema,
  TicketProposalSchema,
  SharePageResponseSchema,
  API_PATHS,
  ApiErrorSchema,
  BOARD_SSE_EVENT_TYPES,
  BoardColumnPageSchema,
  BoardResponseSchema,
  BoardSseEventSchema,
  EnrollmentTokenCreatedSchema,
  InviteCreatedSchema,
  InviteListResponseSchema,
  InvitePreviewSchema,
  MachineDetailSchema,
  MachineListResponseSchema,
  MachineRowSchema,
  TeamResponseSchema,
  MeResponseSchema,
  OkResponseSchema,
  OutputChunkSchema,
  PermissionRequestDtoSchema,
  PermissionRequestListResponseSchema,
  ReopenSessionResponseSchema,
  RepoChecksDetailSchema,
  RepoCheckRunsResponseSchema,
  RepoChecksHealthResponseSchema,
  ChangeProposalDetailSchema,
  FindingsResponseSchema,
  ProcessMetricsResponseSchema,
  ProcessReportResponseSchema,
  SessionInsightResponseSchema,
  ChangeProposalListResponseSchema,
  RepoChecksDtoSchema,
  RepoChecksListResponseSchema,
  RepoListResponseSchema,
  RunScheduleResponseSchema,
  ScheduleDtoSchema,
  ScheduleListResponseSchema,
  type CreateScheduleRequest,
  type UpdateScheduleRequest,
  ResetLinkCreatedSchema,
  SessionDetailSchema,
  TranscriptResponseSchema,
  TicketDetailSchema,
  type SetAgentRuntimeRequest,
  type SetSkipPermissionsRequest,
  QueueOrderResponseSchema,
  TicketDtoSchema,
  TicketSearchResponseSchema,
  SaveWorkflowResponseSchema,
  WorkflowDefaultResponseSchema,
  WorkflowDetailSchema,
  WorkflowListResponseSchema,
  type AnswerInputRequest,
  type AttachmentDto,
  type ApproveProposalRequest,
  type ApproveSessionRequest,
  type DismissProposalRequest,
  type BoardSseEvent,
  type CreateInviteRequest,
  type CreateTicketRequest,
  type UpdateTicketRequest,
  type CancelTicketRequest,
  type PauseTicketRequest,
  type ReopenTicketRequest,
  type LoginRequest,
  type OutputChunk,
  type PasswordChangeRequest,
  type PermissionDecisionRequest,
  type RenameMachineRequest,
  type UpdateMachineRequest,
  type ReopenSessionRequest,
  type ResetRequest,
  type SendMessageRequest,
  type SignupRequest,
  type TransitionSessionRequest,
  type FreshConversationRequest,
  type OverruleDefaultRequest,
  type SetRequirementsRequest,
  type WorkflowDefinition,
  PushTestResponseSchema,
  PushVapidPublicKeyResponseSchema,
  type PushSubscribeRequest,
  type PushUnsubscribeRequest,
  type PutRepoChecksRequest,
} from '@conductor/shared';
import {
  ApiRequestError,
  type ApiClient,
  type CancelSessionRequest,
  type StreamHandlers,
  type Unsubscribe,
} from './client.js';

// M1-T09b: the ApiClient over the orchestrator's REST routes and SSE streams (03, T08).
//
// REST: every response is parsed with its frozen DTO schema, every non-2xx with ApiErrorSchema
// (→ ApiRequestError). Paths come from API_PATHS; with the default base URL ('') they are
// same-origin, which the Vite dev server proxies to the orchestrator (vite.config.ts).
//
// SSE: the browser's own EventSource reconnect is not used. On any error the client closes the
// EventSource and opens a new one after an exponential backoff, so the retry policy is ours and
// the resume point is explicit:
//   - board: `?last_event_id=<id of the last event delivered>` (the server reads the query when
//     there is no Last-Event-ID header, which a fresh EventSource never sends). Ids at or below
//     the cursor are dropped, so a replay overlap is never delivered twice.
//   - output: one stream per open session. Each (re)connect starts with the ring snapshot, so
//     chunks with a seq at or below the last one delivered are dropped.

/** The subset of the browser EventSource the client uses. */
export interface EventSourceLike {
  onopen: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
  addEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void;
  close(): void;
}
export type EventSourceFactory = (url: string) => EventSourceLike;

export interface BackoffOptions {
  /** First reconnect delay, ms. Default 500. */
  initialMs?: number;
  /** Cap, ms. Default 15000. */
  maxMs?: number;
  /** Growth per consecutive failure. Default 2. */
  factor?: number;
}

export interface HttpApiOptions {
  /** Origin (and optional path prefix) of the orchestrator. Default '' (same origin). */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Default: `new EventSource(url)`. */
  eventSource?: EventSourceFactory;
  backoff?: BackoffOptions;
}

/** Delay before reconnect attempt `attempt` (0-based). */
export function backoffDelay(attempt: number, opts: BackoffOptions = {}): number {
  const initial = opts.initialMs ?? 500;
  const max = opts.maxMs ?? 15_000;
  const factor = opts.factor ?? 2;
  return Math.min(max, initial * factor ** attempt);
}

export class StreamDisconnectedError extends Error {
  constructor(
    readonly stream: string,
    readonly retryInMs: number,
  ) {
    super(`${stream} stream disconnected; reconnecting in ${Math.round(retryInMs / 100) / 10}s`);
    this.name = 'StreamDisconnectedError';
  }
}

/** A zod schema, structurally (web has no direct zod dependency). */
interface ResponseSchema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false; error: unknown };
}

export function createHttpApi(opts: HttpApiOptions = {}): ApiClient {
  const base = (opts.baseUrl ?? '').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const openEventSource: EventSourceFactory = opts.eventSource ?? ((url) => new EventSource(url));
  const backoff = opts.backoff ?? {};

  async function request<T>(
    schema: ResponseSchema<T>,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const init: RequestInit = { method, headers: { accept: 'application/json' } };
    if (body !== undefined) {
      init.headers = { ...init.headers, 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await doFetch(base + path, init);
    return parseResponse(schema, method, path, res);
  }

  /** The body of `res` per `schema`, or the ApiRequestError it carries. */
  async function parseResponse<T>(
    schema: ResponseSchema<T>,
    method: string,
    path: string,
    res: Response,
  ): Promise<T> {
    const text = await res.text();
    let json: unknown = undefined;
    try {
      json = text === '' ? undefined : (JSON.parse(text) as unknown);
    } catch {
      // Not JSON (e.g. a proxy error page): handled below.
    }
    if (!res.ok) {
      const err = ApiErrorSchema.safeParse(json);
      if (err.success) {
        throw new ApiRequestError(
          res.status,
          err.data.error.code,
          err.data.error.message,
          err.data.error.details,
        );
      }
      throw new ApiRequestError(
        res.status,
        res.status >= 500 ? 'internal' : 'bad_request',
        `${method} ${path} failed: HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`,
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`${method} ${path}: response does not match the API contract`, {
        cause: parsed.error,
      });
    }
    return parsed.data;
  }

  /**
   * One logical stream over successive EventSources. `url()` is evaluated per connection so it
   * can carry the resume point; `listen` attaches the event listeners to each new EventSource.
   */
  function reconnecting(
    name: string,
    url: () => string,
    listen: (on: (type: string, fn: (msg: MessageEvent<string>) => void) => void) => void,
    handlers: Pick<StreamHandlers<unknown>, 'onError' | 'onOpen'>,
  ): Unsubscribe {
    let stopped = false;
    let attempt = 0;
    let es: EventSourceLike | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      timer = null;
      if (stopped) return;
      const current = openEventSource(url());
      es = current;
      current.onopen = () => {
        if (stopped || es !== current) return;
        attempt = 0;
        handlers.onOpen?.();
      };
      current.onerror = () => {
        if (stopped || es !== current) return;
        current.close();
        es = null;
        const delay = backoffDelay(attempt, backoff);
        attempt += 1;
        handlers.onError?.(new StreamDisconnectedError(name, delay));
        timer = setTimeout(connect, delay);
      };
      // Only the current connection may deliver: a closed EventSource can still have a
      // dispatched message in flight.
      listen((type, fn) =>
        current.addEventListener(type, (msg) => {
          if (!stopped && es === current) fn(msg);
        }),
      );
    };
    connect();

    return () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      es?.close();
      es = null;
    };
  }

  return {
    getBoard: () => request(BoardResponseSchema, 'GET', API_PATHS.board),

    getBoardColumnPage: (columnId: string, cursor: string, limit?: number) => {
      const q = new URLSearchParams({ cursor });
      if (limit !== undefined) q.set('limit', String(limit));
      return request(
        BoardColumnPageSchema,
        'GET',
        `${API_PATHS.boardColumn(encodeURIComponent(columnId))}?${q.toString()}`,
      );
    },

    streamBoard(lastEventId: number, handlers: StreamHandlers<BoardSseEvent>): Unsubscribe {
      let cursor = lastEventId;
      return reconnecting(
        'board',
        () => `${base}${API_PATHS.boardStream}?last_event_id=${cursor}`,
        (on) => {
          for (const type of BOARD_SSE_EVENT_TYPES) {
            on(type, (msg) => {
              const parsed = BoardSseEventSchema.safeParse(safeJson(msg.data));
              if (!parsed.success) {
                handlers.onError?.(new Error(`board stream: malformed ${type} event`));
                return;
              }
              const ev = parsed.data;
              if (ev.id <= cursor) return;
              cursor = ev.id;
              handlers.onEvent(ev);
            });
          }
        },
        handlers,
      );
    },

    getSession: (sessionId) =>
      request(SessionDetailSchema, 'GET', API_PATHS.session(encodeURIComponent(sessionId))),

    streamOutput(sessionId: string, handlers: StreamHandlers<OutputChunk>): Unsubscribe {
      let lastSeq = -1;
      return reconnecting(
        `output (${sessionId})`,
        () => base + API_PATHS.sessionOutputStream(encodeURIComponent(sessionId)),
        (on) => {
          on('output', (msg) => {
            const parsed = OutputChunkSchema.safeParse(safeJson(msg.data));
            if (!parsed.success) {
              handlers.onError?.(new Error('output stream: malformed chunk'));
              return;
            }
            const chunk = parsed.data;
            // TD: seq resets when the orchestrator restarts (contract), so after a restart this
            // drops new chunks until seq passes the old high-water mark; reopen the panel.
            if (chunk.seq <= lastSeq) return;
            lastSeq = chunk.seq;
            handlers.onEvent(chunk);
          });
        },
        handlers,
      );
    },

    answer: (sessionId: string, req: AnswerInputRequest) =>
      request(OkResponseSchema, 'POST', API_PATHS.sessionInput(encodeURIComponent(sessionId)), req),

    createTicket: (req: CreateTicketRequest) =>
      request(TicketDtoSchema, 'POST', API_PATHS.tickets, req),

    searchTickets: (opts = {}) => {
      const q = new URLSearchParams();
      if (opts.q !== undefined && opts.q.trim() !== '') q.set('q', opts.q.trim());
      if (opts.status !== undefined) q.set('status', opts.status.join(','));
      if (opts.limit !== undefined) q.set('limit', String(opts.limit));
      if (opts.cursor !== undefined) q.set('cursor', String(opts.cursor));
      const qs = q.toString();
      return request(TicketSearchResponseSchema, 'GET', API_PATHS.tickets + (qs ? `?${qs}` : ''));
    },

    getTicket: (ticketId: string) =>
      request(TicketDetailSchema, 'GET', API_PATHS.ticket(encodeURIComponent(ticketId))),

    updateTicket: (ticketId: string, req: UpdateTicketRequest) =>
      request(TicketDetailSchema, 'PATCH', API_PATHS.ticket(encodeURIComponent(ticketId)), req),

    setSkipPermissions: (ticketId: string, req: SetSkipPermissionsRequest) =>
      request(
        TicketDetailSchema,
        'PUT',
        API_PATHS.ticketSkipPermissions(encodeURIComponent(ticketId)),
        req,
      ),

    setAgentRuntime: (ticketId: string, req: SetAgentRuntimeRequest) =>
      request(
        TicketDetailSchema,
        'PUT',
        API_PATHS.ticketAgentRuntime(encodeURIComponent(ticketId)),
        req,
      ),

    reorderQueue: (ticketIds: readonly string[]) =>
      request(QueueOrderResponseSchema, 'PUT', API_PATHS.queueOrder, { ticket_ids: ticketIds }),

    resetQueueOrder: () => request(QueueOrderResponseSchema, 'DELETE', API_PATHS.queueOrder, {}),

    cancelTicket: (ticketId: string, req: CancelTicketRequest = {}) =>
      request(OkResponseSchema, 'POST', API_PATHS.ticketCancel(encodeURIComponent(ticketId)), req),

    reopenTicket: (ticketId: string, req: ReopenTicketRequest = {}) =>
      request(OkResponseSchema, 'POST', API_PATHS.ticketReopen(encodeURIComponent(ticketId)), req),

    moveToBacklog: (ticketId: string) =>
      request(OkResponseSchema, 'POST', API_PATHS.ticketBacklog(encodeURIComponent(ticketId)), {}),

    moveToQueue: (ticketId: string) =>
      request(OkResponseSchema, 'POST', API_PATHS.ticketEnqueue(encodeURIComponent(ticketId)), {}),

    pauseTicket: (ticketId: string, req: PauseTicketRequest = {}) =>
      request(OkResponseSchema, 'POST', API_PATHS.ticketPause(encodeURIComponent(ticketId)), req),

    resumeTicket: (ticketId: string) =>
      request(OkResponseSchema, 'POST', API_PATHS.ticketResume(encodeURIComponent(ticketId)), {}),

    uploadAttachment: async (file: File) => {
      const res = await doFetch(base + API_PATHS.attachments, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/octet-stream',
          [ATTACHMENT_FILENAME_HEADER]: encodeURIComponent(file.name),
        },
        body: file,
      });
      return parseResponse(AttachmentDtoSchema, 'POST', API_PATHS.attachments, res);
    },

    deleteAttachment: (attachmentId: string) =>
      request(
        OkResponseSchema,
        'DELETE',
        API_PATHS.attachment(encodeURIComponent(attachmentId)),
        {},
      ),

    attachmentUrl: (a: AttachmentDto) => base + a.url,

    approveProposal: (ticketId: string, req: ApproveProposalRequest) =>
      request(
        ApproveProposalResponseSchema,
        'POST',
        API_PATHS.ticketProposalApprove(encodeURIComponent(ticketId)),
        req,
      ),

    dismissProposal: (ticketId: string, req: DismissProposalRequest) =>
      request(
        TicketProposalSchema,
        'POST',
        API_PATHS.ticketProposalDismiss(encodeURIComponent(ticketId)),
        req,
      ),

    sharePage: (pageId: string) =>
      request(SharePageResponseSchema, 'POST', API_PATHS.pageShare(encodeURIComponent(pageId)), {}),

    listRepos: () => request(RepoListResponseSchema, 'GET', API_PATHS.repos),

    listRepoChecks: () => request(RepoChecksListResponseSchema, 'GET', API_PATHS.repoChecks),

    getRepoChecks: (repo: string) =>
      request(
        RepoChecksDetailSchema,
        'GET',
        `${API_PATHS.repoChecks}?repo=${encodeURIComponent(repo)}`,
      ),

    getRepoCheckRuns: (repo: string, limit?: number) =>
      request(
        RepoCheckRunsResponseSchema,
        'GET',
        `${API_PATHS.repoCheckRuns}?repo=${encodeURIComponent(repo)}` +
          (limit !== undefined ? `&limit=${limit}` : ''),
      ),

    getRepoChecksHealth: () =>
      request(RepoChecksHealthResponseSchema, 'GET', API_PATHS.repoChecksHealth),

    setRepoChecks: (req: PutRepoChecksRequest) =>
      request(RepoChecksDtoSchema, 'PUT', API_PATHS.repoChecks, req),

    clearRepoChecks: (repo: string) =>
      request(OkResponseSchema, 'DELETE', API_PATHS.repoChecks, { repo }),

    listSchedules: () => request(ScheduleListResponseSchema, 'GET', API_PATHS.schedules),

    saveSchedule: (id: string | null, req: CreateScheduleRequest | UpdateScheduleRequest) =>
      id === null
        ? request(ScheduleDtoSchema, 'POST', API_PATHS.schedules, req)
        : request(ScheduleDtoSchema, 'PATCH', API_PATHS.schedule(encodeURIComponent(id)), req),

    deleteSchedule: (id: string) =>
      request(OkResponseSchema, 'DELETE', API_PATHS.schedule(encodeURIComponent(id)), {}),

    runScheduleNow: (id: string, opts: { force?: boolean } = {}) =>
      request(RunScheduleResponseSchema, 'POST', API_PATHS.scheduleRun(encodeURIComponent(id)), {
        force: opts.force ?? false,
      }),

    listChangeProposals: (opts = {}) => {
      const q = new URLSearchParams();
      if (opts.status !== undefined) q.set('status', opts.status);
      if (opts.cursor !== undefined) q.set('cursor', String(opts.cursor));
      if (opts.kind !== undefined) q.set('kind', opts.kind);
      if (opts.target !== undefined) q.set('target', opts.target);
      if (opts.ticketId !== undefined) q.set('ticket_id', opts.ticketId);
      const qs = q.toString();
      return request(
        ChangeProposalListResponseSchema,
        'GET',
        API_PATHS.changeProposals + (qs ? `?${qs}` : ''),
      );
    },

    getChangeProposal: (id: string) =>
      request(ChangeProposalDetailSchema, 'GET', API_PATHS.changeProposal(encodeURIComponent(id))),

    applyChangeProposal: (id: string) =>
      request(
        ChangeProposalDetailSchema,
        'POST',
        API_PATHS.changeProposalApply(encodeURIComponent(id)),
        {},
      ),

    rejectChangeProposal: (id: string) =>
      request(
        ChangeProposalDetailSchema,
        'POST',
        API_PATHS.changeProposalReject(encodeURIComponent(id)),
        {},
      ),

    reviewChangeProposal: (id: string) =>
      request(
        ChangeProposalDetailSchema,
        'POST',
        API_PATHS.changeProposalReview(encodeURIComponent(id)),
        {},
      ),

    getProcessMetrics: (o) => {
      const q = new URLSearchParams({ window_days: String(o.windowDays), group_by: o.groupBy });
      if (o.repo !== undefined) q.set('repo', o.repo);
      if (o.workflowId !== undefined) q.set('workflow_id', o.workflowId);
      return request(ProcessMetricsResponseSchema, 'GET', `${API_PATHS.insightsMetrics}?${q}`);
    },

    listFindings: (o) => {
      const q = new URLSearchParams({ window_days: String(o.windowDays) });
      if (o.cursor !== undefined) q.set('cursor', String(o.cursor));
      return request(FindingsResponseSchema, 'GET', `${API_PATHS.insightsFindings}?${q}`);
    },

    getProcessReport: (o) =>
      request(
        ProcessReportResponseSchema,
        'GET',
        `${API_PATHS.insightsReport}?window_days=${o.windowDays}`,
      ),

    getSessionInsight: (sessionId) =>
      request(
        SessionInsightResponseSchema,
        'GET',
        API_PATHS.insightSession(encodeURIComponent(sessionId)),
      ),

    listWorkflows: () => request(WorkflowListResponseSchema, 'GET', API_PATHS.workflows),

    getWorkflow: (id: string, version?: number) =>
      request(
        WorkflowDetailSchema,
        'GET',
        API_PATHS.workflow(encodeURIComponent(id)) +
          (version !== undefined ? `?version=${version}` : ''),
      ),

    saveWorkflow: (definition: WorkflowDefinition, opts: { note?: string } = {}) =>
      request(SaveWorkflowResponseSchema, 'POST', API_PATHS.workflows, {
        definition,
        ...(opts.note !== undefined && opts.note.trim() !== '' ? { note: opts.note.trim() } : {}),
      }),

    getWorkflowDefault: (id: string) =>
      request(
        WorkflowDefaultResponseSchema,
        'GET',
        API_PATHS.workflowDefault(encodeURIComponent(id)),
      ),

    adoptDefaultWorkflow: (id: string, baseVersion: number) =>
      request(
        SaveWorkflowResponseSchema,
        'POST',
        API_PATHS.workflowDefault(encodeURIComponent(id)),
        { base_version: baseVersion },
      ),

    approve: (sessionId: string, req: ApproveSessionRequest = {}) =>
      request(
        OkResponseSchema,
        'POST',
        API_PATHS.sessionApprove(encodeURIComponent(sessionId)),
        req,
      ),

    cancel: (sessionId: string, req: CancelSessionRequest = {}) =>
      request(
        OkResponseSchema,
        'POST',
        API_PATHS.sessionCancel(encodeURIComponent(sessionId)),
        req,
      ),

    sendMessage: (sessionId: string, req: SendMessageRequest) =>
      request(
        OkResponseSchema,
        'POST',
        API_PATHS.sessionMessages(encodeURIComponent(sessionId)),
        req,
      ),

    listMachines: () => request(MachineListResponseSchema, 'GET', API_PATHS.machines),
    listTeam: () => request(TeamResponseSchema, 'GET', API_PATHS.team),

    getTranscript: (sessionId: string) =>
      request(
        TranscriptResponseSchema,
        'GET',
        API_PATHS.sessionTranscript(encodeURIComponent(sessionId)),
      ),

    reopen: (sessionId: string, req: ReopenSessionRequest) =>
      request(
        ReopenSessionResponseSchema,
        'POST',
        API_PATHS.sessionReopen(encodeURIComponent(sessionId)),
        req,
      ),

    transition: (sessionId: string, req: TransitionSessionRequest) =>
      request(
        OkResponseSchema,
        'POST',
        API_PATHS.sessionTransition(encodeURIComponent(sessionId)),
        req,
      ),

    overruleDefault: (sessionId: string, req: OverruleDefaultRequest) =>
      request(
        OkResponseSchema,
        'POST',
        API_PATHS.sessionOverrule(encodeURIComponent(sessionId)),
        req,
      ),

    setRequirements: (sessionId: string, req: SetRequirementsRequest) =>
      request(
        OkResponseSchema,
        'PUT',
        API_PATHS.sessionRequirements(encodeURIComponent(sessionId)),
        req,
      ),

    freshConversation: (sessionId: string, req: FreshConversationRequest) =>
      request(
        OkResponseSchema,
        'POST',
        API_PATHS.sessionFreshConversation(encodeURIComponent(sessionId)),
        req,
      ),

    listPermissionRequests: (sessionId: string) =>
      request(
        PermissionRequestListResponseSchema,
        'GET',
        API_PATHS.sessionPermissionRequests(encodeURIComponent(sessionId)),
      ),

    decidePermission: (requestId: string, req: PermissionDecisionRequest) =>
      request(
        PermissionRequestDtoSchema,
        'POST',
        API_PATHS.permissionDecision(encodeURIComponent(requestId)),
        req,
      ),

    // M2-T05. Every unsafe request is JSON (10-contracts §Accounts and web auth: the CSRF rule),
    // so bodiless actions, DELETE included, post `{}`.
    me: () => request(MeResponseSchema, 'GET', API_PATHS.authMe),

    login: (req: LoginRequest) => request(MeResponseSchema, 'POST', API_PATHS.authLogin, req),

    logout: () => request(OkResponseSchema, 'POST', API_PATHS.authLogout, {}),

    signup: (req: SignupRequest) => request(MeResponseSchema, 'POST', API_PATHS.authSignup, req),

    previewInvite: (token: string) =>
      request(InvitePreviewSchema, 'GET', API_PATHS.authInvitePreview(encodeURIComponent(token))),

    resetPassword: (req: ResetRequest) =>
      request(OkResponseSchema, 'POST', API_PATHS.authReset, req),

    changePassword: (req: PasswordChangeRequest) =>
      request(OkResponseSchema, 'POST', API_PATHS.authPassword, req),

    listInvites: () => request(InviteListResponseSchema, 'GET', API_PATHS.adminInvites),

    createInvite: (req: CreateInviteRequest) =>
      request(InviteCreatedSchema, 'POST', API_PATHS.adminInvites, req),

    revokeInvite: (inviteId: string) =>
      request(OkResponseSchema, 'DELETE', API_PATHS.adminInvite(encodeURIComponent(inviteId)), {}),

    listUsers: () => request(AdminUserListResponseSchema, 'GET', API_PATHS.adminUsers),

    createResetLink: (userId: string) =>
      request(
        ResetLinkCreatedSchema,
        'POST',
        API_PATHS.adminUserResetLink(encodeURIComponent(userId)),
        {},
      ),

    disableUser: (userId: string) =>
      request(OkResponseSchema, 'POST', API_PATHS.adminUserDisable(encodeURIComponent(userId)), {}),

    unlockUser: (userId: string) =>
      request(OkResponseSchema, 'POST', API_PATHS.adminUserUnlock(encodeURIComponent(userId)), {}),

    // M2-T11: machines.
    getMachine: (machineId: string) =>
      request(MachineDetailSchema, 'GET', API_PATHS.machine(encodeURIComponent(machineId))),

    renameMachine: (machineId: string, req: RenameMachineRequest) =>
      request(MachineRowSchema, 'PATCH', API_PATHS.machine(encodeURIComponent(machineId)), req),
    updateMachineRules: (machineId: string, req: UpdateMachineRequest) =>
      request(MachineRowSchema, 'PATCH', API_PATHS.machine(encodeURIComponent(machineId)), req),

    revokeMachine: (machineId: string) =>
      request(OkResponseSchema, 'POST', API_PATHS.machineRevoke(encodeURIComponent(machineId)), {}),

    createEnrollmentToken: () =>
      request(EnrollmentTokenCreatedSchema, 'POST', API_PATHS.machineEnrollmentTokens, {}),

    // UX-16: Web Push.
    pushVapidPublicKey: () =>
      request(PushVapidPublicKeyResponseSchema, 'GET', API_PATHS.pushVapidPublicKey),

    pushSubscribe: (req: PushSubscribeRequest) =>
      request(OkResponseSchema, 'POST', API_PATHS.pushSubscriptions, req),

    pushUnsubscribe: (req: PushUnsubscribeRequest) =>
      request(OkResponseSchema, 'DELETE', API_PATHS.pushSubscriptions, req),

    pushTest: () => request(PushTestResponseSchema, 'POST', API_PATHS.pushTest, {}),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
