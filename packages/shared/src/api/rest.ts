import { z } from 'zod';
import {
  BoardColumnSchema,
  CardBadgeSchema,
  InputRequestKindSchema,
  IsoDateTimeSchema,
  JsonObjectSchema,
  MachineAlertKindSchema,
  MachineStatusSchema,
  SessionStatusSchema,
  DEFAULT_TICKET_PRIORITY,
  TicketPrioritySchema,
  TicketStatusSchema,
  UuidSchema,
  GITHUB_PR_URL_RE,
  isGithubPrUrl,
  type BoardColumn,
  type CardBadge,
  type InputRequestKind,
  type SessionStatus,
  type TicketStatus,
} from '../domain.js';
import { StructuralChangeSchema } from '../advisor/proposal.js';
import { AgentRuntimeSchema } from '../agents/runtime.js';
import { machineLostMarkOf } from '../engine/machine-lost.js';
import { pausedMarkOf } from '../engine/pause.js';
import { watchRuntime } from '../engine/watch.js';
import { shortTicketId } from '../engine/concurrency.js';
import { PR_CONTEXT_KEY, REVIEW_CONTEXT_KEY, STEP_CONTEXT_KEY } from '../engine/review.js';
import { CHECK_CONFIG_KEY, RETRY_CHECKS } from '../engine/setup-failure.js';
import {
  ConditionStatusSchema,
  ConditionStatusValueSchema,
  GateStepSchema,
  isNamedMove,
  MACHINE_LOST_KIND,
  machineLostCanContinue,
  machineLostContinueTitle,
  StateEnteredPayloadSchema,
  type ApplyIgnoreReason,
  type ApplyRejectReason,
  type GateStep,
} from '../engine/types.js';
import { QaResultSchema, QaVerdictSchema } from '../engine/qa.types.js';
import { GitShaSchema, PR_FILES_MAX, PrFilePathSchema, PrUrlSchema } from '../protocol/actions.js';
import { QuestionOptionsSchema } from '../protocol/question-options.js';
import {
  BACKLOG_COLUMN_ID,
  QUEUED_COLUMN_ID,
  stateTitle,
  type BoardColumnInfo,
} from '../workflow/conductor.js';
import { REPO_CHECKS_MAX } from '../workflow/repo-checks.js';
import {
  ApprovalIdSchema,
  CONDUCTOR_WORKFLOW_ID,
  EntryCheckSchema,
  RETURN_TO,
  StateNameSchema,
  TicketKindSchema,
  TicketSizeSchema,
  TicketBaseSchema,
  SessionBaseSchema,
  MoveActorSchema,
  MoveCauseSchema,
  NotifyDecisionSchema,
  WorkflowDefinitionSchema,
  conditionEnabled,
  conditionLabel,
  type SessionBase,
  type TicketBase,
  type TicketKind,
  type TicketSize,
  type TransitionRequires,
  type WorkflowDefinition,
} from '../workflow/schema.js';
import {
  HumanTransitionOptionSchema,
  humanTransitionOptions,
  transitionObject,
  transitionTitle,
  type HumanTransitionOption,
} from '../workflow/transition-rules.js';
import { ATTACHMENTS_PER_TICKET_MAX, AttachmentDtoSchema } from './attachments.js';
import { OutputChunkSchema } from './output.js';
import { TicketProposalSchema } from './proposals.js';
import { TicketPageSchema } from './pages.js';
import { requirementsOfContext, requirementsProgress } from '../engine/requirements.js';
import {
  PERMISSION_MESSAGE_MAX,
  PERMISSION_RULE_MAX,
  PermissionBehaviorSchema,
  PermissionInputSchema,
  PermissionScopeSchema,
  PermissionSuggestionsSchema,
  PermissionToolSchema,
} from '../protocol/ws.js';

// REST DTOs for UI ↔ orchestrator (03 §REST). Implemented by M1-T08, consumed by M1-T09.

export const API_PATHS = {
  board: '/api/board',
  /** GET ?cursor=&limit= → BoardColumnPage: a terminal column's next page (`board-page.ts`); callers escape `id`. */
  boardColumn: (id: string) => `/api/board/columns/${id}`,
  session: (id: string) => `/api/sessions/${id}`,
  sessionInput: (id: string) => `/api/sessions/${id}/input`,
  sessionApprove: (id: string) => `/api/sessions/${id}/approve`,
  sessionCancel: (id: string) => `/api/sessions/${id}/cancel`,
  sessionMessages: (id: string) => `/api/sessions/${id}/messages`,
  /** ADR-0011: a human takes a transition (TransitionSessionRequest). */
  sessionTransition: (id: string) => `/api/sessions/${id}/transition`,
  /** "Start fresh conversation…" (FreshConversationRequest; 10-contracts §Fresh conversation). */
  sessionFreshConversation: (id: string) => `/api/sessions/${id}/fresh-conversation`,
  /** ADR-0041: overrule the answer conductor gave on a human's behalf. */
  sessionOverrule: (id: string) => `/api/sessions/${id}/overrule`,
  /** ADR-0045: PUT → set the ticket's requirements checklist, or apply the agent's proposal. */
  sessionRequirements: (id: string) => `/api/sessions/${id}/requirements`,
  /** ADR-0008: the session's history from Claude's own transcript on its machine. */
  sessionTranscript: (id: string) => `/api/sessions/${id}/transcript`,
  /** ADR-0008: reopen a finished ticket by resuming the same Claude conversation. */
  sessionReopen: (id: string) => `/api/sessions/${id}/reopen`,
  /** ADR-0023: GET → PermissionRequestListResponse (the session's permission prompts). */
  sessionPermissionRequests: (id: string) => `/api/sessions/${id}/permission-requests`,
  /** ADR-0023: POST PermissionDecisionRequest → PermissionRequestDto. `:id` is the request_id. */
  permissionDecision: (id: string) => `/api/permission-requests/${id}/decision`,
  /**
   * POST CreateTicketRequest → 201 TicketDto. UXR-85: GET `?q=&status=&limit=&cursor=`
   * (TicketSearchQuery) → TicketSearchResponse, the account's tickets of any status.
   */
  tickets: '/api/tickets',
  /**
   * 06 §Queue order: PUT ReorderQueueRequest → QueueOrderResponse (the listed ready tickets first,
   * in that order); DELETE `{}` → QueueOrderResponse (back to priority order).
   */
  queueOrder: '/api/queue/order',
  /** GET → TicketDetail; PATCH UpdateTicketRequest → TicketDetail (ticket_editable per column). */
  ticket: (id: string) => `/api/tickets/${id}`,
  /** POST ApproveProposalRequest → ApproveProposalResponse (201 created, 200 already approved). */
  ticketProposalApprove: (id: string) => `/api/tickets/${id}/proposals/approve`,
  /** POST DismissProposalRequest → TicketProposal. */
  ticketProposalDismiss: (id: string) => `/api/tickets/${id}/proposals/dismiss`,
  /** POST CancelTicketRequest → 202 OkResponse (UXR-86: cancels a queued ticket too). */
  ticketCancel: (id: string) => `/api/tickets/${id}/cancel`,
  /** POST ReopenTicketRequest → 202 OkResponse (a cancelled queued ticket, or a finished one). */
  ticketReopen: (id: string) => `/api/tickets/${id}/reopen`,
  /** 06 §Backlog: a session-less queued ticket → the Backlog (no machine claims it). */
  ticketBacklog: (id: string) => `/api/tickets/${id}/backlog`,
  /** 06 §Backlog: a backlog ticket → the queue (`ready`). */
  ticketEnqueue: (id: string) => `/api/tickets/${id}/enqueue`,
  /**
   * ADR-0048: POST PauseTicketRequest → 202 OkResponse. Any non-terminal ticket: its session →
   * `paused` (nothing runs, no machine slot); a session-less queued one → the Backlog.
   */
  ticketPause: (id: string) => `/api/tickets/${id}/pause`,
  /** ADR-0048: POST → 202 OkResponse. A paused ticket back where it stopped; a backlog one → queue. */
  ticketResume: (id: string) => `/api/tickets/${id}/resume`,
  /**
   * ADR-0039: PUT SetSkipPermissionsRequest → TicketDetail, in any column (not `editable`-gated).
   * Turning it on also allows the session's pending permission prompts.
   */
  ticketSkipPermissions: (id: string) => `/api/tickets/${id}/skip-permissions`,
  ticketAgentRuntime: (id: string) => `/api/tickets/${id}/agent-runtime`,
  /**
   * POST the file's raw bytes (`application/octet-stream`, name in `x-conductor-filename`) →
   * 201 AttachmentDto, not linked to a ticket yet (06 §Attachments).
   */
  attachments: '/api/attachments',
  /** DELETE `{}` → OkResponse (while unlinked, or while its ticket is editable). */
  attachment: (id: string) => `/api/attachments/${id}`,
  /** GET → the attachment's bytes (its sniffed content-type). */
  attachmentContent: (id: string) => `/api/attachments/${id}/content`,
  /** GET → the bytes, for the daemon of a machine working the ticket (machine credential). */
  daemonAttachmentContent: (id: string) => `/api/daemon/attachments/${id}/content`,
  /**
   * POST the raw bytes of a file the session's agent captured (machine credential; name in
   * `x-conductor-filename`, caption in `x-conductor-caption`) → 201 AttachmentDto linked to the
   * ticket, 200 when the session already attached the same bytes (06 §Attachments).
   */
  daemonSessionAttachments: (sessionId: string) => `/api/daemon/sessions/${sessionId}/attachments`,
  /**
   * ADR-0038: POST PublishPageRequest for the session's agent's `publish_page` (machine
   * credential) → 201 PublishPageResponse.
   */
  daemonSessionPages: (sessionId: string) => `/api/daemon/sessions/${sessionId}/pages`,
  /**
   * ADR-0047: POST SaveMemoryRequest for the session's agent's `save_memory` (machine credential)
   * → 201 SaveMemoryResponse (saved for the session's account; the same name again updates it).
   */
  daemonSessionMemories: (sessionId: string) => `/api/daemon/sessions/${sessionId}/memories`,
  /**
   * POST SetBranchRequest for the session's agent's `set_branch` (machine credential) → 200
   * SetBranchResponse; 409 while the branch is published (10-contracts §Set branch).
   */
  daemonSessionBranch: (sessionId: string) => `/api/daemon/sessions/${sessionId}/branch`,
  /** ADR-0047: GET → Memory[] (the signed-in account's saved agent memories, newest first). */
  memories: '/api/memories',
  /** ADR-0047: DELETE → 204 (one of the account's memories; another account's id is 404). */
  memory: (id: string) => `/api/memories/${id}`,
  /**
   * R4: POST RunGateRequest for the session's agent's `run_gate` (machine credential) → 201
   * RunGateSpec (the checks to run; the call is recorded as a `self_check_run`).
   */
  daemonSessionGate: (sessionId: string) => `/api/daemon/sessions/${sessionId}/gate`,
  /** R4: POST RunGateResult → OkResponse (the run's outcome, by `run_id`; once per run). */
  daemonSessionGateResult: (sessionId: string) => `/api/daemon/sessions/${sessionId}/gate-result`,
  /** ADR-0038: GET → HostedPage[] (the ticket's conductor-hosted pages, newest first). */
  ticketPages: (id: string) => `/api/tickets/${id}/pages`,
  /** ADR-0038: POST {} → SharePageResponse (mints the page's share link once; idempotent). */
  pageShare: (id: string) => `/api/pages/${id}/share`,
  /** ADR-0038: GET → the hosted page's HTML (a session, or `?t=<share token>`). Not under /api. */
  page: (id: string) => `/p/${id}`,
  workflows: '/api/workflows',
  workflow: (id: string) => `/api/workflows/${id}`,
  /**
   * UXR-87: the newer shipped default of a workflow (only `conductor` has one). GET →
   * WorkflowDefaultResponse (404 when none is available); POST `{base_version}` (the caller's own
   * account, M2-T12) saves it as the next version, like MCP `adopt_default_workflow` → 201
   * SaveWorkflowResponse, 403 forbidden, 409 conflict / approval_weakened.
   */
  workflowDefault: (id: string) => `/api/workflows/${id}/default`,
  machines: '/api/machines',
  /** UX-13a: GET → TeamResponse (the signed-in account's agent team). */
  team: '/api/team',
  /** GET → RepoListResponse (the create-ticket form's repo suggestions, most used first). */
  repos: '/api/repos',
  /**
   * ADR-0030: GET → RepoChecksListResponse, or with `?repo=` RepoChecksDetail; PUT
   * PutRepoChecksRequest → RepoChecksDto; DELETE DeleteRepoChecksRequest → OkResponse.
   */
  repoChecks: '/api/repo-checks',
  /** UXR-80: GET `?repo=&limit=` → RepoCheckRunsResponse (the last runs of each of its checks). */
  repoCheckRuns: '/api/repo-checks/runs',
  /** UXR-80: GET → RepoChecksHealthResponse (recent check results per repo). */
  repoChecksHealth: '/api/repo-checks/health',
  /**
   * R11 (ADR-0037 Q1 amended): GET → GithubWebhookStatus (the signed-in account's webhook URL,
   * whether a secret is set, the last delivery). Never returns the secret.
   */
  githubWebhook: '/api/github-webhook',
  /** R11: POST `{}` → GithubWebhookSecretCreated (a new secret, shown once; the old one stops working). */
  githubWebhookSecret: '/api/github-webhook/secret',
  /**
   * R11: public, signed with the account's secret (`X-Hub-Signature-256`). POST a GitHub
   * `check_run` / `check_suite` / `pull_request` / `pull_request_review` delivery (JSON) → 202
   * GithubWebhookAck. A matching session's next check comes forward to now; nothing is decided here.
   */
  githubWebhookDelivery: (accountId: string) => `/api/webhooks/github/${accountId}`,
  /** ADR-0032: GET → ScheduleListResponse; POST CreateScheduleRequest → 201 ScheduleDto. */
  schedules: '/api/schedules',
  /** ADR-0032: GET → ScheduleDto; PATCH UpdateScheduleRequest → ScheduleDto; DELETE `{}` → OkResponse. */
  schedule: (id: string) => `/api/schedules/${id}`,
  /** ADR-0032: POST RunScheduleRequest → 201 RunScheduleResponse (a run now). */
  scheduleRun: (id: string) => `/api/schedules/${id}/run`,
  /** ADR-0033 P3: GET `?status=&cursor=` → ChangeProposalListResponse. */
  changeProposals: '/api/change-proposals',
  /** ADR-0033 P3: GET → ChangeProposalDetail. */
  changeProposal: (id: string) => `/api/change-proposals/${id}`,
  /** ADR-0033 P3: POST `{}` → ChangeProposalDetail (applied), or 403/409. */
  changeProposalApply: (id: string) => `/api/change-proposals/${id}/apply`,
  /** ADR-0033 P3: POST `{}` → ChangeProposalDetail (rejected). */
  changeProposalReject: (id: string) => `/api/change-proposals/${id}/reject`,
  /** ADR-0033 P3: POST `{}` → ChangeProposalDetail (with `review`). */
  changeProposalReview: (id: string) => `/api/change-proposals/${id}/review`,
  /** UXR-84: GET `?window_days=&group_by=&repo=&workflow_id=` → ProcessMetricsResponse. */
  insightsMetrics: '/api/insights/metrics',
  /** UXR-84: GET `?window_days=&repo=&workflow_id=&cursor=` → FindingsResponse. */
  insightsFindings: '/api/insights/findings',
  /** UXR-84: GET `?window_days=&repo=&workflow_id=` → ProcessReportResponse. */
  insightsReport: '/api/insights/report',
  /** UXR-84: GET → SessionInsightResponse (`:id` is the session id), or 404. */
  insightSession: (id: string) => `/api/insights/sessions/${id}`,
  boardStream: '/api/stream/board',
  sessionOutputStream: (id: string) => `/api/stream/sessions/${id}/output`,
  /** Daemon ↔ orchestrator WebSocket (03), served on the same HTTP server as the API. */
  daemonWs: '/ws/daemon',

  // M2-T01: accounts and web auth (10-contracts §Accounts and web auth). Every path the server
  // serves is listed here: the route-matrix test (M2-T21) is generated from `apiPathTemplates()`.
  /** POST LoginRequest → MeResponse + cookie. */
  authLogin: '/auth/login',
  /** POST `{}` → OkResponse; deletes the session and clears the cookie. */
  authLogout: '/auth/logout',
  /** GET → MeResponse. */
  authMe: '/api/me',
  /** POST SignupRequest → 201 MeResponse + cookie. */
  authSignup: '/auth/signup',
  /** GET → InvitePreview. */
  authInvitePreview: (token: string) => `/auth/invites/${token}`,
  /** POST ResetRequest → OkResponse. */
  authReset: '/auth/reset',
  /** POST PasswordChangeRequest → OkResponse. */
  authPassword: '/auth/password',
  /** Admin only. GET → InviteRow[]; POST CreateInviteRequest → 201 InviteCreated. */
  adminInvites: '/api/admin/invites',
  /** Admin only. DELETE → OkResponse (revokes the invite). */
  adminInvite: (id: string) => `/api/admin/invites/${id}`,
  /** Admin only. GET → AdminUserRow[]. */
  adminUsers: '/api/admin/users',
  /** Admin only. POST `{}` → 201 ResetLinkCreated. */
  adminUserResetLink: (id: string) => `/api/admin/users/${id}/reset-link`,
  /** Admin only. POST `{}` → OkResponse; revokes the user's sessions and machine credentials. */
  adminUserDisable: (id: string) => `/api/admin/users/${id}/disable`,
  /** Admin only. POST `{}` → OkResponse; clears the email's login lock. */
  adminUserUnlock: (id: string) => `/api/admin/users/${id}/unlock`,
  /** Public (token-authenticated). POST EnrollRequest → 201 EnrollResponse. */
  machinesEnroll: '/api/machines/enroll',
  /** POST `{}` → 201 EnrollmentTokenCreated. */
  machineEnrollmentTokens: '/api/machines/enrollment-tokens',
  /** GET → MachineDetail; PATCH UpdateMachineRequest → MachineRow. */
  machine: (id: string) => `/api/machines/${id}`,
  /** POST `{}` → OkResponse; revokes the machine (socket closed with 4001). */
  machineRevoke: (id: string) => `/api/machines/${id}/revoke`,
  /**
   * POST `{}` → 204; sets the alert's `cleared_at` (the machine's owner only). 404 for an unknown
   * alert or another account's.
   */
  machineAlertClear: (id: string) => `/api/machines/alerts/${id}/clear`,
  /** Public. GET → the install script (`text/x-shellscript`). */
  installScript: '/install.sh',
  /** Public. GET → the Windows install script (`text/plain`, for `irm … | iex`; MW-T11). */
  installScriptWindows: '/install.ps1',
  /** Public. GET → the daemon tarball (and its `.sha256`), only the built names. */
  daemonDownload: (file: string) => `/downloads/${file}`,
  /** Public. GET → `{ok, db, version}`; 503 when the DB ping fails. */
  healthz: '/healthz',

  // UX-15: Web Push (10-contracts §Web Push). Every route is 404 `push_disabled` without VAPID.
  /** GET → PushVapidPublicKeyResponse. */
  pushVapidPublicKey: '/api/push/vapid-public-key',
  /** POST PushSubscribeRequest → 201 OkResponse (upsert by endpoint); DELETE PushUnsubscribeRequest → OkResponse. */
  pushSubscriptions: '/api/push/subscriptions',
  /** POST `{}` → PushTestResponse ("Notifications are on" to the caller's subscriptions). */
  pushTest: '/api/push/test',

  // ADR-0028: OAuth 2.1 for the MCP endpoint. Called by MCP clients, not the SPA: public.
  /** POST JSON-RPC (MCP Streamable HTTP, stateless) with `Authorization: Bearer`; GET/DELETE → 405. */
  mcp: '/mcp',
  /** POST RFC 7591 client metadata → 201 the registered public client. */
  oauthRegister: '/oauth/register',
  /** GET → sign-in redirect or the consent page; POST (the consent form) → 302 to the client. */
  oauthAuthorize: '/oauth/authorize',
  /** POST (form-encoded) `authorization_code` + PKCE or `refresh_token` → the token response. */
  oauthToken: '/oauth/token',
  /** GET → RFC 8414 authorization server metadata. */
  wellKnownAuthServer: '/.well-known/oauth-authorization-server',
  /** GET → RFC 9728 protected resource metadata. */
  wellKnownProtectedResource: '/.well-known/oauth-protected-resource',
  /** GET → the same, at the path-suffixed form for `/mcp`. */
  wellKnownProtectedResourceMcp: '/.well-known/oauth-protected-resource/mcp',
} as const;

/**
 * Every API_PATHS entry as a route template: parameterised entries are called with `:<param>`
 * (`:id`, `:token`, `:file`), so `session` → `/api/sessions/:id`. In declaration order.
 */
export function apiPathTemplates(): { key: keyof typeof API_PATHS; path: string }[] {
  return (Object.keys(API_PATHS) as (keyof typeof API_PATHS)[]).map((key) => {
    const entry: string | ((p: string) => string) = API_PATHS[key];
    if (typeof entry === 'string') return { key, path: entry };
    const param = key === 'authInvitePreview' ? 'token' : key === 'daemonDownload' ? 'file' : 'id';
    return { key, path: entry(`:${param}`) };
  });
}

/** Env var for the orchestrator's HTTP port (REST, SSE and the daemon WS). */
export const CONDUCTOR_PORT_ENV = 'CONDUCTOR_PORT';
export const DEFAULT_CONDUCTOR_PORT = 7400;

/** `CONDUCTOR_PORT` from an env map, else DEFAULT_CONDUCTOR_PORT. Throws on a non-port value. */
export function conductorPort(env: Record<string, string | undefined> = {}): number {
  const raw = env[CONDUCTOR_PORT_ENV];
  if (raw === undefined || raw === '') return DEFAULT_CONDUCTOR_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${CONDUCTOR_PORT_ENV}=${raw} is not a TCP port`);
  }
  return n;
}

// ---------------------------------------------------------------- columns (06, ADR-0010)

/** What a column shows: the implicit queue, or the type of the state it is (ADR-0010). */
export const BoardColumnKindSchema = z.enum([
  'backlog',
  'queued',
  'agent',
  'command',
  'event',
  'connector',
  'human',
  'terminal',
]);

/** Where a card goes and how it is badged. See `placeCard`. */
export interface CardPlacement {
  column: BoardColumn;
  badges: CardBadge[];
  checking: BoardChecking | null;
}

/** What `toBoardCard` needs besides the rows: the board's columns and the session's definition. */
export interface CardView {
  /** `boardColumns(<latest conductor definition>)`: Queued first, then the states. */
  columns: readonly BoardColumnInfo[];
  /** The session's pinned workflow definition (state types for the fallback); null = unknown. */
  def: Pick<WorkflowDefinition, 'states'> | null;
}

/**
 * The column a state's card shows in (ADR-0010 §Board): the state itself when it is a column,
 * else (older `conductor` versions, old `m1_*` workflows) by the state's type: terminal → the
 * first terminal column (Done), human → the first human column (Needs input), event → the first
 * event column (Waiting external), agent / command / connector → `implementing` (or the last agent
 * column). Anything unresolvable also goes to the agent fallback.
 */
export function columnForState(
  columns: readonly BoardColumnInfo[],
  def: CardView['def'],
  state: string,
): BoardColumn {
  if (columns.some((c) => c.id === state && c.kind !== 'queued' && c.kind !== 'backlog')) {
    return state;
  }
  const type = def?.states[state]?.type;
  const first = (kind: BoardColumnInfo['kind']) => columns.find((c) => c.kind === kind)?.id;
  if (type === 'terminal') return first('terminal') ?? terminalColumn(columns);
  if (type === 'human') return first('human') ?? agentColumn(columns);
  if (type === 'event') return first('event') ?? agentColumn(columns);
  return agentColumn(columns);
}

function agentColumn(columns: readonly BoardColumnInfo[]): BoardColumn {
  if (columns.some((c) => c.id === 'implementing')) return 'implementing';
  return columns.filter((c) => c.kind === 'agent').at(-1)?.id ?? QUEUED_COLUMN_ID;
}

/** The Done column: the first terminal column, else the last column. */
export function terminalColumn(columns: readonly BoardColumnInfo[]): BoardColumn {
  return columns.find((c) => c.kind === 'terminal')?.id ?? columns.at(-1)?.id ?? QUEUED_COLUMN_ID;
}

/** The gate step stored in a session's `context` jsonb (ADR-0010 key, else the ADR-0009 one). */
export function stepOfContext(context: Record<string, unknown>): GateStep | null {
  const raw = context[STEP_CONTEXT_KEY] ?? context[REVIEW_CONTEXT_KEY];
  if (raw === undefined) return null;
  const parsed = GateStepSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * A move step in its conditions phase whose only unmet conditions are `pr_approvals`: the PR's
 * checks are green and it waits on reviewers, often for days. The board shows it in Waiting
 * external, not in its source column (display only; the FSM is unchanged).
 */
export function awaitingApprovalOnly(step: GateStep): boolean {
  if (step.kind !== 'move' || step.phase !== 'conditions') return false;
  // Each poll marks every condition `running`; judge it by its last answer so the card doesn't
  // jump back to its source column while an evaluation is in flight.
  const open = step.conditions.filter((c) => {
    const status = c.status === 'running' ? (c.answer ?? 'todo') : c.status;
    return status !== 'met' && status !== 'disabled';
  });
  return open.length > 0 && open.every((c) => c.type === 'pr_approvals');
}

/**
 * A card's column, badges and `checking` (ADR-0010 §Board, the one rule; 10-contracts):
 * - ticket `cancelled`, or session `failed` / `lost` → the terminal column (Done), badged
 *   `cancelled` / `failed` / `lost`;
 * - ticket `backlog` (06 §Backlog) → Backlog;
 * - no session yet, or no state yet (status `queued` / `assigned` before the first state) → Queued;
 * - in a gate step (entry requirements, or an ADR-0009 review) → its source column, badged
 *   `checking`, with `checking` = `checkingOfStep` (UX-5: label and items, not just the phase);
 *   a move whose PR waits only on approvals (`awaitingApprovalOnly`) → the first event column
 *   (Waiting external) instead, same badge;
 * - otherwise its `workflow_state` (`columnForState`).
 * `waiting_for_build_slot` is added whenever the session has it, `paused` whenever it is paused
 * (ADR-0048).
 */
export function placeCard(
  ticketStatus: TicketStatus,
  session: Pick<
    CardSessionLike,
    'status' | 'workflow_state' | 'waiting_for_build_slot' | 'context'
  > | null,
  view: CardView,
): CardPlacement {
  const badges: CardBadge[] = session?.waiting_for_build_slot ? ['waiting_for_build_slot'] : [];
  // ADR-0048: a paused session keeps its column (where it will resume), badged `paused`.
  if (session?.status === 'paused') badges.push('paused');
  const { columns, def } = view;
  if (ticketStatus === 'cancelled') {
    return { column: terminalColumn(columns), badges: [...badges, 'cancelled'], checking: null };
  }
  // 06 §Backlog: only a session-less ticket can be in the backlog; it waits there for a person.
  if (ticketStatus === 'backlog') return { column: BACKLOG_COLUMN_ID, badges, checking: null };
  if (session === null) return { column: QUEUED_COLUMN_ID, badges, checking: null };
  if (session.status === 'failed' || session.status === 'lost') {
    return { column: terminalColumn(columns), badges: [...badges, session.status], checking: null };
  }
  const step = stepOfContext(session.context);
  if (step !== null) {
    const waiting = awaitingApprovalOnly(step)
      ? columns.find((c) => c.kind === 'event')?.id
      : undefined;
    return {
      column: waiting ?? columnForState(columns, def, step.from),
      badges: [...badges, 'checking'],
      checking: checkingOfStep(def, step),
    };
  }
  if (session.workflow_state === null) return { column: QUEUED_COLUMN_ID, badges, checking: null };
  return { column: columnForState(columns, def, session.workflow_state), badges, checking: null };
}

/**
 * The PR conductor opened for the session (ADR-0010): only `context.__pr.pr_url`, which the engine
 * writes from open_pr's result, and only a `https://github.com/<o>/<r>/pull/<n>` URL. A `pr_url`
 * in an agent's result (any other key) is never shown.
 */
export function prUrlOfContext(context: Record<string, unknown>): string | null {
  const rec = context[PR_CONTEXT_KEY];
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const url = (rec as Record<string, unknown>).pr_url;
  return isGithubPrUrl(url) ? url : null;
}

// ---------------------------------------------------------------- DTOs

export const InputRequestDtoSchema = z.object({
  id: UuidSchema,
  session_id: UuidSchema,
  kind: InputRequestKindSchema,
  question: z.string(),
  created_at: IsoDateTimeSchema,
  answer: z.string().nullable(),
  answered_by: z.string().nullable(),
  answered_at: IsoDateTimeSchema.nullable(),
  /**
   * UX-4: the named transition whose move opened the request, e.g. `personal_pr_ready_for_review`
   * (the board shows a review request, not a question); null for a fallback, budget or
   * failed-step route. Absent ≡ unknown (older servers).
   */
  origin_transition: z.string().nullable().optional(),
  /**
   * UX-4: a gate step (entry, review or move) could not finish and routed to a human, e.g. open_pr
   * failed. Absent ≡ false.
   */
  step_failed: z.boolean().optional(),
  /**
   * Questions UX (06 §Agent question options): the clickable choices the agent attached to its
   * `ask_user` question. Absent or null ≡ none (type an answer).
   */
  options: QuestionOptionsSchema.nullable().optional(),
  /**
   * ADR-0037 P6: the notify policy's decision for the move that opened the request
   * (`input_request.notify`). A `silent` request opens no in-tab notification, matching Web Push.
   * Absent or null ≡ legacy mode (no workflow `notify` policy) or an older server: it notifies.
   */
  notify: NotifyDecisionSchema.nullable().optional(),
  /**
   * ADR-0041: the agent's recommended answer conductor delivers at `default_at` if no human
   * answers first. Absent or null ≡ no default (the request waits for a human).
   */
  default_answer: z.string().nullable().optional(),
  default_at: IsoDateTimeSchema.nullable().optional(),
});
export type InputRequestDto = z.infer<typeof InputRequestDtoSchema>;

/**
 * UX-5: one item of the step conductor is running: a check (by name), the review, an action or a
 * condition, in run order. `passed` is the checklist's `met`; the other statuses are the same.
 * TD-152: no per-item duration yet; persisted check runs with durations come with M2c (ADR-0019).
 */
export const BoardCheckingItemSchema = z.object({
  label: z.string(),
  /** ADR-0037 P4 adds `held` (the "One at a time" line, first). */
  kind: z.enum(['held', 'check', 'review', 'action', 'condition']),
  status: z.enum([
    'todo',
    'running',
    'passed',
    'failed',
    'pending',
    'disabled',
    'unsupported',
    'skipped',
  ]),
  /** Hover text (the review's requirements, a condition's evidence), or null. */
  detail: z.string().nullable(),
});
export type BoardCheckingItem = z.infer<typeof BoardCheckingItemSchema>;

/**
 * ADR-0010: the card is checking the requirements to enter `to` (still in its source column).
 * `phase`: `checks` (commands), `review` (the reviewer agent) or `actions` (e.g. open_pr).
 * UX-5 adds `label`, `transition`, `items` and `current` (`checkingOfStep`): what conductor is
 * running, so the board doesn't show a "running" agent. Optional: older servers omit them.
 */
export const BoardCheckingSchema = z.object({
  to: StateNameSchema,
  /** The target's column title. */
  title: z.string(),
  /**
   * ADR-0011 adds `conditions` (a move step waiting on external conditions); ADR-0037 P4 adds
   * `held` (queued behind other tickets in flight on the same repo, `hold`).
   */
  phase: z.enum(['held', 'checks', 'review', 'actions', 'conditions']),
  /** UX-5: e.g. "Checks before PR ready for review" ("Review before …" for an ADR-0009 review). */
  label: z.string().optional(),
  /** UX-5: the move's transition name (an entry step or ADR-0009 review: the outcome). */
  transition: z.string().nullable().optional(),
  /** UX-5: the step's items in run order; [] when the definition is unknown. */
  items: z.array(BoardCheckingItemSchema).optional(),
  /** UX-5: index in `items` of the running item, else null. */
  current: z.number().int().nonnegative().nullable().optional(),
  /**
   * UXR-75: where the step's checks come from: `repo` = the ticket repo's check override
   * (ADR-0030, pinned on the step), `workflow` = the transition's own. Absent = unknown (older
   * servers).
   */
  checks_source: z.enum(['workflow', 'repo']).optional(),
  /**
   * ADR-0037 P4: while `phase` is `held`, the short ids (`shortTicketId`) of the tickets it waits
   * behind (oldest first; [] until the first check) and since when. Absent otherwise.
   */
  hold: z.object({ behind: z.array(z.string()), since: z.string() }).optional(),
});
export type BoardChecking = z.infer<typeof BoardCheckingSchema>;

/**
 * ADR-0011: one line of a pending move's "waiting for" checklist: a check (by name), the review,
 * an action, or a condition (its label, with the observed value in parentheses when known, e.g.
 * "PR approved (0/1)"). Status: ConditionStatusValue (`todo` → `running` → `met`; conditions also
 * `pending` / `failed` / `disabled` / `unsupported`). `detail`: hover text (evidence), or null.
 */
export const BoardPendingItemSchema = z.object({
  label: z.string(),
  status: ConditionStatusValueSchema,
  detail: z.string().nullable(),
});
export type BoardPendingItem = z.infer<typeof BoardPendingItemSchema>;

/**
 * ADR-0011: the card is in a gate step, still in its source column. Supersedes `checking` (kept
 * one release, filled from the same step). `transition`: the move's name (an ADR-0010 entry step
 * or ADR-0009 review: the outcome); `title`: the transition's title (entry / review: the target
 * column's title); `items` in run order (checks, review, actions, conditions); `note`: e.g.
 * CONDITIONS_NO_MACHINE_NOTE, or null.
 */
export const BoardPendingSchema = z.object({
  transition: z.string(),
  to: StateNameSchema,
  title: z.string(),
  items: z.array(BoardPendingItemSchema),
  note: z.string().nullable(),
});
export type BoardPending = z.infer<typeof BoardPendingSchema>;

/**
 * M2 (ADR-0013 §Routing): why a Queued card waits. What no online machine of the account has:
 * the repo (`missing_repo`), then the capability keys (e.g. `cli:az:authed`). `exclusive_to`: the
 * names of the only machines that may take it, when none of them is online: those whose
 * `repo_exclusive` claims the repo, or the ticket's own machines (`repo_allow_machines`);
 * `excluded_by_rule`: every online machine with the repo is excluded by its own `repo_allow`.
 */
export const BoardCardRoutingSchema = z.object({
  missing_repo: z.string().optional(),
  missing_capabilities: z.array(z.string()),
  excluded_by_rule: z.literal(true).optional(),
  exclusive_to: z.array(z.string()).optional(),
});
export type BoardCardRouting = z.infer<typeof BoardCardRoutingSchema>;

/** M2 (ADR-0013, U-060): an open machine alert on the card's session, e.g. `.git` changed. */
export const BoardCardAlertSchema = z.object({
  kind: MachineAlertKindSchema,
  files: z.array(z.string()),
  at: IsoDateTimeSchema,
});
export type BoardCardAlert = z.infer<typeof BoardCardAlertSchema>;

/**
 * ADR-0020 §5: an active approval on a button (or in a 409 `approval_required`): its id and
 * label, and the PR's changed files that matched its globs (all of them when the file list was
 * truncated).
 */
export const ApprovalNeededSchema = z.object({
  id: ApprovalIdSchema,
  label: z.string().max(60),
  files: z.array(PrFilePathSchema).max(PR_FILES_MAX),
});
export type ApprovalNeeded = z.infer<typeof ApprovalNeededSchema>;

/**
 * A card button: HumanTransitionOption plus ADR-0020's `approvals` (the active ones; the button
 * stays disabled until each is ticked, and the request carries their ids) and `text` (the
 * transition's `text`: `required` asks for text first). Both optional: absent ≡ none / today's
 * `needs_text`. Filled by M2r-T08.
 */
export const BoardHumanTransitionSchema = HumanTransitionOptionSchema.extend({
  approvals: z.array(ApprovalNeededSchema).max(5).optional(),
  text: z.enum(['required', 'optional']).optional(),
});
export type BoardHumanTransition = z.infer<typeof BoardHumanTransitionSchema>;

/** ADR-0020 §7: the card's QA line ("QA pass", "QA fail (round n/3)"), from `context.__qa`. */
export const BoardCardQaSchema = z.object({
  /** null while the round's QA is running. */
  verdict: QaVerdictSchema.nullable(),
  round: z.number().int().min(1),
  max_rounds: z.number().int().min(1),
});
export type BoardCardQa = z.infer<typeof BoardCardQaSchema>;

/** ADR-0020 §6: conductor's PR and how it ended, from `context.__pr`. */
export const BoardCardPrSchema = z.object({
  url: PrUrlSchema,
  merged: z.boolean(),
  closed: z.boolean(),
});
export type BoardCardPr = z.infer<typeof BoardCardPrSchema>;

/**
 * ADR-0023: a session sub-status. Not a `session.status` and not an FSM transition: the session
 * stays `running` in its state while it holds. `needs_permission`: the agent waits on a permission
 * prompt (`BoardCard.permission` says which). Unknown values from a newer server read as null.
 */
export const SessionSubStatusSchema = z.enum(['needs_permission']);
export type SessionSubStatus = z.infer<typeof SessionSubStatusSchema>;

/** Cap on `PermissionRequestDto.summary` / `BoardCardPermission.summary` (characters). */
export const PERMISSION_SUMMARY_MAX = 500;

/**
 * ADR-0023: the one-line view of a prompt's input for a card: the Bash `command`, else the
 * `file_path`, `path`, `url` or `pattern`, else the input's JSON; cut to PERMISSION_SUMMARY_MAX
 * characters with "…". The drawer shows the whole input.
 */
export function permissionSummary(input: Record<string, unknown>): string {
  const field = ['command', 'file_path', 'path', 'url', 'pattern']
    .map((k) => input[k])
    .find((v): v is string => typeof v === 'string' && v.length > 0);
  const text = field ?? JSON.stringify(input);
  return text.length <= PERMISSION_SUMMARY_MAX
    ? text
    : `${text.slice(0, PERMISSION_SUMMARY_MAX - 1)}…`;
}

/**
 * ADR-0023: the card's "Needs permission" panel, set exactly when `sub_status` is
 * `needs_permission`: the oldest pending request (the one the buttons answer) and how many are
 * pending (Claude can ask for more than one tool call at once).
 */
export const BoardCardPermissionSchema = z.object({
  request_id: UuidSchema,
  tool: PermissionToolSchema,
  summary: z.string().max(PERMISSION_SUMMARY_MAX),
  expires_at: IsoDateTimeSchema,
  pending_count: z.number().int().min(1),
});
export type BoardCardPermission = z.infer<typeof BoardCardPermissionSchema>;

/** ADR-0032: a ticket's schedule (TicketDto / BoardCard `schedule`); null = not from a schedule. */
export const TicketScheduleRefSchema = z.object({ id: UuidSchema, name: z.string() });
export type TicketScheduleRef = z.infer<typeof TicketScheduleRefSchema>;

/**
 * ADR-0037 P1 (T6): the watch of the human / event state a card waits in: its checklist (the
 * last answer per condition, in declared order), a note (no machine, the last check failed),
 * and when it checked last and checks next.
 */
export const BoardWatchingSchema = z.object({
  state: z.string(),
  conditions: z.array(ConditionStatusSchema),
  note: z.string().nullable(),
  last_checked_at: IsoDateTimeSchema.nullable(),
  next_check_at: IsoDateTimeSchema.nullable(),
});
export type BoardWatching = z.infer<typeof BoardWatchingSchema>;

/** One card. A ticket with no session yet has `session_id: null` and `status: null`. */
export const BoardCardSchema = z.object({
  ticket_id: UuidSchema,
  session_id: UuidSchema.nullable(),
  title: z.string(),
  external_ref: z.string().nullable(),
  repo: z.string(),
  priority: z.number().int(),
  workflow_id: z.string(),
  workflow_state: z.string().nullable(),
  /**
   * UXR-30: the title of `workflow_state` in the session's pinned definition (`stateTitle`: its
   * `title`, else the name humanized). null when there is no state, the state is a synthetic
   * gate-step / review label, or the definition is unknown; absent ≡ an older server.
   */
  state_title: z.string().nullable().optional(),
  status: SessionStatusSchema.nullable(),
  /** A column id of `BoardResponse.columns` (ADR-0010: `queued` or a state name). */
  column: BoardColumnSchema,
  badges: z.array(CardBadgeSchema),
  /**
   * In a gate step: what conductor is checking (ADR-0010; UX-5 adds its label and items, what the
   * board shows instead of a running agent); null otherwise. `pending` is the waiting-for view.
   */
  checking: BoardCheckingSchema.nullable().default(null),
  /** ADR-0011: `ticket.kind`; null = not set (tickets from before M1b). */
  kind: TicketKindSchema.nullable().default(null),
  /** ADR-0037 §4 (C2): `ticket.size` (S / M / L); null = not set. Absent ≡ null (older servers). */
  size: TicketSizeSchema.nullable().default(null),
  /**
   * ADR-0039 (FR-7): the base the session's branch started from (`session.base_ref`, B2 fills it);
   * null before a start, or for a session started before B2. Absent ≡ null (older servers).
   */
  base_ref: SessionBaseSchema.nullable().default(null),
  /**
   * ADR-0039: `ticket.base`, the ticket's own base (a name in the workflow's `bases`, or
   * `{ref, pr_into?}`); null = the workflow's `base_default`. Absent ≡ null (older servers).
   */
  base: TicketBaseSchema.nullable().default(null),
  /** ADR-0011: in a gate step, its live checklist (`pendingOfStep`); null otherwise. */
  pending: BoardPendingSchema.nullable().default(null),
  /** ADR-0037 P1: waiting in a watched state, the watch's last result; null otherwise. */
  watching: BoardWatchingSchema.nullable().default(null),
  /**
   * ADR-0011: one button per human-actor transition out of the current state, for the ticket's
   * kind (`humanTransitionOptions`). Filled only while the session is `needs_input` in a human
   * state or `waiting_external` in an event state, outside a gate step; else []. Each posts
   * `TransitionSessionRequest {name, text}` (text required when `needs_text`).
   */
  human_transitions: z.array(BoardHumanTransitionSchema).default([]),
  /** The pull request conductor opened for it (`open_pr`, ADR-0010), if any. */
  pr_url: z.string().regex(GITHUB_PR_URL_RE).nullable().catch(null),
  machine_id: z.string().nullable(),
  spend_usd: z.number().nonnegative(),
  /** Open input request (needs-input cards): the question badge. */
  input_request: InputRequestDtoSchema.nullable(),
  created_at: IsoDateTimeSchema,
  /** Last activity (Done sort, the card's age label). */
  updated_at: IsoDateTimeSchema,
  /**
   * 06 §Queue order: the ticket's hand-set place in the queue (1 = picked up first). null / absent
   * ≡ not reordered by hand: after every ranked ticket, by priority then age.
   */
  queue_position: z.number().int().positive().nullable().optional(),
  /** M2: Queued cards only, when no online machine can take it; absent otherwise. */
  routing: BoardCardRoutingSchema.optional(),
  /** M2: open alerts of the card's session; absent ≡ none. */
  alerts: z.array(BoardCardAlertSchema).optional(),
  /** ADR-0020: the QA round and verdict while the session has `context.__qa`; absent ≡ none. */
  qa: BoardCardQaSchema.optional(),
  /** ADR-0020: conductor's PR, merged / closed; absent ≡ no PR (`pr_url` stays for older UIs). */
  pr: BoardCardPrSchema.optional(),
  /**
   * ADR-0045: how many of the ticket's requirements the latest reviews found met, while the
   * session has a checklist (`context.__requirements`); `proposed` while an agent's change waits
   * for a human. Absent ≡ no checklist.
   */
  requirements: z
    .object({
      met: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      proposed: z.boolean(),
    })
    .optional(),
  /**
   * ADR-0023: the session's sub-status; absent / null ≡ none. `status` and `column` don't change
   * while it is set.
   */
  sub_status: SessionSubStatusSchema.nullable().optional().catch(null),
  /** ADR-0023: set exactly when `sub_status` is `needs_permission`; absent ≡ none. */
  permission: BoardCardPermissionSchema.optional(),
  /**
   * UX-13a: the name of the teammate working the ticket (`ticket.agent_id`, set by the claim).
   * null / absent ≡ not assigned yet (queued, or a ticket from before UX-13a).
   */
  agent_name: z.string().nullable().optional(),
  /** ADR-0032: the schedule that created the ticket; null / absent ≡ none. */
  schedule: TicketScheduleRefSchema.nullable().optional(),
  /**
   * ADR-0048 / ADR-0050: while the session is `paused`, why (`reason`, null when none was given),
   * whether a Claude usage limit paused it, and when conductor resumes it by itself (`resumes_at`;
   * null = only a human resumes it). Absent ≡ not paused (or an older server).
   */
  paused: z
    .object({
      reason: z.string().nullable(),
      usage_limit: z.boolean(),
      resumes_at: IsoDateTimeSchema.nullable(),
    })
    .optional(),
  /**
   * 06 §Proposed tickets: on a `needs_input` card, how many follow-up tickets the agent proposed
   * that nobody approved or dismissed yet; absent ≡ none (and in every other column).
   */
  proposals_pending: z.number().int().positive().optional(),
  /**
   * When the card entered its column: the session's `state_entered_at`, else the ticket's
   * `updated_at` (Backlog / Queued). The board's "Time in column" sort (11-web-ui §Board filters,
   * sort and paging). Absent ≡ an older server: the client falls back to `updated_at`.
   */
  column_entered_at: IsoDateTimeSchema.optional(),
});
export type BoardCard = z.infer<typeof BoardCardSchema>;

/** One board column (ADR-0010): Queued, then each `columns` state of the `conductor` workflow. */
export const BoardColumnDtoSchema = z.object({
  id: BoardColumnSchema,
  title: z.string(),
  kind: BoardColumnKindSchema,
  cards: z.array(BoardCardSchema),
  /**
   * A paged (terminal) column only: every card in it at the snapshot; `cards` is its first page.
   * Absent ≡ `cards` is the whole column (a column sent in full, or an older server).
   */
  total: z.number().int().nonnegative().optional(),
  /**
   * A paged column only: pass to GET /api/board/columns/:id for the next page; null = `cards` is
   * the whole column. Absent ≡ not paged.
   */
  next_cursor: z.string().nullable().optional(),
});
export type BoardColumnDto = z.infer<typeof BoardColumnDtoSchema>;

/**
 * GET /api/board. `columns` is ordered left to right (ADR-0010), built from the latest `conductor`
 * version: Backlog (`id: 'backlog'`, 06 §Backlog) first, then Queued (`id: 'queued'`). Each column
 * is pre-sorted per 06 by its kind (backlog: priority then age; queued: priority then age; human: oldest open input_request first; event, agent, command, connector:
 * oldest ticket first, a stable order; terminal: most recent activity first; 06 §Queue order:
 * queued is hand order first, then priority then age; terminal ties by ticket id).
 * A terminal column (Done) only grows, so it carries its first BOARD_TERMINAL_PAGE_SIZE cards with
 * `total` and `next_cursor`; GET /api/board/columns/:id serves the rest (`board-page.ts`).
 * `last_event_id` is where the SSE board stream should resume.
 */
export const BoardResponseSchema = z.object({
  columns: z.array(BoardColumnDtoSchema),
  last_event_id: z.number().int().nonnegative(),
});
export type BoardResponse = z.infer<typeof BoardResponseSchema>;

/** How many moves `SessionDetail.moves` carries (the most recent). */
export const SESSION_MOVES_LIMIT = 50;

/**
 * ADR-0011: one move in the session's timeline, from a `state.entered` event row (`toMoveDto`).
 * `from` is null for the first entry; it can be a gate step's synthetic label (the step that
 * passed or failed). `transition`, `reason` and `actor` are null on rows written before M1b and on
 * a start or requeue. Since the 2026-11 metric fixes, a route conductor took on its own has actor
 * `engine` and an ENGINE_MOVE transition with its reason, and an answer has actor `human` with a
 * null transition (`isNamedMove`). Since ADR-0037 P7 every move has a `cause` (null on older rows):
 * an engine route has actor `system`, a cause in ENGINE_CAUSES and the gate's transition name
 * (`isEngineMove`).
 */
export const MoveDtoSchema = z.object({
  at: IsoDateTimeSchema,
  from: z.string().nullable(),
  to: z.string(),
  transition: z.string().nullable(),
  reason: z.string().nullable(),
  actor: MoveActorSchema.nullable(),
  /**
   * ADR-0037 P7: why the session moved; null on rows before it. Optional on the wire so older
   * servers parse (absent ≡ null).
   */
  cause: MoveCauseSchema.nullable().optional(),
});
export type MoveDto = z.infer<typeof MoveDtoSchema>;

/** A `state.entered` event row (`ts`, `payload`) → MoveDto. Throws on a malformed payload. */
export function toMoveDto(row: { ts: Date | string; payload: unknown }): MoveDto {
  const p = StateEnteredPayloadSchema.parse(row.payload);
  return {
    at: iso(row.ts),
    from: p.from,
    to: p.to,
    transition: p.transition ?? null,
    reason: p.reason ?? null,
    actor: p.actor ?? null,
    cause: p.cause ?? null,
  };
}

/** How many input requests `SessionDetail.input_requests` carries (the most recent). */
export const SESSION_INPUT_REQUESTS_LIMIT = 50;
/** `SessionDetail.input_requests`: a longer question or answer is clipped to this many characters. */
export const INPUT_REQUEST_TEXT_LIMIT = 4096;

/** UX-7: one of the session's input requests (asked, and answered or not), for the Details timeline. */
export const SessionInputRequestSchema = z.object({
  id: UuidSchema,
  kind: InputRequestKindSchema,
  question: z.string(),
  created_at: IsoDateTimeSchema,
  answer: z.string().nullable(),
  answered_at: IsoDateTimeSchema.nullable(),
  /** The question or the answer was clipped to INPUT_REQUEST_TEXT_LIMIT characters. */
  truncated: z.boolean(),
});
export type SessionInputRequest = z.infer<typeof SessionInputRequestSchema>;

/** An `input_request` row → SessionInputRequest, question and answer clipped. */
export function toSessionInputRequest(row: {
  id: string;
  kind: SessionInputRequest['kind'];
  question: string;
  created_at: Date | string;
  answer: string | null;
  answered_at: Date | string | null;
}): SessionInputRequest {
  const clip = (s: string) =>
    s.length > INPUT_REQUEST_TEXT_LIMIT ? s.slice(0, INPUT_REQUEST_TEXT_LIMIT) : s;
  const question = clip(row.question);
  const answer = row.answer === null ? null : clip(row.answer);
  return {
    id: row.id,
    kind: row.kind,
    question,
    created_at: iso(row.created_at),
    answer,
    answered_at: row.answered_at === null ? null : iso(row.answered_at),
    truncated: question !== row.question || answer !== row.answer,
  };
}

/** GET /api/sessions/:id */
export const SessionDetailSchema = z.object({
  card: BoardCardSchema,
  workflow: WorkflowDefinitionSchema,
  workflow_version: z.number().int().positive(),
  context: z.record(z.string(), JsonObjectSchema),
  retry_counters: z.record(z.string(), z.number().int().nonnegative()),
  state_visits: z.record(z.string(), z.number().int().nonnegative()),
  return_to: z.string().nullable(),
  state_entered_at: IsoDateTimeSchema,
  state_deadline: IsoDateTimeSchema.nullable(),
  spend_usd: z.number().nonnegative(),
  wall_seconds: z.number().nonnegative(),
  branch: z.string().nullable(),
  worktree_path: z.string().nullable(),
  pending_input: InputRequestDtoSchema.nullable(),
  /** Ring-buffer snapshot at request time; live chunks via the output stream. */
  recent_output: z.array(OutputChunkSchema),
  /**
   * ADR-0008: false when `recent_output` may not reach the start of the conversation (a
   * conversation chunk was evicted, or the session is older than the orchestrator process), so
   * the web loads the earlier part from Claude's transcript. Absent (older servers) ≡ true.
   */
  output_complete: z.boolean().optional(),
  /**
   * ADR-0011: the last SESSION_MOVES_LIMIT `state.entered` rows, oldest first (`toMoveDto`).
   * Optional so older servers and fixtures still parse; the orchestrator always sends it
   * (absent ≡ []).
   */
  moves: z.array(MoveDtoSchema).optional(),
  /**
   * UX-2: the ticket's markdown body (the session panel's Brief). Optional so older servers still
   * parse; the orchestrator always sends it.
   */
  ticket_body: z.string().optional(),
  /**
   * UX-7: the session's last SESSION_INPUT_REQUESTS_LIMIT input requests, oldest first (newest
   * last), answered or not (`toSessionInputRequest`). Optional so older servers still parse;
   * absent ≡ [].
   */
  input_requests: z.array(SessionInputRequestSchema).optional(),
  /**
   * ADR-0020 §7: the latest QA round, for the QA tab: `result` = `context.<qa state>` and
   * `head_sha` = `__qa.head_sha`, the commit it reviewed. null / absent ≡ no QA yet (older servers).
   */
  qa: z.object({ result: QaResultSchema, head_sha: GitShaSchema }).nullable().optional(),
  /** UX-13a: the ticket's teammate, as `card.agent_name`; null / absent ≡ not assigned yet. */
  agent_name: z.string().nullable().optional(),
  /**
   * May a person edit the ticket in the session's column now (`ticketEditable`)? Absent ≡ false
   * (older servers have no ticket edit route).
   */
  ticket_editable: z.boolean().optional(),
  /**
   * 06 §Proposed tickets: the follow-up tickets the session's agent states proposed, with their
   * decision (pending, approved, dismissed). Absent (older servers) ≡ [].
   */
  proposals: z.array(TicketProposalSchema).optional(),
  /** ADR-0038: the pages the session's agent states attached to their results. Absent ≡ []. */
  pages: z.array(TicketPageSchema).optional(),
  /**
   * ADR-0041: the answer conductor gave on a human's behalf that may still be overruled now
   * (`canOverrule`: the agent is still on that visit and reachable). Absent or null ≡ none.
   */
  overrulable: z
    .object({ input_request_id: UuidSchema, answer: z.string(), at: IsoDateTimeSchema })
    .nullable()
    .optional(),
});
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

/**
 * POST /api/sessions/:id/transition → 202 OkResponse (ADR-0011). Becomes `human.transition
 * {name, text, actor: 'ui'}`. 409 `conflict` when apply ignored it (`wrong_status`,
 * `unknown_transition`, `transition_not_allowed`); 404 unknown session; 400 bad body. `text` is
 * required by the UI when the button's `needs_text` is set (the server doesn't re-check it).
 */
export const TransitionSessionRequestSchema = z.object({
  name: z.string().min(1).max(100),
  text: z.string().trim().min(1).max(20_000).optional(),
  /**
   * ADR-0020 §5: the approval ids the human ticked → `human.transition.approvals`. A missing
   * active one → 409 `approval_required` (`error.approvals`). Absent ≡ [].
   */
  approvals: z.array(ApprovalIdSchema).max(5).optional(),
});
export type TransitionSessionRequest = z.infer<typeof TransitionSessionRequestSchema>;

/**
 * POST /api/sessions/:id/fresh-conversation → 202 OkResponse. Becomes `human.fresh_conversation
 * {text, actor: 'ui', input_request_id: <the open request, or null>}`: the agent of `return_to`
 * starts over (a new Claude conversation) with its state's instructions and this text. 409
 * `conflict` when apply ignored it (not parked in a human state with an agent to return to, a gate
 * step, a revoked machine, or finished); 404 unknown session; 400 bad body (text required).
 */
export const FreshConversationRequestSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
});
export type FreshConversationRequest = z.infer<typeof FreshConversationRequestSchema>;

/**
 * POST /api/sessions/:id/overrule → 202 OkResponse (ADR-0041). Becomes `human.overrule
 * {input_request_id, text, actor: 'ui'}`: the agent conductor answered on the human's behalf gets
 * `text` as a correction (a live message, or after its pending answer). 409 `conflict` when apply
 * ignored it (the agent moved on, asked again, is still starting, or another request); 404
 * unknown session; 400 bad body.
 */
export const OverruleDefaultRequestSchema = z.object({
  input_request_id: UuidSchema,
  text: z.string().trim().min(1).max(20_000),
});
export type OverruleDefaultRequest = z.infer<typeof OverruleDefaultRequestSchema>;

/**
 * PUT /api/sessions/:id/requirements → 202 OkResponse (ADR-0045). Becomes `human.requirements
 * {items | apply_proposal, actor: 'ui'}`: the ticket's checklist is replaced (items whose text is
 * unchanged keep their status) or the agent's open proposal is applied. 400 `bad_request` for a
 * list that doesn't parse or no open proposal; 409 `conflict` while a review runs or the session
 * is finished; 404 unknown session.
 */
export const SetRequirementsRequestSchema = z.union([
  z.object({ items: z.array(z.string().max(2_000)).min(1).max(100) }),
  z.object({ apply_proposal: z.literal(true) }),
]);
export type SetRequirementsRequest = z.infer<typeof SetRequirementsRequestSchema>;

/** POST /api/sessions/:id/input → 202 `{ok: true}`; 409 if already answered / not pending. */
/** 06 §Attachments (chat): the uploads a message, answer or reopen carries. */
export const ChatAttachmentIdsSchema = z.array(UuidSchema).max(ATTACHMENTS_PER_TICKET_MAX);
const hasTextOrFiles = (r: { text: string; attachment_ids?: string[] | undefined }) =>
  r.text.length > 0 || (r.attachment_ids?.length ?? 0) > 0;
/** What the agent gets as the text of a message (or answer) that is only attachments. */
export const ATTACHMENTS_ONLY_TEXT = 'The human attached files to this message.';

/**
 * ADR-0049: an "Interrupt & send" message's `user` chat chunk starts with this mark, so the thread
 * shows the agent's running step was stopped for it. Only the echo carries it, not the agent's copy.
 */
export const INTERRUPT_ECHO_MARK = '\u23F9 Interrupted:';

export const AnswerInputRequestSchema = z
  .object({
    input_request_id: UuidSchema,
    /** May be empty only with `attachment_ids` (the server then says the files are the answer). */
    answer: z.string(),
    /** "skip to <state>" (06). Omit to return to `return_to`. */
    goto: z.string().optional(),
    /**
     * 06 §Attachments (chat): uploaded, unlinked attachments (POST /api/attachments) sent with the
     * answer. They are linked to the ticket (filed under the session) in the answer's transaction.
     */
    attachment_ids: ChatAttachmentIdsSchema.optional(),
  })
  .refine((r) => r.answer.length > 0 || (r.attachment_ids?.length ?? 0) > 0, {
    message: 'answer or attachment_ids is required',
    path: ['answer'],
  });
export type AnswerInputRequest = z.infer<typeof AnswerInputRequestSchema>;

export const OkResponseSchema = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponseSchema>;

// ---------------------------------------------------------------- R11: GitHub webhooks

/** GET API_PATHS.githubWebhook: where GitHub delivers for this account, never the secret. */
export const GithubWebhookStatusSchema = z.object({
  /** The payload URL to give GitHub (API_PATHS.githubWebhookDelivery on the public origin). */
  url: z.string().min(1),
  /** A secret is set; without one every delivery is refused (404). */
  configured: z.boolean(),
  rotated_at: IsoDateTimeSchema.nullable(),
  last_delivery_at: IsoDateTimeSchema.nullable(),
});
export type GithubWebhookStatus = z.infer<typeof GithubWebhookStatusSchema>;

/** POST API_PATHS.githubWebhookSecret: the new secret, shown once. */
export const GithubWebhookSecretCreatedSchema = z.object({
  url: z.string().min(1),
  secret: z.string().min(32),
});
export type GithubWebhookSecretCreated = z.infer<typeof GithubWebhookSecretCreatedSchema>;

/** A delivery's answer: how many sessions' next check came forward, or why none did. */
export const GithubWebhookAckSchema = z.object({
  ok: z.literal(true),
  nudged: z.number().int().min(0),
  duplicate: z.boolean().optional(),
  ignored: z.boolean().optional(),
});
export type GithubWebhookAck = z.infer<typeof GithubWebhookAckSchema>;

// ---------------------------------------------------------------- UX-15: Web Push

/** GET API_PATHS.pushVapidPublicKey: the VAPID public key (base64url) for `pushManager.subscribe`. */
export const PushVapidPublicKeyResponseSchema = z.object({ public_key: z.string().min(1) });
export type PushVapidPublicKeyResponse = z.infer<typeof PushVapidPublicKeyResponseSchema>;

/** A push service endpoint: an https URL (never returned by the API, NFR-2). */
export const PushEndpointSchema = z
  .string()
  .max(2048)
  .regex(/^https:\/\/[^\s]+$/, 'expected an https URL');

/**
 * POST API_PATHS.pushSubscriptions: `PushSubscription.toJSON()` (other fields, such as
 * `expirationTime`, are ignored). An upsert by endpoint for the signed-in user → 201 OkResponse.
 */
export const PushSubscribeRequestSchema = z.object({
  endpoint: PushEndpointSchema,
  keys: z.object({
    p256dh: z.string().min(1).max(256),
    auth: z.string().min(1).max(64),
  }),
});
export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequestSchema>;

/** DELETE API_PATHS.pushSubscriptions: the caller's subscription by endpoint → OkResponse. */
export const PushUnsubscribeRequestSchema = z.object({ endpoint: PushEndpointSchema });
export type PushUnsubscribeRequest = z.infer<typeof PushUnsubscribeRequestSchema>;

/**
 * POST API_PATHS.pushTest → how many of the caller's subscriptions took the test push, how many
 * failed, and why (`http_403 BadJwtToken`: the push service's reason, deduplicated; never an
 * endpoint). `failed`/`errors` are optional so an older server's `{ sent }` still parses.
 */
export const PushTestResponseSchema = z.object({
  sent: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative().optional(),
  errors: z.array(z.string()).optional(),
});
export type PushTestResponse = z.infer<typeof PushTestResponseSchema>;

/**
 * POST /api/sessions/:id/messages → 202 OkResponse (ADR-0007). A message to the agent while it is
 * running: written into the live Claude process, which folds it into its current turn. A `/...`
 * text is passed through and Claude Code runs it as a slash command. 409 `conflict` when the
 * session is not `running` an agent state with a live process (a `needs_input` session is
 * answered through /input instead).
 */
export const SendMessageRequestSchema = z
  .object({
    /** May be empty only with `attachment_ids`. */
    text: z.string().trim().max(20_000),
    /** 06 §Attachments (chat): uploads sent with the message, as AnswerInputRequest's. */
    attachment_ids: ChatAttachmentIdsSchema.optional(),
    /**
     * ADR-0049 ("Interrupt & send"): stop the tool the agent is running now and deliver the
     * message right after, instead of waiting for the tool to return. Omitted: a plain message.
     */
    interrupt: z.boolean().optional(),
  })
  .refine(hasTextOrFiles, { message: 'text or attachment_ids is required', path: ['text'] });
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

/**
 * GET /api/sessions/:id/transcript → 200 (ADR-0008). The session's history, read from Claude
 * Code's own transcript file on the machine that ran it (nothing is stored in Postgres, U-005).
 * Chunks use the live streams (`user`, `assistant`, `tool_use`, `tool_result`); thinking and
 * bookkeeping lines are skipped. `seq` is the chunk's position in this response (0..n-1), not an
 * output-ring seq: transcript chunks are never merged with ring chunks by seq. `ts` is the
 * transcript line's own timestamp. Errors: 404 `not_found` (unknown session), 404
 * `no_transcript` (the machine has no transcript for it), 503 `machine_offline` (no machine, or
 * it is not connected), 504 `timeout` (no reply within about 10 s).
 */
export const TranscriptResponseSchema = z.object({
  /** The machine the transcript was read from. */
  machine_id: z.string(),
  chunks: z.array(OutputChunkSchema),
  /** Older chunks were dropped to fit the size cap (the most recent are kept). */
  truncated: z.boolean(),
});
export type TranscriptResponse = z.infer<typeof TranscriptResponseSchema>;

/**
 * POST /api/sessions/:id/reopen `{text}` → 202 ReopenSessionResponse (ADR-0008). Only for the
 * ticket's latest session, and only when it is `done` or `failed`: a new session for the same
 * ticket starts at the workflow's start state, on the same branch and machine, resuming the
 * same Claude conversation with `text` as its prompt. 409 `conflict` otherwise; 404 unknown.
 */
export const ReopenSessionRequestSchema = z
  .object({
    /** May be empty only with `attachment_ids`. */
    text: z.string().trim().max(20_000),
    /** 06 §Attachments (chat): uploads sent with the reopen, filed under the new session. */
    attachment_ids: ChatAttachmentIdsSchema.optional(),
  })
  .refine(hasTextOrFiles, { message: 'text or attachment_ids is required', path: ['text'] });
export type ReopenSessionRequest = z.infer<typeof ReopenSessionRequestSchema>;
export const ReopenSessionResponseSchema = z.object({ session_id: UuidSchema });
export type ReopenSessionResponse = z.infer<typeof ReopenSessionResponseSchema>;

/** POST /api/sessions/:id/cancel → 202 OkResponse. Becomes `operator.cancel {reason}`. */
export const CancelSessionRequestSchema = z.object({ reason: z.string().optional() });

/**
 * POST /api/tickets/:id/cancel → 202 OkResponse (UXR-86). A ticket with a session is cancelled
 * as POST /api/sessions/:id/cancel; one still queued with none is set `cancelled` (claims skip it).
 * 404 unknown (or another account's); 409 `conflict` when already done or cancelled.
 */
export const CancelTicketRequestSchema = z.object({ reason: z.string().max(500).optional() });
export type CancelTicketRequest = z.infer<typeof CancelTicketRequestSchema>;

/** ADR-0048: POST /api/tickets/:id/pause; `reason` is recorded on the pause mark and event. */
export const PauseTicketRequestSchema = z.object({ reason: z.string().max(500).optional() });
export type PauseTicketRequest = z.infer<typeof PauseTicketRequestSchema>;

/**
 * POST /api/tickets/:id/reopen → 202 OkResponse. A ticket with a session is reopened as
 * POST /api/sessions/:id/reopen (`text` is the prompt; a default when absent); a cancelled one
 * with no session goes back to `ready` (Queued). 409 `conflict` when it can't be reopened.
 */
export const ReopenTicketRequestSchema = z.object({
  text: z.string().trim().min(1).max(20_000).optional(),
});
export type ReopenTicketRequest = z.infer<typeof ReopenTicketRequestSchema>;

/**
 * POST /api/sessions/:id/approve → 202 OkResponse. Becomes `external.event {name: 'ui.approve',
 * data: {comment}}` (data omitted when there is no comment). 409 `conflict` when the session is
 * not waiting for `ui.approve` (apply ignored it).
 */
export const ApproveSessionRequestSchema = z.object({ comment: z.string().optional() });
export type ApproveSessionRequest = z.infer<typeof ApproveSessionRequestSchema>;

// ---------------------------------------------------------------- permission prompts (ADR-0023)
// 10-contracts §Permission prompts. Implemented by M2-T29c, consumed by M2-T29d.

/** `pending` until a human decides (`allowed` / `denied`) or it ends without one (`expired`). */
export const PermissionRequestStatusSchema = z.enum(['pending', 'allowed', 'denied', 'expired']);
export type PermissionRequestStatus = z.infer<typeof PermissionRequestStatusSchema>;

/**
 * Why a request ended without a decision (`expired`):
 * - `timeout`: `expires_at` passed; the daemon denied the call with "no human answered".
 * - `agent_gone`: the agent process exited (a daemon restart included) or the daemon refused the
 *   decision `unknown_permission_request`.
 * - `session_moved`: the session left the agent state, parked, or ended (cancel included).
 *
 * Unknown values from a newer server read as null.
 */
export const PermissionExpiryReasonSchema = z.enum(['timeout', 'agent_gone', 'session_moved']);
export type PermissionExpiryReason = z.infer<typeof PermissionExpiryReasonSchema>;

/** A decision on a request, as stored. */
export const PermissionDecisionDtoSchema = z.object({
  behavior: PermissionBehaviorSchema,
  scope: PermissionScopeSchema,
  /** The deny note (or an allow comment); null = none. */
  message: z.string().max(PERMISSION_MESSAGE_MAX).nullable(),
  /** The exact allow rule recorded for `scope: always`; null otherwise. */
  rule: z.string().max(PERMISSION_RULE_MAX).nullable(),
  /** The user id that decided; null = conductor itself (e.g. the session wasn't running). */
  decided_by: z.string().nullable(),
});
export type PermissionDecisionDto = z.infer<typeof PermissionDecisionDtoSchema>;

/** One permission prompt (`permission_request` as stored). `id` is the daemon's request_id. */
export const PermissionRequestDtoSchema = z.object({
  id: UuidSchema,
  session_id: UuidSchema,
  tool: PermissionToolSchema,
  input: PermissionInputSchema,
  suggestions: PermissionSuggestionsSchema.default([]),
  /** `permissionSummary(input)`. */
  summary: z.string().max(PERMISSION_SUMMARY_MAX),
  /**
   * The exact allow rule "Allow always" would record (e.g. `Bash(pnpm exec tsc -b)`); null = the
   * input has no exact rule, and the UI doesn't offer "Allow always".
   */
  always_rule: z.string().max(PERMISSION_RULE_MAX).nullable(),
  status: PermissionRequestStatusSchema,
  /** Set exactly when `status` is `allowed` / `denied`. */
  decision: PermissionDecisionDtoSchema.nullable(),
  /** Set when `status` is `expired`. */
  expired_reason: PermissionExpiryReasonSchema.nullable().catch(null),
  created_at: IsoDateTimeSchema,
  expires_at: IsoDateTimeSchema,
  /** When it was decided or expired; null while pending. */
  resolved_at: IsoDateTimeSchema.nullable(),
});
export type PermissionRequestDto = z.infer<typeof PermissionRequestDtoSchema>;

/** Cap on GET /api/sessions/:id/permission-requests (the most recent; pending ones always). */
export const SESSION_PERMISSION_REQUESTS_LIMIT = 50;

/**
 * GET /api/sessions/:id/permission-requests → 200. The session's last
 * SESSION_PERMISSION_REQUESTS_LIMIT requests, oldest first, every pending one included. 404 for
 * an unknown session or another account's.
 */
export const PermissionRequestListResponseSchema = z.object({
  requests: z.array(PermissionRequestDtoSchema),
});
export type PermissionRequestListResponse = z.infer<typeof PermissionRequestListResponseSchema>;

/**
 * POST /api/permission-requests/:id/decision → 200 PermissionRequestDto (the decided request).
 * The ticket owner only. Idempotent on the request id: the same `{behavior, scope}` again → 200
 * with the stored decision (no second command). 409 `permission_not_pending` when it expired or
 * was decided differently; 404 unknown or another account's; 400 a bad body, or `scope: always`
 * when the request's `always_rule` is null. "Allow once" `{allow, once}`, "Allow always"
 * `{allow, always}`, "Deny" `{deny, once, message?}`; a deny is never `always`.
 */
export const PermissionDecisionRequestSchema = z
  .object({
    behavior: PermissionBehaviorSchema,
    scope: PermissionScopeSchema,
    message: z.string().trim().min(1).max(PERMISSION_MESSAGE_MAX).optional(),
  })
  .refine((d) => d.behavior === 'allow' || d.scope === 'once', {
    message: 'a deny is always scope once',
    path: ['scope'],
  });
export type PermissionDecisionRequest = z.infer<typeof PermissionDecisionRequestSchema>;

/** Error body for every 4xx/5xx. */
export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.enum([
      'bad_request',
      'not_found',
      'input_already_answered',
      'input_not_pending',
      'invalid_workflow',
      'conflict',
      'internal',
      /** ADR-0008 transcript: the session's machine is not connected (503). */
      'machine_offline',
      /** ADR-0008 transcript: the machine has no transcript for the session (404). */
      'no_transcript',
      /** ADR-0008 transcript: the machine did not answer in time (504). */
      'timeout',
      /** M2 (ADR-0017): no valid session, wrong credentials, or a bad enrollment token (401). */
      'unauthorized',
      /** M2: a failed Origin / Host check, or an admin-only route for a non-admin (403). */
      'forbidden',
      /** M2: too many requests from one IP (429, with Retry-After). */
      'rate_limited',
      /** M2 (pays TD-070): an unsafe request without `content-type: application/json` (415). */
      'unsupported_media_type',
      /** ADR-0020 §5: /transition without an active approval (409, with `approvals`). */
      'approval_required',
      /** ADR-0020 §6: /transition into Done while the PR is open, not via merge / close (409). */
      'pr_open',
      /**
       * ADR-0023: a permission decision for a request that is no longer pending (expired, or
       * already decided differently) (409). The same decision again is 200, not this.
       */
      'permission_not_pending',
      /** UX-15: Web Push is not configured (CONDUCTOR_VAPID_* unset) (404). */
      'push_disabled',
      /** PATCH /api/tickets/:id while the card's column doesn't allow it (`ticket_editable`) (403). */
      'ticket_not_editable',
      /** ADR-0032: a run now while the schedule's last run is still open, without `force` (409). */
      'previous_run_open',
      /** ADR-0033 P3: applying a proposal that would remove or bypass a human approval (409). */
      'approval_weakened',
      /** ADR-0033 P3: applying or rejecting a proposal that is no longer `proposed` (409). */
      'wrong_state',
      /** POST /api/attachments: not one of ATTACHMENT_MIMES, by its bytes (415). */
      'attachment_type',
      /** POST /api/attachments: over the size limit of its type (413). */
      'attachment_too_large',
      /** A ticket would have more than ATTACHMENTS_PER_TICKET_MAX files or bytes (400). */
      'attachment_limit',
      /** ADR-0038: a published page's HTML is over PAGE_HTML_MAX_BYTES (413). */
      'page_too_large',
      /** ADR-0038: the ticket already has PAGES_PER_TICKET_MAX hosted pages (409). */
      'page_limit',
      /** ADR-0038: the page has expired (410). */
      'gone',
      /** ADR-0047: the account already has MEMORIES_PER_ACCOUNT_MAX memories (409). */
      'memory_limit',
      /** 10-contracts §Set branch: `from` is no longer the session's branch (409). */
      'branch_changed',
      /** 10-contracts §Set branch: an earlier session of the ticket ran on the branch (409). */
      'branch_shared',
      /** 10-contracts §Set branch: another live session on the repo is on the new name (409). */
      'branch_taken',
    ]),
    message: z.string(),
    /** Validation details (zod issues / validator rule failures). */
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
    /**
     * ADR-0020 §5 (with `approval_required`): the active approvals the request didn't tick, with
     * their files. A sibling of `details`, which stays a list for every other error.
     */
    approvals: z.array(ApprovalNeededSchema).max(5).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
export type ApiErrorCode = ApiError['error']['code'];

/** The REST routes that call EngineService.applyEvent (T08). */
export type EngineRoute =
  | 'input'
  | 'approve'
  | 'cancel'
  | 'message'
  | 'transition'
  | 'fresh_conversation'
  | 'overrule'
  | 'requirements';

/** Rejected (nothing written) → HTTP. Same for every route. */
export const APPLY_REJECT_HTTP = {
  unknown_session: { status: 404, code: 'not_found' },
  // REST never passes a fencing token; listed for completeness.
  stale_fencing_token: { status: 409, code: 'conflict' },
  input_request_not_found: { status: 404, code: 'not_found' },
  input_already_answered: { status: 409, code: 'input_already_answered' },
  invalid_goto: { status: 400, code: 'bad_request' },
} as const satisfies Record<ApplyRejectReason, { status: number; code: ApiErrorCode }>;

/**
 * HTTP status + ApiError code for a non-applied EngineService result (10-contracts §REST error
 * map). `applied` → 202 OkResponse. `ignored` (the event row is written, nothing changed) →
 * 409: `input_not_pending` on /input (the session is not waiting for that answer), `conflict`
 * on /approve (not waiting for `ui.approve`), /cancel (already terminal), /messages (not
 * `running` an agent state with a live process, ADR-0007) and /transition (ADR-0011: not in a
 * state that offers it, or not a human transition for the ticket's kind).
 */
export function httpForApplyResult(
  route: EngineRoute,
  result:
    | { status: 'rejected'; reason: ApplyRejectReason }
    | { status: 'ignored'; reason: ApplyIgnoreReason },
): { status: number; code: ApiErrorCode } {
  if (result.status === 'rejected') return APPLY_REJECT_HTTP[result.reason];
  // ADR-0020: these two say why, on any route (the transition route adds `approvals`).
  if (result.reason === 'approval_required') return { status: 409, code: 'approval_required' };
  if (result.reason === 'pr_open') return { status: 409, code: 'pr_open' };
  // ADR-0045: the list itself is wrong, not the moment.
  if (result.reason === 'invalid_requirements') return { status: 400, code: 'bad_request' };
  return { status: 409, code: route === 'input' ? 'input_not_pending' : 'conflict' };
}

/** `no_machine_has_repo`: created, but no machine of the account has the repo (ADR-0013). */
export const TicketWarningSchema = z.enum(['no_machine_has_repo']);
export type TicketWarning = z.infer<typeof TicketWarningSchema>;

export const TicketDtoSchema = z.object({
  id: UuidSchema,
  external_ref: z.string().nullable(),
  repo: z.string(),
  title: z.string(),
  body: z.string(),
  workflow_id: z.string(),
  workflow_version: z.number().int().positive().nullable(),
  required_tags: z.array(z.string()),
  repo_allow_machines: z.array(z.string()).nullable(),
  status: TicketStatusSchema,
  priority: z.number().int(),
  created_at: IsoDateTimeSchema,
  /** ADR-0011. Optional so older servers' responses still parse; absent ≡ null. */
  kind: TicketKindSchema.nullable().optional(),
  /** ADR-0037 §4 (C2): S / M / L. Optional so older servers' responses still parse; absent ≡ null. */
  size: TicketSizeSchema.nullable().optional(),
  /**
   * ADR-0039: the ticket's own base (a name in the workflow's `bases`, or `{ref, pr_into?}`); null /
   * absent ≡ the workflow's `base_default`.
   */
  base: TicketBaseSchema.nullable().optional(),
  /** M2 (U-048): only on the POST /api/tickets response; absent ≡ none. */
  warnings: z.array(TicketWarningSchema).optional(),
  /** UX-13a: the ticket's teammate; null / absent ≡ not assigned yet. */
  agent_name: z.string().nullable().optional(),
  /** ADR-0032: the schedule that created the ticket; null / absent ≡ none. */
  schedule: TicketScheduleRefSchema.nullable().optional(),
  /** ADR-0032: the run time it was created for; null / absent ≡ not from a schedule. */
  scheduled_for: IsoDateTimeSchema.nullable().optional(),
});
export type TicketDto = z.infer<typeof TicketDtoSchema>;

/**
 * GET /api/tickets/:id (and the PATCH response): the ticket with where its card is. The session
 * is the ticket's latest (the board card's); null while queued with none. `editable` =
 * `ticketEditable` for that column; `updated_at` is PATCH's `expected_updated_at`.
 */
export const TicketDetailSchema = TicketDtoSchema.extend({
  updated_at: IsoDateTimeSchema,
  session_id: UuidSchema.nullable(),
  workflow_state: z.string().nullable(),
  column: BoardColumnSchema,
  /** The column's title, for messages ("the Implementing column…"). */
  column_title: z.string(),
  editable: z.boolean(),
  /** 06 §Proposed tickets: as `SessionDetail.proposals` (the latest session's); absent ≡ []. */
  proposals: z.array(TicketProposalSchema).optional(),
  /** ADR-0038: as `SessionDetail.pages` (the latest session's); absent ≡ []. */
  pages: z.array(TicketPageSchema).optional(),
  /** 06 §Attachments: the ticket's files, oldest first; absent ≡ [] (older servers). */
  attachments: z.array(AttachmentDtoSchema).optional(),
  /** ADR-0039 (FR-7): as `BoardCard.base_ref` (the latest session's); absent ≡ null. */
  base_ref: SessionBaseSchema.nullable().optional(),
  /**
   * ADR-0039: the ticket's "skip permissions" setting; null = the machine's default. Absent from
   * older servers ≡ null.
   */
  skip_permissions: z.boolean().nullable().optional(),
  /**
   * ADR-0039: the default of the machine the latest session runs on; null = no machine yet.
   * `effectiveSkipPermissions` combines the two.
   */
  machine_skip_permissions_default: z.boolean().nullable().optional(),
  /**
   * ADR-0051: the runtime the ticket is pinned to (null = the machine's default), and the runtime
   * the latest session's current conversation runs on (null = none yet). Absent ≡ null.
   */
  agent_runtime: AgentRuntimeSchema.nullable().optional(),
  session_agent_runtime: AgentRuntimeSchema.nullable().optional(),
});
export type TicketDetail = z.infer<typeof TicketDetailSchema>;

/**
 * ADR-0039: PUT /api/tickets/:id/skip-permissions. `true` = on, `false` = off (even if the
 * machine's default is on), `null` = the machine's default.
 */
export const SetSkipPermissionsRequestSchema = z.object({
  skip_permissions: z.boolean().nullable(),
});
export type SetSkipPermissionsRequest = z.infer<typeof SetSkipPermissionsRequestSchema>;

/**
 * ADR-0051: PUT /api/tickets/:id/agent-runtime → TicketDetail. Pins the ticket's agent
 * conversations to `claude` or `codex`, or `null` = the machine's default. Applies from the next
 * fresh conversation; a resume keeps its conversation's runtime.
 */
export const SetAgentRuntimeRequestSchema = z.object({
  agent_runtime: AgentRuntimeSchema.nullable(),
});
export type SetAgentRuntimeRequest = z.infer<typeof SetAgentRuntimeRequestSchema>;

// ---------------------------------------------------------------- UXR-85: ticket search

/** A status group of GET /api/tickets: `open` = ready, claimed, in_progress and failed. */
export const TicketSearchStatusSchema = z.enum(['open', 'done', 'cancelled', 'all']);
export type TicketSearchStatus = z.infer<typeof TicketSearchStatusSchema>;

/** The ticket statuses of each search group (`all`: every status). */
export const TICKET_SEARCH_STATUSES: Record<
  Exclude<TicketSearchStatus, 'all'>,
  readonly TicketStatus[]
> = {
  open: ['backlog', 'ready', 'claimed', 'in_progress', 'failed'],
  done: ['done'],
  cancelled: ['cancelled'],
};

/** The search group of a ticket status. */
export function ticketSearchGroup(status: TicketStatus): Exclude<TicketSearchStatus, 'all'> {
  return status === 'done' ? 'done' : status === 'cancelled' ? 'cancelled' : 'open';
}

export const TICKET_SEARCH_LIMIT_MAX = 50;
export const TICKET_SEARCH_QUERY_MAX = 200;

/**
 * GET /api/tickets query. `q` (trimmed; empty = no text filter) matches the title, external ref
 * or body (case-insensitive substring) or the start of the id (≥ 4 hex). `status`: comma-separated
 * groups, default `all`. `cursor`: an offset (the previous page's `next_cursor`).
 */
export const TicketSearchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(TICKET_SEARCH_QUERY_MAX)
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : v)),
  status: z
    .preprocess(
      (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()) : v),
      z.array(TicketSearchStatusSchema).min(1),
    )
    .optional()
    .transform((v) => (v === undefined ? (['all'] as TicketSearchStatus[]) : [...new Set(v)])),
  limit: z.coerce.number().int().min(1).max(TICKET_SEARCH_LIMIT_MAX).default(20),
  cursor: z.coerce.number().int().min(0).default(0),
});
export type TicketSearchQuery = z.infer<typeof TicketSearchQuerySchema>;

/** One ticket found by GET /api/tickets. */
export const TicketSearchResultSchema = z.object({
  id: UuidSchema,
  title: z.string(),
  external_ref: z.string().nullable(),
  status: TicketStatusSchema,
  kind: TicketKindSchema.nullable(),
  repo: z.string(),
  /** Text of the body around the match; null without `q`. */
  snippet: z.string().nullable(),
  /** The ticket's latest session (open it in the session panel); null while queued. */
  session_id: UuidSchema.nullable(),
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
});
export type TicketSearchResult = z.infer<typeof TicketSearchResultSchema>;

/** GET /api/tickets: most recently updated first; `next_cursor` null on the last page. */
export const TicketSearchResponseSchema = z.object({
  tickets: z.array(TicketSearchResultSchema),
  next_cursor: z.number().int().nonnegative().nullable(),
  total: z.number().int().nonnegative(),
});
export type TicketSearchResponse = z.infer<typeof TicketSearchResponseSchema>;

/** POST /api/tickets/:id/proposals/approve: the decided proposal and the ticket it created. */
export const ApproveProposalResponseSchema = z.object({
  proposal: TicketProposalSchema,
  ticket: TicketDtoSchema,
});
export type ApproveProposalResponse = z.infer<typeof ApproveProposalResponseSchema>;

/** The longest ticket body PATCH accepts. */
export const TICKET_BODY_MAX = 100_000;

/**
 * PATCH /api/tickets/:id. At least one field; `expected_updated_at` is the `updated_at` the edit
 * started from (409 `conflict` when the ticket changed since). 403 `ticket_not_editable` when the
 * card's column doesn't allow edits.
 */
export const UpdateTicketRequestSchema = z
  .object({
    expected_updated_at: IsoDateTimeSchema,
    title: z.string().trim().min(1).max(500).optional(),
    body: z.string().max(TICKET_BODY_MAX).optional(),
    priority: TicketPrioritySchema.optional(),
    kind: TicketKindSchema.optional(),
    /**
     * ADR-0039: the ticket's base; null clears it. Only while the card is Queued (403
     * `ticket_not_editable` otherwise); refused "not available yet" until B2.
     */
    base: TicketBaseSchema.nullable().optional(),
    /** 06 §Attachments: link these uploaded (unlinked) attachments to the ticket. */
    add_attachment_ids: z.array(UuidSchema).max(ATTACHMENTS_PER_TICKET_MAX).optional(),
    /** Delete these attachments of the ticket. */
    remove_attachment_ids: z.array(UuidSchema).max(ATTACHMENTS_PER_TICKET_MAX).optional(),
  })
  .refine(
    (r) =>
      r.title !== undefined ||
      r.body !== undefined ||
      r.priority !== undefined ||
      r.kind !== undefined ||
      r.base !== undefined ||
      (r.add_attachment_ids?.length ?? 0) > 0 ||
      (r.remove_attachment_ids?.length ?? 0) > 0,
    { message: 'change at least one of title, body, priority, kind, base, attachments' },
  );
export type UpdateTicketRequest = z.input<typeof UpdateTicketRequestSchema>;

/** Most tickets one PUT /api/queue/order lists. */
export const QUEUE_ORDER_MAX = 500;

/**
 * PUT /api/queue/order (06 §Queue order). The listed ready tickets of the account go first, in
 * this order (first = picked up next); every other ready ticket keeps its place after them.
 */
export const ReorderQueueRequestSchema = z.object({
  ticket_ids: z
    .array(UuidSchema)
    .min(1)
    .max(QUEUE_ORDER_MAX)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'ticket_ids repeat an id' }),
});
export type ReorderQueueRequest = z.infer<typeof ReorderQueueRequestSchema>;

/**
 * PUT / DELETE /api/queue/order: the account's ready tickets in pickup order, and the listed ids
 * that weren't reordered (not a ready ticket of the account: claimed meanwhile, or unknown).
 */
export const QueueOrderResponseSchema = z.object({
  ticket_ids: z.array(UuidSchema),
  skipped: z.array(UuidSchema),
});
export type QueueOrderResponse = z.infer<typeof QueueOrderResponseSchema>;

/**
 * UX-13a: GET /api/team. One agent of the signed-in account's team, oldest hire first.
 * `active_ticket_id`: the ticket it is working now (a session not done / failed / lost), or null.
 */
export const TeamMemberSchema = z.object({
  name: z.string(),
  hired_at: IsoDateTimeSchema,
  last_assigned_at: IsoDateTimeSchema.nullable(),
  active_ticket_id: UuidSchema.nullable(),
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const TeamResponseSchema = z.array(TeamMemberSchema);
export type TeamResponse = z.infer<typeof TeamResponseSchema>;

/**
 * GET /api/repos. One repo the create-ticket form suggests: the account's ticket repos by
 * frecency (`rankRepos`, ./repo-rank.ts), then its machines' repos no ticket has used yet
 * (`ticket_count` 0, `last_used_at` null).
 */
export const RepoSuggestionSchema = z.object({
  repo: z.string(),
  ticket_count: z.number().int().nonnegative(),
  last_used_at: IsoDateTimeSchema.nullable(),
});
export type RepoSuggestion = z.infer<typeof RepoSuggestionSchema>;

export const RepoListResponseSchema = z.array(RepoSuggestionSchema);
export type RepoListResponse = z.infer<typeof RepoListResponseSchema>;

// ---------------------------------------------------------------- repo grammar (U-048)
// The M1-T14 grammar (daemon `cloneSource`). TD-107: duplicated in the daemon's `cloneSource`
// (crates/conductor-daemon/src/workspace.rs), canonicalRepo and `isCanonicalRemote` until they share one.
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const HOST = `${LABEL}(?:\\.${LABEL})*`;
const SEGMENT = '[A-Za-z0-9_][A-Za-z0-9._-]*';
const REPO_PATH = `${SEGMENT}(?:/${SEGMENT})+`;
const CANONICAL_RE = new RegExp(`^(${HOST})/(${REPO_PATH})$`);
const SCP_RE = new RegExp(`^[A-Za-z0-9_][A-Za-z0-9._-]*@(${HOST}):(${REPO_PATH})$`);
const URL_RE = new RegExp(
  `^(https|ssh)://(?:([A-Za-z0-9_][A-Za-z0-9._-]*)@)?(${HOST})/(${REPO_PATH})$`,
);

/**
 * The canonical `host/org/repo` form of a repo reference (U-048, ADR-0013 §Routing), or null.
 * Accepts `host/org/repo`, `https://host/org/repo`, `ssh://user@host/org/repo` and scp-style
 * `user@host:org/repo`, each with an optional `.git` (any case) and trailing `/`. The host is
 * lower-cased; the path keeps its case (routing compares github.com org/repo case-insensitively).
 * A name still ending in `.git` after one strip (`app.git.git`) is refused, so the result is
 * idempotent: `canonicalRepo(canonicalRepo(x)) === canonicalRepo(x)`. Refused: other schemes and transports (`ext::`, `file:`, `http:`),
 * local or relative paths, ports, https userinfo (a token), query or hash, `.`/`..` segments,
 * whitespace and a leading `-`. `CreateTicketRequest.repo` stays permissive: `local` mode accepts
 * local test repos; `password` mode applies this (M2-T17).
 */
export function canonicalRepo(repo: string): string | null {
  if (repo === '' || repo.length > 1024 || /[\s\0]/.test(repo) || repo.startsWith('-')) {
    return null;
  }
  let host: string;
  let path: string;
  let m: RegExpExecArray | null;
  const trimmed = repo.replace(/\/$/, '');
  if ((m = URL_RE.exec(trimmed))) {
    if (m[1]!.toLowerCase() === 'https' && m[2] !== undefined) return null;
    host = m[3]!;
    path = m[4]!;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !SCP_RE.test(trimmed)) {
    return null;
  } else if ((m = SCP_RE.exec(trimmed) ?? CANONICAL_RE.exec(trimmed))) {
    host = m[1]!;
    path = m[2]!;
  } else {
    return null;
  }
  path = path.replace(/\.git$/i, '');
  // GitHub repo names can't end in `.git`; one is stripped, never two.
  if (/\.git$/i.test(path)) return null;
  const segments = path.split('/');
  if (segments.length < 2 || segments.some((s) => s === '' || s === '.' || s === '..')) {
    return null;
  }
  return `${host.toLowerCase()}/${path}`;
}

/**
 * ADR-0030: the `repo_checks` key of a repo: canonical `host/org/repo` (or the repo as given when
 * it isn't one, e.g. a local-mode path), trimmed and lower-cased. GitHub repo names are
 * case-insensitive, so `Acme/App` and `acme/app` share one override.
 */
export function repoChecksKey(repo: string): string {
  const trimmed = repo.trim();
  return (canonicalRepo(trimmed) ?? trimmed).toLowerCase();
}

/** ADR-0030: PUT /api/repo-checks → RepoChecksDto. The repo is in the body (it has slashes). */
export const PutRepoChecksRequestSchema = z.object({
  repo: z.string().trim().min(1).max(200),
  setup: z.string().max(2_000).optional(),
  checks: z.array(EntryCheckSchema).min(1).max(REPO_CHECKS_MAX),
});
export type PutRepoChecksRequest = z.infer<typeof PutRepoChecksRequestSchema>;

/** ADR-0030: DELETE /api/repo-checks `{repo}` → OkResponse; 404 when the repo has none. */
export const DeleteRepoChecksRequestSchema = z.object({ repo: z.string().trim().min(1).max(200) });

/** ADR-0030: one repo's override. `setup` null = auto-detect, '' = none. */
export const RepoChecksDtoSchema = z.object({
  repo: z.string(),
  setup: z.string().nullable(),
  checks: z.array(EntryCheckSchema),
  updated_at: z.string(),
  updated_by: z.string().nullable(),
});
export type RepoChecksDto = z.infer<typeof RepoChecksDtoSchema>;

/** ADR-0030: GET /api/repo-checks → every override of the account, by repo. */
export const RepoChecksListResponseSchema = z.object({ repos: z.array(RepoChecksDtoSchema) });
export type RepoChecksListResponse = z.infer<typeof RepoChecksListResponseSchema>;

/**
 * ADR-0030: GET /api/repo-checks?repo=… → the repo's override (null = none) and what runs at each
 * gate of the latest `conductor` workflow that runs real checks (`checksGatesOf`): the override's
 * checks and setup there, else the workflow's own.
 */
export const RepoChecksDetailSchema = z.object({
  repo: z.string(),
  override: RepoChecksDtoSchema.nullable(),
  effective: z.array(
    z.object({
      /** `state.transition` (a transition's `requires`) or `state` (an entry). */
      at: z.string(),
      source: z.enum(['override', 'workflow']),
      /** null = auto-detect from the lockfile, '' = none. */
      setup: z.string().nullable(),
      checks: z.array(EntryCheckSchema),
    }),
  ),
});
export type RepoChecksDetail = z.infer<typeof RepoChecksDetailSchema>;

/**
 * UXR-80: how one check run ended. `skipped` (R3: no change matched its `paths`) wins, then
 * `setup_failed` over `timed_out`, which wins over a non-zero (or missing) exit (`fail`).
 */
export const CheckRunStatusSchema = z.enum([
  'pass',
  'fail',
  'timed_out',
  'setup_failed',
  'skipped',
]);
export type CheckRunStatus = z.infer<typeof CheckRunStatusSchema>;

/** UXR-80: one past run of a check (a `run_cmd` and its `command.exited`). */
export const RepoCheckRunSchema = z.object({
  status: CheckRunStatusSchema,
  exit_code: z.number().int().nullable(),
  duration_ms: z.number().int().nonnegative(),
  ticket_id: z.string(),
  ticket_title: z.string().nullable(),
  session_id: z.string(),
  /** The gate (state) that ran it. */
  state: z.string(),
  machine_id: z.string().nullable(),
  /** When it finished (ISO). */
  at: z.string(),
});
export type RepoCheckRun = z.infer<typeof RepoCheckRunSchema>;

/**
 * UXR-80: GET /api/repo-checks/runs?repo=… → the repo's checks (its override's, else every gate's
 * of the workflow) with their last runs, newest first. Runs are matched by `cmd`: the `run_cmd`
 * outbox payload carries no check name (TD-201), so a renamed check keeps its history and a check
 * whose command changed starts empty.
 */
export const RepoCheckRunsResponseSchema = z.object({
  repo: z.string(),
  window_days: z.number().int().positive(),
  checks: z.array(
    z.object({
      name: z.string(),
      cmd: z.string(),
      /** Newest first, at most `limit`. */
      runs: z.array(RepoCheckRunSchema),
      /** Runs that ran (R3: skipped ones are under `skips_in_window`). */
      runs_in_window: z.number().int().nonnegative(),
      failures_in_window: z.number().int().nonnegative(),
      /** R3: skipped because no change matched the check's `paths`. */
      skips_in_window: z.number().int().nonnegative().default(0),
    }),
  ),
});
export type RepoCheckRunsResponse = z.infer<typeof RepoCheckRunsResponseSchema>;

/** UXR-80: one repo's recent check results (any repo with runs in the window). */
export const RepoCheckHealthSchema = z.object({
  /** `repoChecksKey` of the repo. */
  repo: z.string(),
  /** Runs that ran (R3: skipped ones are not runs). */
  runs: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  last_run_at: z.string().nullable(),
  last_status: CheckRunStatusSchema.nullable(),
  /** The most recent statuses, newest first, at most 5. */
  recent: z.array(CheckRunStatusSchema),
});
export type RepoCheckHealth = z.infer<typeof RepoCheckHealthSchema>;

/** UXR-80: GET /api/repo-checks/health → per-repo check results over the window. */
export const RepoChecksHealthResponseSchema = z.object({
  window_days: z.number().int().positive(),
  repos: z.array(RepoCheckHealthSchema),
});
export type RepoChecksHealthResponse = z.infer<typeof RepoChecksHealthResponseSchema>;

/**
 * POST /api/tickets → 201 TicketDto. ADR-0010: `workflow_id` defaults to `conductor` (the one
 * workflow); another id is still accepted (older tickets' workflows stay in the database).
 */
export const CreateTicketRequestSchema = z.object({
  title: z.string().min(1),
  body: z.string(),
  repo: z.string().min(1),
  workflow_id: z.string().min(1).default(CONDUCTOR_WORKFLOW_ID),
  /** ADR-0036: P0–P4, lower is more urgent; P3 by default. */
  priority: TicketPrioritySchema.default(DEFAULT_TICKET_PRIORITY),
  required_tags: z.array(z.string()).default([]),
  /** Machine ids that may take it (null = any); validated against the account's machines. */
  repo_allow_machines: z.array(z.string()).nullable().default(null),
  /**
   * The machines that may work on it: ids or names (name or hostname, any case), resolved like a
   * schedule's `machines` and stored as `repo_allow_machines`. Absent = any machine; an empty list,
   * an unknown or ambiguous name, or sending it with `repo_allow_machines` is 400 (path `machines`).
   */
  machines: z.array(z.string().min(1).max(200)).max(10).optional(),
  external_ref: z.string().nullable().default(null),
  /**
   * ADR-0011: work or personal. WF-T03: when absent, the server takes the kind of the account's
   * most recent ticket on the same repo; with no earlier ticket there, 400 `bad_request` with
   * path `kind`. A ticket is still never stored without a kind.
   */
  kind: TicketKindSchema.optional(),
  /**
   * ADR-0037 §4 (C2): optional S / M / L. The planning prompt asks to split an L ticket via
   * `proposed_tickets`; nothing else reads it.
   */
  size: TicketSizeSchema.nullable().default(null),
  /**
   * ADR-0039: where the ticket's branch starts (wins over the workflow's `base_default`): a name in
   * its `bases`, or `{ref, pr_into?}`. Refused "not available yet" (400, path `base`) until B2.
   */
  base: TicketBaseSchema.optional(),
  /**
   * 06 §Attachments: uploaded attachments (POST /api/attachments) to link to the new ticket, in
   * the same transaction (400 when one is unknown or already linked).
   */
  attachment_ids: z.array(UuidSchema).max(ATTACHMENTS_PER_TICKET_MAX).optional(),
  /**
   * 06 §Backlog: create the ticket in the Backlog (status `backlog`): no machine picks it up until
   * a person moves it to the queue. Default false: Queued (`ready`).
   */
  backlog: z.boolean().default(false),
  /**
   * ADR-0051: pin the ticket's agent conversations to a runtime (`claude` | `codex`); null or
   * absent = the machine's default.
   */
  agent_runtime: AgentRuntimeSchema.nullable().default(null),
});
export type CreateTicketRequest = z.input<typeof CreateTicketRequestSchema>;

/** UXR-70: a workflow version note's longest length (`workflow_definition.note`). */
export const WORKFLOW_NOTE_MAX = 500;

/** UXR-70: one saved version in `WorkflowDetail.history`. */
export const WorkflowVersionInfoSchema = z.object({
  version: z.number().int().positive(),
  created_at: IsoDateTimeSchema,
  /** Who saved it: a user's email, `mcp:<email>` for an MCP save; null when unknown. */
  created_by: z.string().nullable(),
  note: z.string().nullable(),
});
export type WorkflowVersionInfo = z.infer<typeof WorkflowVersionInfoSchema>;

/** GET /api/workflows → WorkflowSummary[] (latest version of each id). */
export const WorkflowSummarySchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  start: z.string(),
  state_count: z.number().int().nonnegative(),
  created_at: IsoDateTimeSchema,
});
export type WorkflowSummary = z.infer<typeof WorkflowSummarySchema>;
export const WorkflowListResponseSchema = z.array(WorkflowSummarySchema);

/**
 * POST /api/workflows `{definition}` → 201 `{id, version}`. The server assigns `version`
 * (max + 1), ignoring the submitted one, and validates (T03); failure → 400 invalid_workflow.
 */
export const SaveWorkflowRequestSchema = z.object({
  definition: z.unknown(),
  /** UXR-70: an optional note for the version (the Save review dialog); '' = none. */
  note: z.string().trim().max(WORKFLOW_NOTE_MAX).optional(),
});
export const SaveWorkflowResponseSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  /**
   * ADR-0039: problems that don't block the save (a `cmd` base without `pr_into`), in the same
   * `{path, message}` shape as a 400's `details`. Absent ≡ none.
   */
  warnings: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});

/**
 * GET /api/workflows/:id → the latest version's full definition; `?version=N` for a specific one
 * (the Workflow view, ADR-0009). 404 `not_found` for an unknown id or version.
 */
export const WorkflowDetailSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  created_at: IsoDateTimeSchema,
  definition: WorkflowDefinitionSchema,
  /**
   * Every saved version of this id, ascending (for the version picker; versions need not be
   * contiguous). Optional so older servers and fixtures still parse; the orchestrator always
   * sends it.
   */
  versions: z.array(z.number().int().positive()).optional(),
  /** UXR-70: every saved version with who saved it, when and its note, ascending. Optional. */
  history: z.array(WorkflowVersionInfoSchema).optional(),
  /** UXR-70: who saved this version and its note (optional, like `history`). */
  created_by: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  /**
   * ADR-0011 (M1b-T09): the shipped default version newer than this id's latest, when the user
   * edited theirs so the seed did not insert it (the editor offers it); null/absent otherwise.
   */
  default_available: z.number().int().positive().nullable().optional(),
});
export type WorkflowDetail = z.infer<typeof WorkflowDetailSchema>;

/**
 * UXR-87: GET /api/workflows/:id/default → the newer shipped default (`version`, `definition`)
 * and what it changes from the latest stored version (`base_version`), as the advisor's
 * structural diff (the web shows its own readable diff of the two definitions).
 */
export const WorkflowDefaultResponseSchema = z.object({
  version: z.number().int().positive(),
  base_version: z.number().int().positive(),
  definition: WorkflowDefinitionSchema,
  diff: z.object({
    changes: z.array(StructuralChangeSchema),
    more_changes: z.number().int().nonnegative(),
  }),
});
export type WorkflowDefaultResponse = z.infer<typeof WorkflowDefaultResponseSchema>;

/**
 * UXR-87: POST /api/workflows/:id/default `{base_version}`: save the default only while
 * `base_version` is still the latest (the version the confirm said it replaces).
 */
export const AdoptDefaultWorkflowRequestSchema = z
  .object({ base_version: z.number().int().positive() })
  .strict();
export type AdoptDefaultWorkflowRequest = z.infer<typeof AdoptDefaultWorkflowRequestSchema>;

/** GET /api/machines → MachineDto[] */
export const MachineDtoSchema = z.object({
  id: z.string(),
  hostname: z.string(),
  status: MachineStatusSchema,
  tags: z.array(z.string()),
  last_heartbeat_at: IsoDateTimeSchema.nullable(),
  max_sessions: z.number().int(),
  running_sessions: z.number().int().nonnegative(),
  cpu_free: z.number().nullable(),
  mem_free_mb: z.number().int().nullable(),
});
export type MachineDto = z.infer<typeof MachineDtoSchema>;

// ---------------------------------------------------------------- card derivation

/** Timestamps as node-postgres returns them (Date) or as ISO strings. */
type Ts = Date | string;
/** numeric columns come back from node-postgres as strings. */
type Num = number | string;

const iso = (t: Ts): string => (t instanceof Date ? t.toISOString() : new Date(t).toISOString());

/** The `ticket` columns a card needs (structurally matches the orchestrator's TicketRow). */
export interface CardTicketLike {
  id: string;
  status: TicketStatus;
  /** ADR-0011 `ticket.kind`; absent (rows from before the migration) ≡ null. */
  kind?: TicketKind | null;
  /** ADR-0037 §4 (C2): `ticket.size`; absent ≡ null. */
  size?: TicketSize | null;
  /** ADR-0039: the `ticket.base` jsonb (`TicketBase`); absent or invalid ≡ null. */
  base?: unknown;
  /** UX-13a: the agent's name (joined from `agent`); absent ≡ the card omits `agent_name`. */
  agent_name?: string | null;
  /** ADR-0032: `ticket.schedule_id` and the schedule's name (joined); absent ≡ omitted. */
  schedule_id?: string | null;
  schedule_name?: string | null;
  title: string;
  external_ref: string | null;
  repo: string;
  priority: number;
  /** 06 §Queue order: `ticket.queue_position`; absent ≡ null. */
  queue_position?: number | null;
  workflow_id: string;
  created_at: Ts;
  updated_at: Ts;
}

/** The `session` columns a card needs (structurally matches SessionRow). */
export interface CardSessionLike {
  id: string;
  workflow_state: string | null;
  status: SessionStatus;
  machine_id: string | null;
  spend_usd: Num;
  waiting_for_build_slot: boolean;
  /** The `context` jsonb: the gate step (`checking`) and the PR URL come from it. */
  context: Record<string, unknown>;
  /** ADR-0011: resolves a `$return_to` button's `goto`; absent ≡ null (left as `$return_to`). */
  return_to?: string | null;
  /** ADR-0037 P1: the watch's next check (`watching.next_check_at`); absent ≡ null. */
  watch_deadline?: Ts | null;
  /** ADR-0039: the `session.base_ref` jsonb (`SessionBase`); absent or invalid ≡ null. */
  base_ref?: unknown;
  /** When the session entered its current state: `BoardCard.column_entered_at`; absent ≡ unknown. */
  state_entered_at?: Ts | null;
  updated_at: Ts;
}

/** ADR-0039: a `ticket.base` jsonb as `TicketBase`, or null (absent, null, or invalid). */
export function ticketBaseOf(raw: unknown): TicketBase | null {
  if (raw === undefined || raw === null) return null;
  const parsed = TicketBaseSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** ADR-0039: a `session.base_ref` jsonb as `SessionBase`, or null (absent, null, or invalid). */
export function sessionBaseOf(raw: unknown): SessionBase | null {
  if (raw === undefined || raw === null) return null;
  const parsed = SessionBaseSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** An `input_request` row (structurally matches InputRequestRow). */
export interface InputRequestLike {
  id: string;
  session_id: string;
  kind: InputRequestDto['kind'];
  question: string;
  answer: string | null;
  answered_by: string | null;
  created_at: Ts;
  answered_at: Ts | null;
  /**
   * UX-4: the session's latest `state.entered` row's `transition` and `from` (the move that opened
   * the request). Absent = not looked up: the DTO then omits `origin_transition` / `step_failed`.
   */
  origin_transition?: string | null | undefined;
  origin_from?: string | null | undefined;
  /** That row's `actor`: an `engine` route is not a named transition (`isNamedMove`). */
  origin_actor?: string | null | undefined;
  /** That row's ADR-0037 `cause`: an engine cause is not a named transition (`isNamedMove`). */
  origin_cause?: string | null | undefined;
  /** Questions UX: the `options` jsonb. Absent or null ≡ none; malformed ≡ none. */
  options?: unknown;
  /** ADR-0037 P6: the `notify` jsonb (a NotifyDecision). Absent or null ≡ none; malformed ≡ none. */
  notify?: unknown;
  /** ADR-0041: the default answer and its time. Absent or null ≡ none. */
  default_answer?: string | null | undefined;
  default_at?: Ts | null | undefined;
}

/**
 * A gate step's synthetic state label: `… (entry)`, `… (review)` (engine/review.ts) or
 * `… (move: name)` (engine/types.ts `moveStateLabel`). A test pins it to those helpers.
 */
export function isGateStepLabel(label: string): boolean {
  return / \((entry|review|move: .+)\)$/.test(label);
}

/**
 * The source state (`from`) named by a gate step's synthetic label, e.g. `implementing` for
 * `implementing → waiting_external (move: ready_for_testing)`; null for any other label. The card's
 * column is not always the source (`awaitingApprovalOnly`).
 */
export function gateStepSource(label: string): string | null {
  if (!isGateStepLabel(label)) return null;
  const i = label.indexOf(' → ');
  return i > 0 ? label.slice(0, i) : null;
}

export function toInputRequestDto(row: InputRequestLike): InputRequestDto {
  const dto: InputRequestDto = {
    id: row.id,
    session_id: row.session_id,
    kind: row.kind,
    question: row.question,
    created_at: iso(row.created_at),
    answer: row.answer,
    answered_by: row.answered_by,
    answered_at: row.answered_at === null ? null : iso(row.answered_at),
  };
  if (row.options !== undefined && row.options !== null) {
    const parsed = QuestionOptionsSchema.safeParse(row.options);
    if (parsed.success) dto.options = parsed.data;
  }
  if (row.notify !== undefined && row.notify !== null) {
    const parsed = NotifyDecisionSchema.safeParse(row.notify);
    if (parsed.success) dto.notify = parsed.data;
  }
  if (row.default_answer != null && row.default_at != null) {
    dto.default_answer = row.default_answer;
    dto.default_at = iso(row.default_at);
  }
  if (row.origin_transition === undefined && row.origin_from === undefined) return dto;
  // An engine route (requirements unmet, a step that failed, a fallback) records why under its own
  // name; to the board it is still "not a transition someone took".
  const named = isNamedMove({
    transition: row.origin_transition ?? null,
    actor: row.origin_actor ?? null,
    cause: row.origin_cause ?? null,
  });
  const transition = named ? (row.origin_transition ?? null) : null;
  const from = row.origin_from ?? null;
  dto.origin_transition = transition;
  dto.step_failed =
    transition === null &&
    from !== null &&
    isGateStepLabel(from) &&
    (row.kind === 'retries_exhausted' || row.kind === 'timeout');
  return dto;
}

/**
 * The one BoardCard derivation (T04 `card.upserted`, T08 GET /api/board and ticket create, T09b).
 * `session` null = a ticket with no session yet (Queued). `openInput` = the session's unanswered
 * input_request, if any; it shows only while the session is `needs_input`, so a request a cancel
 * left open drops off the card (TD-079). `updated_at` = the later of the ticket's and the
 * session's. `view`: the board's columns and the session's definition (ADR-0010, `placeCard`).
 */
/** UXR-30: `BoardCard.state_title`; null for no state, a synthetic label or an unknown def. */
export function stateTitleOfCard(def: CardView['def'], state: string | null): string | null {
  if (state === null || def === null || def.states[state] === undefined) return null;
  return stateTitle(def, state);
}

export function toBoardCard(
  ticket: CardTicketLike,
  session: CardSessionLike | null,
  openInput: InputRequestLike | null,
  view: CardView,
): BoardCard {
  const place = placeCard(ticket.status, session, view);
  const tUpd = iso(ticket.updated_at);
  const sUpd = session ? iso(session.updated_at) : tUpd;
  return {
    ticket_id: ticket.id,
    session_id: session?.id ?? null,
    title: ticket.title,
    external_ref: ticket.external_ref,
    repo: ticket.repo,
    priority: ticket.priority,
    workflow_id: ticket.workflow_id,
    workflow_state: session?.workflow_state ?? null,
    state_title: stateTitleOfCard(view.def, session?.workflow_state ?? null),
    status: session?.status ?? null,
    column: place.column,
    badges: place.badges,
    checking: place.checking,
    kind: ticket.kind ?? null,
    size: ticket.size ?? null,
    base_ref: session ? sessionBaseOf(session.base_ref) : null,
    base: ticketBaseOf(ticket.base),
    pending:
      session && place.checking ? pendingOfStep(view.def, stepOfContext(session.context)) : null,
    watching: session && !place.checking ? watchingOfSession(session) : null,
    human_transitions: humanTransitionsOfCard(
      ticket,
      session,
      view,
      openInput !== null && openInput.answer === null ? openInput.kind : null,
    ),
    pr_url: session ? prUrlOfContext(session.context) : null,
    machine_id: session?.machine_id ?? null,
    spend_usd: session ? Number(session.spend_usd) : 0,
    input_request:
      session?.status === 'needs_input' && openInput && openInput.answer === null
        ? toInputRequestDto(openInput)
        : null,
    created_at: iso(ticket.created_at),
    updated_at: sUpd > tUpd ? sUpd : tUpd,
    column_entered_at: session?.state_entered_at ? iso(session.state_entered_at) : tUpd,
    ...(ticket.queue_position !== undefined ? { queue_position: ticket.queue_position } : {}),
    ...(ticket.agent_name !== undefined ? { agent_name: ticket.agent_name } : {}),
    ...(ticket.schedule_id != null
      ? { schedule: { id: ticket.schedule_id, name: ticket.schedule_name ?? '' } }
      : {}),
    ...requirementsOfCard(session),
    ...pausedOfCard(session),
  };
}

/** ADR-0048 / ADR-0050: `BoardCard.paused`, while the session is paused; else nothing. */
export function pausedOfCard(session: CardSessionLike | null): Pick<BoardCard, 'paused'> {
  if (session?.status !== 'paused') return {};
  const mark = pausedMarkOf(session.context);
  return {
    paused: {
      reason: mark?.reason ?? null,
      usage_limit: mark?.cause === 'usage_limit',
      resumes_at: mark?.resume_at ?? null,
    },
  };
}

/** ADR-0045: the card's checklist count (`BoardCard.requirements`), or nothing. */
function requirementsOfCard(session: CardSessionLike | null): Pick<BoardCard, 'requirements'> {
  const reqs = session ? requirementsOfContext(session.context) : null;
  if (reqs === null || (reqs.items.length === 0 && reqs.proposed === null)) return {};
  return { requirements: { ...requirementsProgress(reqs), proposed: reqs.proposed !== null } };
}

// ---------------------------------------------------------------- ADR-0011 card fields

/**
 * ADR-0037 P1: `BoardCard.watching`, while the session waits in the watched state (parked: a
 * human state's `needs_input`, an event state's `waiting_external`); null otherwise.
 */
export function watchingOfSession(session: CardSessionLike): BoardWatching | null {
  if (session.status !== 'needs_input' && session.status !== 'waiting_external') return null;
  const rt = watchRuntime(session.context as Parameters<typeof watchRuntime>[0]);
  if (rt === null || rt.state !== session.workflow_state) return null;
  return {
    state: rt.state,
    conditions: rt.conditions,
    note: rt.note,
    last_checked_at: rt.last_checked_at,
    next_check_at: session.watch_deadline == null ? null : iso(session.watch_deadline),
  };
}

/** A conductor action's checklist label. */
export function actionLabel(action: string): string {
  switch (action) {
    case 'open_pr':
      return 'PR opened';
    case 'update_jira':
      return 'Jira updated';
    case 'slack_message':
      return 'Slack message sent';
    default:
      return action;
  }
}

function transitionAt(def: Pick<WorkflowDefinition, 'states'>, from: string, name: string) {
  const s = def.states[from];
  const raw = s !== undefined && s.type !== 'terminal' ? s.on?.[name] : undefined;
  return raw === undefined ? undefined : transitionObject(raw);
}

/** What a gate step checks, in the `requires` shape (an entry / ADR-0009 gate mapped on read). */
function requiresOfStep(
  def: Pick<WorkflowDefinition, 'states'>,
  step: GateStep,
): TransitionRequires | null {
  if (step.kind === 'move') {
    return transitionAt(def, step.from, step.transition ?? step.outcome)?.requires ?? null;
  }
  if (step.kind === 'entry') return def.states[step.to]?.entry ?? null;
  const gate = transitionAt(def, step.from, step.outcome)?.requirements;
  return gate === undefined ? null : { review: { items: gate.items } };
}

const PHASE_ORDER = ['held', 'checks', 'review', 'actions', 'conditions'] as const;

type StepItemKind = BoardCheckingItem['kind'];

/** One item of a gate step in run order: the checklist line plus what kind of item it is. */
interface StepItem extends BoardPendingItem {
  kind: StepItemKind;
}

/** The title a gate step shows: the move's transition title, else the target column's title. */
function stepTitle(def: Pick<WorkflowDefinition, 'states'> | null, step: GateStep): string {
  if (def === null) return step.to;
  const name = step.transition ?? step.outcome;
  return step.kind === 'move'
    ? transitionTitle(name, transitionAt(def, step.from, name))
    : stateTitle(def, step.to);
}

/**
 * A gate step's items in run order: declared checks (the implicit commit-pin check is not shown),
 * the review, actions, conditions. An item in a phase before the current one is `met`; in the
 * current phase, a check / action before `step.index` is `met`, at it `running`, after it `todo`
 * (the review is `running`); conditions show `step.conditions` once the phase has them (else
 * `todo`, or `disabled`); later phases are `todo`. [] when the definition is unknown.
 */
function stepItems(def: Pick<WorkflowDefinition, 'states'> | null, step: GateStep): StepItem[] {
  const req = def !== null ? requiresOfStep(def, step) : null;
  const items: StepItem[] = [];
  if (req === null) return items;
  const cur = PHASE_ORDER.indexOf(step.phase);
  const indexed = (phase: number, i: number): BoardPendingItem['status'] => {
    if (phase < cur) return 'met';
    if (phase > cur) return 'todo';
    return i < step.index ? 'met' : i === step.index ? 'running' : 'todo';
  };
  // ADR-0037 P4: the hold comes first.
  if (req.concurrency !== undefined) {
    const behind = step.hold?.behind ?? [];
    items.push({
      kind: 'held',
      label: 'One at a time',
      status: cur > 0 ? 'met' : behind.length > 0 ? 'pending' : 'running',
      detail: behind.length > 0 ? heldLabel(behind) : null,
    });
  }
  const declared = req.checks ?? [];
  const checks = stepChecksSource(declared, step) === 'repo' ? step.repo_checks!.checks : declared;
  // R3: a check the daemon skipped (no change matched its `paths`) shows as skipped, with why.
  const skipped = new Map((step.skipped_checks ?? []).map((k) => [k.index, k.reason]));
  checks.forEach((c, i) => {
    const status = indexed(1, i);
    const reason = status === 'met' ? skipped.get(i) : undefined;
    items.push(
      reason !== undefined
        ? { kind: 'check', label: c.name, status: 'skipped', detail: reason }
        : { kind: 'check', label: c.name, status, detail: null },
    );
  });
  if (req.review !== undefined) {
    const n = req.review.items.length;
    items.push({
      kind: 'review',
      label: `Review: ${n} requirement${n === 1 ? '' : 's'}`,
      status: cur > 2 ? 'met' : cur === 2 ? 'running' : 'todo',
      detail: req.review.items.join('\n'),
    });
  }
  (req.actions ?? []).forEach((a, i) =>
    items.push({ kind: 'action', label: actionLabel(a), status: indexed(3, i), detail: null }),
  );
  if (cur === 4 && step.conditions.length > 0) {
    for (const c of step.conditions) {
      items.push({
        kind: 'condition',
        label: c.value !== null ? `${c.label} (${c.value})` : c.label,
        status: c.status,
        detail: c.detail,
      });
    }
  } else {
    for (const c of req.conditions ?? []) {
      items.push({
        kind: 'condition',
        label: conditionLabel(c),
        status: conditionEnabled(c) ? 'todo' : 'disabled',
        detail: null,
      });
    }
  }
  return items;
}

/**
 * ADR-0030: a step with real checks runs the repo's override instead, when one was pinned
 * (`applyRepoChecks`); a step that declares none runs none.
 */
function stepChecksSource(
  declared: readonly unknown[],
  step: Pick<GateStep, 'repo_checks'>,
): 'repo' | 'workflow' {
  return declared.length > 0 && step.repo_checks ? 'repo' : 'workflow';
}

/**
 * ADR-0011: a gate step's "waiting for" checklist (BoardCard.pending): `stepItems` as checklist
 * lines. Null when there is no step; items [] when the definition is unknown.
 */
export function pendingOfStep(
  def: Pick<WorkflowDefinition, 'states'> | null,
  step: GateStep | null,
): BoardPending | null {
  if (step === null) return null;
  const items = stepItems(def, step).map(({ label, status, detail }) => ({
    label,
    status,
    detail,
  }));
  return {
    transition: step.transition ?? step.outcome,
    to: step.to,
    title: stepTitle(def, step),
    items,
    note: step.conditions_note,
  };
}

/**
 * UX-5: BoardCard.checking, what conductor (not an agent) is running in a gate step: today's
 * `{to, title, phase}` plus a label ("Checks before PR ready for review"), the items with their
 * statuses (`met` → `passed`) and the running item's index. An unknown definition gives
 * `items: []` and the label falls back to the target state.
 */
export function checkingOfStep(
  def: Pick<WorkflowDefinition, 'states'> | null,
  step: GateStep,
): BoardChecking {
  // TD-152: per-item durations come with M2c (ADR-0019 evidence persistence); the step has none.
  const items: BoardCheckingItem[] = stepItems(def, step).map((i) => ({
    label: i.label,
    kind: i.kind,
    status: i.status === 'met' ? 'passed' : i.status,
    detail: i.detail,
  }));
  const running = items.findIndex((i) => i.status === 'running');
  // UXR-75: an unknown definition says nothing about its checks, so only a pinned override counts.
  const checks_source =
    def === null
      ? step.repo_checks
        ? 'repo'
        : 'workflow'
      : stepChecksSource(requiresOfStep(def, step)?.checks ?? [], step);
  const held = step.phase === 'held';
  const behind = (step.hold?.behind ?? []).map(shortTicketId);
  return {
    to: step.to,
    title: def ? stateTitle(def, step.to) : step.to,
    phase: step.phase,
    label: held
      ? behind.length > 0
        ? heldLabel(step.hold!.behind)
        : 'Checking what else is in flight'
      : `${step.kind === 'transition' ? 'Review' : 'Checks'} before ${stepTitle(def, step)}`,
    transition: step.transition ?? step.outcome,
    items,
    current: running === -1 ? null : running,
    checks_source,
    ...(held && step.hold !== null ? { hold: { behind, since: step.hold.since } } : {}),
  };
}

/** ADR-0037 P4: "Queued behind #abcd1234, #ef567890" (ticket ids, oldest first). */
export function heldLabel(behind: readonly string[]): string {
  return `Queued behind ${behind.map((id) => `#${shortTicketId(id)}`).join(', ')}`;
}

/**
 * ADR-0011: BoardCard.human_transitions. Only for a session `needs_input` in a human state or
 * `waiting_external` in an event state, outside a gate step, with a known definition; else [].
 * U-068 (M2-T06): while the open request (`openInputKind`, null = none) is `machine_lost`, the
 * `$return_to` buttons read `machineLostContinueTitle(<machine>)`; a revoked machine's card offers
 * none (Cancel only, an operator action).
 */
export function humanTransitionsOfCard(
  ticket: Pick<CardTicketLike, 'kind'>,
  session: Pick<CardSessionLike, 'status' | 'workflow_state' | 'context' | 'return_to'> | null,
  view: CardView,
  openInputKind: InputRequestKind | null = null,
): HumanTransitionOption[] {
  if (session === null || view.def === null || session.workflow_state === null) return [];
  if (stepOfContext(session.context) !== null) return [];
  const type = view.def.states[session.workflow_state]?.type;
  const ok =
    (session.status === 'needs_input' && type === 'human') ||
    (session.status === 'waiting_external' && type === 'event');
  if (!ok) return [];
  const mark = machineLostMarkOf(session.context);
  if (mark?.reason === 'revoked') return [];
  const options = humanTransitionOptions(
    view.def,
    session.workflow_state,
    ticket.kind ?? null,
    session.return_to ?? null,
  );
  // A gate whose setup failed on conductor's check config: "Retry checks" re-runs it (gate.retry).
  if (openInputKind === 'check_config') {
    const gate = session.context[CHECK_CONFIG_KEY] as { to?: unknown } | undefined;
    if (gate !== undefined && typeof gate.to === 'string') {
      return [
        { name: RETRY_CHECKS, title: 'Retry checks', goto: gate.to, needs_text: false },
        ...options,
      ];
    }
  }
  if (
    openInputKind !== MACHINE_LOST_KIND ||
    mark === null ||
    !machineLostCanContinue(mark.reason)
  ) {
    return options;
  }
  const def = view.def;
  const state = session.workflow_state;
  return options.map((o) =>
    transitionAt(def, state, o.name)?.goto === RETURN_TO
      ? { ...o, title: machineLostContinueTitle(mark.machine_name) }
      : o,
  );
}
