import { z } from 'zod';

export const ReviewFailureSchema = z.object({
  kind: z.enum(['sandbox', 'submission']),
  reason: z.string().min(1).max(1024),
});

// Domain enums shared by the engine, the WS protocol, the REST/SSE API and the DB row types.
// Source of truth: docs/design/02-data-model.md (column enums) and 10-contracts.md.

/** `session.status` (02). `waiting_for_build_slot` is a card badge, NOT a status (10-contracts). */
export const SessionStatusSchema = z.enum([
  'queued',
  'assigned',
  'running',
  'needs_input',
  'waiting_external',
  /**
   * ADR-0048: a person or an AI client paused the ticket. Nothing runs for it, it holds no machine
   * slot (not in the claim's SLOT_SESSION_SQL) and no timer fires; `operator.resume` puts it back.
   */
  'paused',
  'done',
  'failed',
  'lost',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/**
 * `ticket.status` (02). `backlog` (06 §Backlog): on the board, but no machine claims it until a person
 * moves it to the queue (`ready`).
 */
export const TicketStatusSchema = z.enum([
  'backlog',
  'ready',
  'claimed',
  'in_progress',
  'done',
  'failed',
  'cancelled',
]);
export type TicketStatus = z.infer<typeof TicketStatusSchema>;

/**
 * `ticket.priority` / `ticket_schedule.priority` (02, ADR-0036): a P-scale where the lower number is
 * the more urgent and is claimed first. P0 is reserved for work the orchestrator runs by
 * interrupting other running work (not built yet: today P0 only sorts first); P3 is the default;
 * P4 is low.
 */
export const TICKET_PRIORITY_MIN = 0;
export const TICKET_PRIORITY_MAX = 4;
export const DEFAULT_TICKET_PRIORITY = 3;
export const TicketPrioritySchema = z
  .number()
  .int()
  .min(TICKET_PRIORITY_MIN)
  .max(TICKET_PRIORITY_MAX);

/** `machine.status` (02). */
export const MachineStatusSchema = z.enum(['online', 'draining', 'offline']);
export type MachineStatus = z.infer<typeof MachineStatusSchema>;

/** `input_request.kind` (02, 06). */
export const InputRequestKindSchema = z.enum([
  'agent_question',
  'budget_exceeded',
  'retries_exhausted',
  'timeout',
  'approval',
  /** M2-T02 `machine.lost` (MACHINE_LOST_KIND): the machine running the session is gone. */
  'machine_lost',
  /**
   * ADR-0037 P8: a `handoff: true` transition handed finished work to a human for review; the
   * request's `question` is the agent's summary, not a question.
   */
  'handoff',
  /**
   * A gate's setup failed on conductor's check config (it fails on the base branch too): the
   * question says what broke and where to fix it. Not counted against `on_unmet.retries`.
   */
  'check_config',
]);
export type InputRequestKind = z.infer<typeof InputRequestKindSchema>;

/** The agent raised the request (a question or a hand-off), not an engine stop. */
export function isAgentRequest(kind: InputRequestKind): boolean {
  return kind === 'agent_question' || kind === 'handoff';
}

/** `outbox.kind` (02). Each has exactly one Effect (engine/types.ts); see 10-contracts. */
export const OutboxKindSchema = z.enum([
  'start_session',
  'send_input',
  'send_message',
  'run_cmd',
  /** ADR-0010: a conductor entry action (open_pr) on the session's machine. */
  'run_action',
  'kill',
  'connector_call',
  /**
   * UX-15: a Web Push "needs input" notification. Written by the engine wrapper when an
   * input_request is created; not an Effect, no WS message; target `user:<id>`.
   */
  'push_needs_input',
  /**
   * ADR-0033 P2: a one-shot analyst job (WS `assistant_job`, machine-level: `session_id` null).
   * Not an engine Effect: written by the advisor scheduler (orchestrator/src/advisor/insights.ts).
   */
  'assistant_job',
  /**
   * A Web Push for a workflow transition with `notify: true`. Written by the engine wrapper on the
   * `state_entered` effect that carries `notify`; not an Effect, no WS message; target `user:<id>`.
   */
  'push_transition',
]);
export type OutboxKind = z.infer<typeof OutboxKindSchema>;

/**
 * Outbox kinds that are not engine Effects: no apply effect. `push_needs_input` and
 * `push_transition` have no WS command; `assistant_job` is a WS command the engine never sees (its ack goes to the advisor).
 */
export const NON_EFFECT_OUTBOX_KINDS = [
  'push_needs_input',
  'assistant_job',
  'push_transition',
] as const;

/** The outbox kinds the push dispatcher sends (target `user:<id>`). */
export const PUSH_OUTBOX_KINDS = ['push_needs_input', 'push_transition'] as const;

/** The outbox kinds that are engine (machine or connector) commands: every kind but the above. */
export const CommandKindSchema = OutboxKindSchema.exclude(NON_EFFECT_OUTBOX_KINDS);
export type CommandKind = z.infer<typeof CommandKindSchema>;

/** `outbox.status` (02). */
export const OutboxStatusSchema = z.enum(['pending', 'sent', 'acked', 'failed']);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

/**
 * Terminal output streams. The first five are ADR-0005 `DriverEvent.output.stream`;
 * `stdout` is a command state's output (stderr is shared). `user` is a message a human sent to
 * the running agent (POST /api/sessions/:id/messages, ADR-0007); the orchestrator appends it,
 * because Claude does not echo user messages on its output stream.
 */
export const OutputStreamSchema = z.enum([
  'assistant',
  'tool_use',
  'tool_result',
  'stderr',
  'debug',
  'stdout',
  'user',
]);
export type OutputStream = z.infer<typeof OutputStreamSchema>;

/**
 * A kanban column id (06, ADR-0010): `queued` (the implicit first column) or a state name of the
 * `conductor` workflow. Derived from the session, never stored.
 */
export const BoardColumnSchema = z.string().min(1);
export type BoardColumn = z.infer<typeof BoardColumnSchema>;

/**
 * Card badges: flags on a card that are not columns (ADR-0010: status is a badge now).
 * `checking`: in an entry step (or ADR-0009 review), still in its source column. `failed` /
 * `lost` / `cancelled`: the session or ticket ended that way; the card is in the Done column.
 */
export const CardBadgeSchema = z.enum([
  'waiting_for_build_slot',
  'checking',
  'failed',
  'lost',
  'cancelled',
  /** ADR-0020 §6: Done through a merge (`context.__pr.merged`). */
  'merged',
  /** ADR-0020 §6: Done through "Close without merging" (`context.__pr.closed`). */
  'closed_unmerged',
  /** ADR-0048: the session is paused (it stays in its column). */
  'paused',
]);
export type CardBadge = z.infer<typeof CardBadgeSchema>;

export const IsoDateTimeSchema = z.iso.datetime({ offset: true });
export const UuidSchema = z.uuid();

/** Arbitrary JSON object (state results, context, connector args). */
export const JsonObjectSchema = z.record(z.string(), z.json());
export type JsonObject = z.infer<typeof JsonObjectSchema>;

/**
 * ADR-0010 open_pr: the only PR URL shape conductor records or shows. Checked by the daemon before
 * it reports, by the engine before it stores, and by `BoardCardSchema` (anything else → null).
 */
export const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export function isGithubPrUrl(v: unknown): v is string {
  return typeof v === 'string' && GITHUB_PR_URL_RE.test(v);
}

/** Tail of command output kept for `attach: output` and `cmd_exit.output_tail` (10-contracts). */
export const OUTPUT_TAIL_BYTES = 16 * 1024;

/** Per-session terminal output ring buffer in the orchestrator (U-005, 10-contracts). */
export const OUTPUT_RING_BYTES = 256 * 1024;

/** The ticket facts a session branch name is built from. */
export interface BranchTicket {
  title: string;
  external_ref: string | null;
  body?: string;
}

/** A Jira issue key: project key (2–10 chars, upper case) + `-` + issue number. */
const JIRA_KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-[1-9]\d*)\b/;
/** A Jira issue link: `…/browse/KEY-1` or `…selectedIssue=KEY-1`. */
const JIRA_URL_RE = /(?:\/browse\/|selectedIssue=)([A-Z][A-Z0-9]{1,9}-[1-9]\d*)\b/;
const JIRA_KEY_RE_G = new RegExp(JIRA_KEY_RE.source, 'g');

/**
 * Prefixes that look like a Jira key in a title but are not one (`UTF-8`, `ADR-0031`, `TD-026`…).
 * Only the title scan skips them; an `external_ref` or a Jira URL is always trusted.
 */
export const NON_JIRA_KEY_PREFIXES: readonly string[] = [
  'UTF',
  'ISO',
  'SHA',
  'RFC',
  'CVE',
  'ADR',
  'TD',
  'MR',
  'HTTP',
  'TLS',
];

const SLUG_MAX = 40;
const SESSION_SHORT = 6;

/**
 * The Jira issue key a ticket refers to, or null. In order: a key in `external_ref` (a bare key
 * or a Jira URL), a Jira URL in the title or body, a key in the title (minus
 * NON_JIRA_KEY_PREFIXES). A bare key in the body never counts: bodies cite ADRs, TD rows, specs.
 */
export function jiraKey(ticket: BranchTicket): string | null {
  const ref = ticket.external_ref?.match(JIRA_KEY_RE)?.[1];
  if (ref !== undefined) return ref;
  const url = (ticket.title.match(JIRA_URL_RE) ?? (ticket.body ?? '').match(JIRA_URL_RE))?.[1];
  if (url !== undefined) return url;
  for (const m of ticket.title.matchAll(JIRA_KEY_RE_G)) {
    const key = m[1]!;
    if (!NON_JIRA_KEY_PREFIXES.includes(key.slice(0, key.indexOf('-')))) return key;
  }
  return null;
}

/**
 * A branch-safe slug of a title: ASCII-folded, lower case, runs of anything else → `-`, at most
 * SLUG_MAX chars (cut at a word boundary when there is one). `ticket` when nothing is left.
 */
export function branchSlug(title: string): string {
  let s = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > SLUG_MAX) {
    const cut = s.slice(0, SLUG_MAX + 1);
    const at = cut.lastIndexOf('-');
    s = (at > 0 ? cut.slice(0, at) : s.slice(0, SLUG_MAX)).replace(/-+$/, '');
  }
  return s === '' ? 'ticket' : s;
}

/** Escapes a string for use inside a RegExp. */
function reEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The per-session git branch, set by the claim (T11) when it INSERTs the session row and sent to
 * the daemon in WS `start_session.branch` (04, 10-contracts). Readable, from the ticket:
 * - `<JIRA-KEY>-<title-slug>-<short>` when the ticket refers to a Jira issue (jiraKey), e.g.
 *   `PROJ-123-fix-login-redirect-7d0c5b`;
 * - `conductor/<title-slug>-<short>` otherwise.
 *
 * `<short>` is the first 6 characters of the session uuid, so every session's branch is unique.
 * The name is fixed at claim (`session.branch`): a later title edit never renames it, and a reopen
 * carries the earlier session's branch. The one exception is the agent's `set_branch` (10-contracts
 * §Set branch), which renames it to a name the ticket or a human asked for, before any PR.
 */
export function sessionBranch(ticket: BranchTicket, sessionId: string): string {
  const short = sessionId.replace(/[^A-Za-z0-9]/g, '').slice(0, SESSION_SHORT) || 'x';
  const key = jiraKey(ticket);
  if (key === null) return `conductor/${branchSlug(ticket.title)}-${short}`;
  // Don't repeat the key: drop it (and a `[KEY]` / `KEY:` around it) from the title.
  const title = ticket.title.replace(new RegExp(`\\[?\\b${reEscape(key)}\\b\\]?:?`, 'g'), ' ');
  return `${key}-${branchSlug(title)}-${short}`;
}

/**
 * A conservative subset of `git check-ref-format --branch` (checked in JS to save a spawn): ASCII
 * letters, digits, `._/-`; no leading `-` / `/` / `.`, no `..`, `//`, `/.`, trailing `/` or `.lock`.
 */
export function isSafeBranchName(name: string): boolean {
  return (
    /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(name) &&
    !/\.\.|\/\/|\/\.|\/$|\.lock$|\.$/.test(name) &&
    !name.split('/').some((seg) => seg.endsWith('.lock'))
  );
}

// ---------------------------------------------------------------- accounts (M2, ADR-0012, ADR-0017)

/**
 * The `local` account (ADR-0017 §Auth: schema sketch): every pre-M2 row is backfilled into it, and
 * `local` mode runs as it. The bootstrap admin claims it (U-056). An RFC 9562 v4-shaped id, so it
 * passes UuidSchema like every other account id.
 */
export const LOCAL_ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

/**
 * The `local` mode user: a virtual user with no `app_user` row. It is the actor of `local` mode
 * requests (U-042 audit columns) and the user in `localMeResponse()`.
 */
export const LOCAL_USER_ID = '00000000-0000-4000-8000-000000000002';

/** `CONDUCTOR_AUTH` (ADR-0017 §Modes): `local` = M1 (loopback, no sign-in); `password` = hosted. */
export const AuthModeSchema = z.enum(['local', 'password']);
export type AuthMode = z.infer<typeof AuthModeSchema>;

/** Who is acting inside an account: a signed-in user, an enrolled machine, or conductor itself. */
export const AccountActorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), user_id: z.string().min(1) }),
  z.object({ kind: z.literal('machine'), machine_id: z.string().min(1) }),
  z.object({ kind: z.literal('system') }),
]);
export type AccountActor = z.infer<typeof AccountActorSchema>;

/**
 * ADR-0012 §Tenancy: passed to every repository function, engine call and stream subscription.
 * Every query filters on `account_id`; another account's id is `not_found`.
 */
export const AccountScopeSchema = z.object({
  account_id: UuidSchema,
  actor: AccountActorSchema,
});
export type AccountScope = z.infer<typeof AccountScopeSchema>;

/** The scope of `local` mode (and of pre-M2 code paths): the `local` account. */
export function localScope(actor: AccountActor): AccountScope {
  return { account_id: LOCAL_ACCOUNT_ID, actor };
}

/**
 * How a machine's sessions use a repo (ADR-0013, U-060): worktrees of a daemon `reference` clone
 * (default) or of the user's own `checkout` (opt-in per repo, with the `.git` tamper check).
 */
export const MachineRepoModeSchema = z.enum(['reference', 'checkout']);
export type MachineRepoMode = z.infer<typeof MachineRepoModeSchema>;

/** Machine alert kinds (ADR-0013): `git_tamper` = a checkout's `.git` config or hooks changed. */
export const MachineAlertKindSchema = z.enum(['git_tamper']);
export type MachineAlertKind = z.infer<typeof MachineAlertKindSchema>;
