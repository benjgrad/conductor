import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InputRequestKindSchema,
  LOCAL_ACCOUNT_ID,
  MachineStatusSchema,
  OutboxKindSchema,
  OutboxStatusSchema,
  SessionStatusSchema,
  TicketKindSchema,
  TicketStatusSchema,
} from '@conductor/shared';
import { runner } from 'node-pg-migrate';
import { DatabaseError } from 'pg';
import { describe, expect, it } from 'vitest';
import { createDb, withTransaction } from '../src/db/index.js';
import type {
  AccountMemberRow,
  AgentRow,
  AccountRow,
  AppUserRow,
  AssistantJobRow,
  EnrollmentTokenRow,
  EventRow,
  InputRequestRow,
  InviteRow,
  LoginThrottleRow,
  MachineAlertRow,
  MachineCapabilityRow,
  MachineCredentialRow,
  MachineRepoRow,
  MachineRow,
  OAuthClientRow,
  OAuthCodeRow,
  OAuthTokenRow,
  OutboxRow,
  PasswordResetRow,
  PermissionRequestRow,
  PushSubscriptionRow,
  RepoChecksRow,
  TicketScheduleRow,
  SchedulePrecheckRow,
  SessionInsightRow,
  ChangeProposalRow,
  AttachmentRow,
  AttachmentContentRow,
  PageRow,
  SelfCheckRunRow,
  GithubWebhookRow,
  GithubWebhookDeliveryRow,
  UserMemoryRow,
  SessionRow,
  TicketProposalDecisionRow,
  Tables,
  TicketRow,
  WebSessionRow,
  WorkflowDefinitionRow,
} from '../src/db/types.js';
import { createTestDatabase, useTestDatabase } from './db.js';

// M1-T02 schema tests (M2-T03: accounts and sign-in). Needs the shared server: `pnpm db:up`.

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
/** Migration files in run order; `migrationsBefore(f)` = the `up` count that stops just before f. */
const FILES = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
function migrationsBefore(file: string): number {
  const i = FILES.indexOf(file);
  if (i < 0) throw new Error(`no migration ${file}`);
  return i;
}
const TICKET_KIND = '1761500000000_ticket-kind.sql';
const ACCOUNTS = '1761600000000_accounts-and-auth.sql';
const MACHINE_CREDENTIALS = '1761700000000_machine-credentials.sql';
const AGENT_TEAM = '1762000000000_agent-team.sql';
const PRIORITY_P_SCALE = '1763200000000_priority-p-scale.sql';
const WORKFLOW_PER_ACCOUNT = '1764200000000_workflow-per-account.sql';

// ------------------------------------------------------------------ DDL ⇄ db/types.ts
//
// One entry per column, typed from the frozen row type: a missing or extra column, a wrong
// nullability or a pg type that can't produce the TS type (with node-postgres' default parsers)
// fails typecheck; the test then compares the same map with information_schema.

type EnumUdt =
  | 'machine_status'
  | 'ticket_status'
  | 'ticket_kind'
  | 'session_status'
  | 'input_request_kind'
  | 'outbox_kind'
  | 'outbox_status';
type Udt<T> =
  NonNullable<T> extends Buffer
    ? 'bytea'
    : NonNullable<T> extends Date
      ? 'timestamptz'
      : NonNullable<T> extends boolean
        ? 'bool'
        : NonNullable<T> extends number
          ? 'int4'
          : NonNullable<T> extends string[]
            ? '_text'
            : NonNullable<T> extends string
              ? 'text' | 'uuid' | 'int8' | 'numeric' | 'int4range' | EnumUdt
              : 'jsonb';
type ColumnSpec<R> = {
  [K in keyof R]-?: { udt: Udt<R[K]>; nullable: null extends R[K] ? true : false };
};
type Schema = { [T in keyof Tables]: ColumnSpec<Tables[T]> };

const t = 'text' as const;
const col = <U extends string, N extends boolean>(udt: U, nullable: N) => ({ udt, nullable });
const NN = false as const;
const NULL = true as const;

const machine: ColumnSpec<MachineRow> = {
  id: col(t, NN),
  account_id: col('uuid', NN),
  hostname: col(t, NN),
  os: col(t, NN),
  arch: col(t, NN),
  tags: col('_text', NN),
  status: col('machine_status', NN),
  last_heartbeat_at: col('timestamptz', NULL),
  cpu_total: col('int4', NN),
  mem_total_mb: col('int4', NN),
  disk_free_mb: col('int4', NN),
  cpu_free: col('int4', NULL),
  mem_free_mb: col('int4', NULL),
  budget_cpu: col('int4', NN),
  budget_mem_mb: col('int4', NN),
  max_sessions: col('int4', NN),
  max_concurrent_builds: col('int4', NN),
  last_seq: col('int8', NULL),
  claude_code_version: col('text', NULL),
  name: col(t, NULL),
  daemon_version: col(t, NULL),
  protocol_version: col('int4', NULL),
  revoked_at: col('timestamptz', NULL),
  repo_allow: col('_text', NULL),
  repo_exclusive: col('_text', NN),
  features: col('_text', NN),
  git_identity_missing: col('bool', NULL),
  disk_total_mb: col('int4', NULL),
  disk_low: col('bool', NULL),
  last_cleanup: col('jsonb', NULL),
  skip_permissions_default: col('bool', NN),
  created_at: col('timestamptz', NN),
  updated_at: col('timestamptz', NN),
};
const machine_repo: ColumnSpec<MachineRepoRow> = {
  machine_id: col(t, NN),
  account_id: col('uuid', NN),
  repo: col(t, NN),
  path: col(t, NN),
  head_commit: col(t, NN),
  tree_clean: col('bool', NN),
  updated_at: col('timestamptz', NN),
  default_branch: col(t, NULL),
  mode: col(t, NN),
  remote: col(t, NULL),
};
// M2-T09: machine enrollment, credentials, capabilities and alerts.
const enrollment_token: ColumnSpec<EnrollmentTokenRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  token_hash: col('bytea', NN),
  created_by: col('uuid', NULL),
  created_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
  used_at: col('timestamptz', NULL),
  used_by_machine: col(t, NULL),
};
const machine_credential: ColumnSpec<MachineCredentialRow> = {
  id: col('uuid', NN),
  machine_id: col(t, NN),
  account_id: col('uuid', NN),
  secret_hash: col('bytea', NN),
  created_at: col('timestamptz', NN),
  last_used_at: col('timestamptz', NULL),
  revoked_at: col('timestamptz', NULL),
};
const machine_capability: ColumnSpec<MachineCapabilityRow> = {
  machine_id: col(t, NN),
  account_id: col('uuid', NN),
  key: col(t, NN),
  kind: col(t, NN),
  name: col(t, NN),
  version: col(t, NULL),
  detail: col('jsonb', NN),
  updated_at: col('timestamptz', NN),
};
const machine_alert: ColumnSpec<MachineAlertRow> = {
  id: col('uuid', NN),
  machine_id: col(t, NN),
  account_id: col('uuid', NN),
  session_id: col('uuid', NULL),
  kind: col(t, NN),
  detail: col('jsonb', NN),
  created_at: col('timestamptz', NN),
  cleared_at: col('timestamptz', NULL),
};
const ticket: ColumnSpec<TicketRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  external_ref: col(t, NULL),
  repo: col(t, NN),
  title: col(t, NN),
  body: col(t, NN),
  workflow_id: col(t, NN),
  workflow_version: col('int4', NULL),
  parent_ticket_id: col('uuid', NULL),
  required_tags: col('_text', NN),
  repo_allow_machines: col('_text', NULL),
  status: col('ticket_status', NN),
  priority: col('int4', NN),
  queue_position: col('int4', NULL),
  kind: col('ticket_kind', NULL),
  size: col(t, NULL),
  base: col('jsonb', NULL),
  session_allow: col('_text', NN),
  skip_permissions: col('bool', NULL),
  agent_id: col('uuid', NULL),
  schedule_id: col('uuid', NULL),
  scheduled_for: col('timestamptz', NULL),
  model: col('text', NULL),
  created_at: col('timestamptz', NN),
  updated_at: col('timestamptz', NN),
};
const workflow_definition: ColumnSpec<WorkflowDefinitionRow> = {
  id: col(t, NN),
  version: col('int4', NN),
  account_id: col('uuid', NN),
  definition: col('jsonb', NN),
  created_at: col('timestamptz', NN),
  created_by: col(t, NULL),
  note: col(t, NULL),
};
const session: ColumnSpec<SessionRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  ticket_id: col('uuid', NN),
  machine_id: col(t, NULL),
  workflow_id: col(t, NN),
  workflow_version: col('int4', NN),
  workflow_state: col(t, NULL),
  status: col('session_status', NN),
  lease_expires_at: col('timestamptz', NULL),
  fencing_token: col('int8', NN),
  worktree_path: col(t, NULL),
  branch: col(t, NULL),
  claude_session_id: col(t, NULL),
  agent_command_id: col('uuid', NULL),
  agent_process_live: col('bool', NN),
  pending_answer: col('jsonb', NULL),
  base_ref: col('jsonb', NULL),
  retry_counters: col('jsonb', NN),
  spend_usd: col('numeric', NN),
  claude_spend_totals: col('jsonb', NN),
  wall_seconds: col('numeric', NN),
  context: col('jsonb', NN),
  port_range: col('int4range', NULL),
  return_to: col(t, NULL),
  state_visits: col('jsonb', NN),
  notified_transitions: col('_text', NN),
  state_entered_at: col('timestamptz', NN),
  state_deadline: col('timestamptz', NULL),
  watch_deadline: col('timestamptz', NULL),
  waiting_for_build_slot: col('bool', NN),
  created_at: col('timestamptz', NN),
  updated_at: col('timestamptz', NN),
};
const input_request: ColumnSpec<InputRequestRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  session_id: col('uuid', NN),
  kind: col('input_request_kind', NN),
  question: col(t, NN),
  return_to: col(t, NULL),
  answer: col(t, NULL),
  answered_by: col(t, NULL),
  created_at: col('timestamptz', NN),
  answered_at: col('timestamptz', NULL),
  options: col('jsonb', NULL),
  notify: col('jsonb', NULL),
  default_answer: col(t, NULL),
  default_at: col('timestamptz', NULL),
  overruled_at: col('timestamptz', NULL),
};
const event: ColumnSpec<EventRow> = {
  id: col('int8', NN),
  account_id: col('uuid', NN),
  session_id: col('uuid', NULL),
  type: col(t, NN),
  payload: col('jsonb', NN),
  fencing_token: col('int8', NULL),
  ts: col('timestamptz', NN),
};
const outbox: ColumnSpec<OutboxRow> = {
  id: col('int8', NN),
  account_id: col('uuid', NN),
  command_id: col('uuid', NN),
  target: col(t, NN),
  kind: col('outbox_kind', NN),
  session_id: col('uuid', NULL),
  payload: col('jsonb', NN),
  idempotency_key: col(t, NULL),
  fencing_token: col('int8', NULL),
  status: col('outbox_status', NN),
  attempts: col('int4', NN),
  next_attempt_at: col('timestamptz', NN),
  last_error: col(t, NULL),
  created_at: col('timestamptz', NN),
};
// M2-T29c: permission prompts (ADR-0023).
const permission_request: ColumnSpec<PermissionRequestRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  session_id: col('uuid', NN),
  machine_id: col(t, NN),
  fencing_token: col('int8', NN),
  tool: col(t, NN),
  input: col('jsonb', NN),
  suggestions: col('jsonb', NN),
  tool_use_id: col(t, NULL),
  always_rule: col(t, NULL),
  status: col(t, NN),
  behavior: col(t, NULL),
  scope: col(t, NULL),
  message: col(t, NULL),
  rule: col(t, NULL),
  decided_by: col('uuid', NULL),
  decision_command_id: col('uuid', NULL),
  expired_reason: col(t, NULL),
  created_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
  resolved_at: col('timestamptz', NULL),
};
// M2-T03: the instance-level tables (ADR-0017 §Auth: schema sketch).
const account: ColumnSpec<AccountRow> = {
  id: col('uuid', NN),
  name: col(t, NN),
  created_at: col('timestamptz', NN),
  analyst_daily_cap: col('int4', NULL),
};
const app_user: ColumnSpec<AppUserRow> = {
  id: col('uuid', NN),
  email: col(t, NN),
  display_name: col(t, NN),
  password_hash: col(t, NN),
  is_admin: col('bool', NN),
  disabled_at: col('timestamptz', NULL),
  password_changed_at: col('timestamptz', NN),
  created_at: col('timestamptz', NN),
};
const account_member: ColumnSpec<AccountMemberRow> = {
  account_id: col('uuid', NN),
  user_id: col('uuid', NN),
  role: col(t, NN),
  created_at: col('timestamptz', NN),
};
const web_session: ColumnSpec<WebSessionRow> = {
  id_hash: col('bytea', NN),
  user_id: col('uuid', NN),
  account_id: col('uuid', NN),
  created_at: col('timestamptz', NN),
  last_seen_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
  user_agent: col(t, NULL),
  ip: col(t, NULL),
};
const invite: ColumnSpec<InviteRow> = {
  id: col('uuid', NN),
  token_hash: col('bytea', NN),
  created_by: col('uuid', NULL),
  email: col(t, NULL),
  is_admin: col('bool', NN),
  claims_account: col('uuid', NULL),
  created_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
  used_at: col('timestamptz', NULL),
  used_by: col('uuid', NULL),
  revoked_at: col('timestamptz', NULL),
};
const password_reset: ColumnSpec<PasswordResetRow> = {
  id: col('uuid', NN),
  token_hash: col('bytea', NN),
  user_id: col('uuid', NN),
  created_by: col('uuid', NULL),
  created_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
  used_at: col('timestamptz', NULL),
};
const login_throttle: ColumnSpec<LoginThrottleRow> = {
  email_norm: col(t, NN),
  failures: col('int4', NN),
  lockouts: col('int4', NN),
  locked_until: col('timestamptz', NULL),
  updated_at: col('timestamptz', NN),
};
// UX-15: Web Push subscriptions.
const push_subscription: ColumnSpec<PushSubscriptionRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  user_id: col('uuid', NN),
  endpoint: col(t, NN),
  p256dh: col(t, NN),
  auth: col(t, NN),
  user_agent: col(t, NULL),
  created_at: col('timestamptz', NN),
  last_ok_at: col('timestamptz', NULL),
  failures: col('int4', NN),
};
// UX-13a: the agent team.
const agent: ColumnSpec<AgentRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  name: col(t, NN),
  hired_at: col('timestamptz', NN),
  last_assigned_at: col('timestamptz', NULL),
};
// ADR-0028: OAuth for /mcp.
const oauth_client: ColumnSpec<OAuthClientRow> = {
  id: col(t, NN),
  name: col(t, NN),
  redirect_uris: col('_text', NN),
  created_at: col('timestamptz', NN),
};
const oauth_code: ColumnSpec<OAuthCodeRow> = {
  code_hash: col('bytea', NN),
  client_id: col(t, NN),
  account_id: col('uuid', NN),
  user_id: col('uuid', NN),
  grant_id: col('uuid', NN),
  redirect_uri: col(t, NN),
  code_challenge: col(t, NN),
  created_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
  used_at: col('timestamptz', NULL),
};
const oauth_token: ColumnSpec<OAuthTokenRow> = {
  token_hash: col('bytea', NN),
  kind: col(t, NN),
  grant_id: col('uuid', NN),
  client_id: col(t, NN),
  account_id: col('uuid', NN),
  user_id: col('uuid', NN),
  created_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
  revoked_at: col('timestamptz', NULL),
};
// ADR-0030: per-repo check overrides.
const repo_checks: ColumnSpec<RepoChecksRow> = {
  account_id: col('uuid', NN),
  repo: col(t, NN),
  config: col('jsonb', NN),
  updated_at: col('timestamptz', NN),
  updated_by: col(t, NULL),
};
// ADR-0032: recurring ticket templates.
const ticket_schedule: ColumnSpec<TicketScheduleRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  name: col(t, NN),
  cron: col(t, NN),
  timezone: col(t, NN),
  enabled: col('bool', NN),
  title: col(t, NN),
  body: col(t, NN),
  repo: col(t, NN),
  workflow_id: col(t, NN),
  kind: col('ticket_kind', NN),
  priority: col('int4', NN),
  required_tags: col('_text', NN),
  machine_ids: col('_text', NULL),
  model: col('text', NULL),
  next_run_at: col('timestamptz', NULL),
  last_run_at: col('timestamptz', NULL),
  last_ticket_id: col('uuid', NULL),
  last_skipped_at: col('timestamptz', NULL),
  last_skip_reason: col(t, NULL),
  precheck: col('jsonb', NULL),
  precheck_handled_hash: col(t, NULL),
  precheck_failures: col('int4', NN),
  last_precheck_at: col('timestamptz', NULL),
  last_precheck_error: col(t, NULL),
  created_by: col(t, NULL),
  created_at: col('timestamptz', NN),
  updated_at: col('timestamptz', NN),
};
// ADR-0050: schedule pre-checks sent to machines.
const schedule_precheck: ColumnSpec<SchedulePrecheckRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  schedule_id: col('uuid', NN),
  scheduled_for: col('timestamptz', NN),
  machine_id: col(t, NN),
  command_id: col('uuid', NN),
  timeout_ms: col('int4', NN),
  status: col(t, NN),
  exit_code: col('int4', NULL),
  error: col(t, NULL),
  created_at: col('timestamptz', NN),
  finished_at: col('timestamptz', NULL),
};
// ADR-0033 P2: analyst jobs and their insights.
const assistant_job: ColumnSpec<AssistantJobRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  kind: col(t, NN),
  session_id: col('uuid', NN),
  ticket_id: col('uuid', NN),
  schema_version: col('int4', NN),
  machine_id: col(t, NN),
  command_id: col('uuid', NN),
  status: col(t, NN),
  error: col(t, NULL),
  idempotency_key: col(t, NN),
  created_at: col('timestamptz', NN),
  finished_at: col('timestamptz', NULL),
  attempt: col('int4', NN),
  cost_usd: col('numeric', NULL),
  duration_ms: col('int4', NULL),
};
const session_insight: ColumnSpec<SessionInsightRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  session_id: col('uuid', NN),
  ticket_id: col('uuid', NN),
  schema_version: col('int4', NN),
  machine_id: col(t, NULL),
  model: col(t, NN),
  insight: col('jsonb', NN),
  created_at: col('timestamptz', NN),
};
// 06 §Proposed tickets: a person's decision on an agent-proposed follow-up ticket.
const ticket_proposal_decision: ColumnSpec<TicketProposalDecisionRow> = {
  ticket_id: col('uuid', NN),
  proposal_id: col(t, NN),
  account_id: col('uuid', NN),
  status: col(t, NN),
  created_ticket_id: col('uuid', NULL),
  decided_at: col('timestamptz', NN),
};

// ADR-0033 P3: change proposals.
const change_proposal: ColumnSpec<ChangeProposalRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  kind: col(t, NN),
  status: col(t, NN),
  title: col(t, NN),
  payload: col('jsonb', NN),
  base: col('jsonb', NN),
  diff: col('jsonb', NN),
  rationale: col(t, NN),
  evidence: col('jsonb', NN),
  expected_effect: col('jsonb', NN),
  rollback: col(t, NN),
  created_by: col(t, NULL),
  created_at: col('timestamptz', NN),
  decided_by: col(t, NULL),
  decided_at: col('timestamptz', NULL),
  applied_at: col('timestamptz', NULL),
  applied_version: col('int4', NULL),
  error: col(t, NULL),
  review: col('jsonb', NULL),
  reviewed_at: col('timestamptz', NULL),
  ticket_id: col('uuid', NULL),
  input_request_id: col('uuid', NULL),
};
const attachment: ColumnSpec<AttachmentRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  ticket_id: col('uuid', NULL),
  session_id: col('uuid', NULL),
  workflow_state: col(t, NULL),
  source: col(t, NN),
  name: col(t, NN),
  mime: col(t, NN),
  size_bytes: col('int4', NN),
  sha256: col('bytea', NN),
  caption: col(t, NULL),
  created_by: col(t, NULL),
  created_at: col('timestamptz', NN),
};
const attachment_content: ColumnSpec<AttachmentContentRow> = {
  attachment_id: col('uuid', NN),
  account_id: col('uuid', NN),
  data: col('bytea', NN),
};
const page: ColumnSpec<PageRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  ticket_id: col('uuid', NN),
  session_id: col('uuid', NULL),
  workflow_state: col(t, NN),
  title: col(t, NN),
  html: col(t, NN),
  size_bytes: col('int4', NN),
  share_token: col(t, NULL),
  shared_at: col('timestamptz', NULL),
  shared_by: col(t, NULL),
  created_at: col('timestamptz', NN),
  expires_at: col('timestamptz', NN),
};
const user_memory: ColumnSpec<UserMemoryRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  name: col(t, NN),
  description: col(t, NN),
  body: col(t, NN),
  source_ticket_id: col('uuid', NULL),
  created_by: col(t, NULL),
  created_at: col('timestamptz', NN),
  updated_at: col('timestamptz', NN),
};
const self_check_run: ColumnSpec<SelfCheckRunRow> = {
  id: col('uuid', NN),
  account_id: col('uuid', NN),
  ticket_id: col('uuid', NN),
  session_id: col('uuid', NN),
  workflow_state: col(t, NN),
  transition: col(t, NN),
  sha: col(t, NN),
  started_at: col('timestamptz', NN),
  finished_at: col('timestamptz', NULL),
  passed: col('bool', NULL),
  duration_ms: col('int4', NULL),
  results: col('jsonb', NULL),
};
const github_webhook: ColumnSpec<GithubWebhookRow> = {
  account_id: col('uuid', NN),
  secret: col(t, NN),
  created_at: col('timestamptz', NN),
  rotated_at: col('timestamptz', NN),
};
const github_webhook_delivery: ColumnSpec<GithubWebhookDeliveryRow> = {
  delivery_id: col(t, NN),
  account_id: col('uuid', NN),
  event: col(t, NN),
  received_at: col('timestamptz', NN),
  sessions_nudged: col('int4', NN),
};
const SCHEMA: Schema = {
  machine,
  machine_repo,
  enrollment_token,
  machine_credential,
  machine_capability,
  machine_alert,
  ticket,
  workflow_definition,
  session,
  input_request,
  event,
  outbox,
  permission_request,
  account,
  app_user,
  account_member,
  web_session,
  invite,
  password_reset,
  login_throttle,
  push_subscription,
  agent,
  oauth_client,
  oauth_code,
  oauth_token,
  repo_checks,
  ticket_schedule,
  schedule_precheck,
  assistant_job,
  session_insight,
  ticket_proposal_decision,
  change_proposal,
  attachment,
  attachment_content,
  page,
  self_check_run,
  github_webhook,
  github_webhook_delivery,
  user_memory,
};
/** The tables M1/M1b created: every one carries `account_id` since M2-T03. */
const M1_TABLES = [
  'machine',
  'machine_repo',
  'workflow_definition',
  'ticket',
  'session',
  'input_request',
  'event',
  'outbox',
] as const;
const M1B_INPUT_REQUEST_KINDS = [
  'agent_question',
  'budget_exceeded',
  'retries_exhausted',
  'timeout',
  'approval',
];
const TABLES = Object.keys(SCHEMA).sort();

const ENUMS: Record<EnumUdt, readonly string[]> = {
  machine_status: MachineStatusSchema.options,
  ticket_status: TicketStatusSchema.options,
  ticket_kind: TicketKindSchema.options,
  session_status: SessionStatusSchema.options,
  input_request_kind: InputRequestKindSchema.options,
  outbox_kind: OutboxKindSchema.options,
  outbox_status: OutboxStatusSchema.options,
};

// ------------------------------------------------------------------ helpers

interface Q {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
}

async function publicTables(q: Q): Promise<string[]> {
  const { rows } = await q.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'pgmigrations' ORDER BY 1",
  );
  return (rows as { name: string }[]).map((r) => r.name);
}

async function migrate(url: string, direction: 'up' | 'down', count = Infinity) {
  await runner({
    databaseUrl: url,
    dir: migrationsDir,
    direction,
    migrationsTable: 'pgmigrations',
    count,
    log: () => {},
  });
}

async function expectPgError(promise: Promise<unknown>, code: string, constraint?: string) {
  const err: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DatabaseError);
  expect((err as DatabaseError).code).toBe(code);
  if (constraint) expect((err as DatabaseError).constraint).toBe(constraint);
}

// ------------------------------------------------------------------ tests

describe('migrations', () => {
  it('migrate up, down, and up again on an empty database', async () => {
    const db = await createTestDatabase({ migrate: false });
    try {
      expect(await publicTables(db.pool)).toEqual([]);
      await migrate(db.url, 'up');
      expect(await publicTables(db.pool)).toEqual(TABLES);

      await migrate(db.url, 'down');
      expect(await publicTables(db.pool)).toEqual([]);
      const leftovers = await db.pool.query(
        `SELECT typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
         WHERE n.nspname = 'public' AND t.typtype = 'e'
         UNION ALL SELECT relname FROM pg_class WHERE relkind = 'S' AND relname = 'fencing_seq'`,
      );
      expect(leftovers.rows).toEqual([]);

      await migrate(db.url, 'up');
      expect(await publicTables(db.pool)).toEqual(TABLES);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('ticket-kind (M1b-T04): M1 tickets end with kind NULL; down drops column and type', async () => {
    const db = await createTestDatabase({ migrate: false });
    const kindColumn = async () =>
      (
        await db.pool.query(
          "SELECT 1 FROM information_schema.columns WHERE table_name = 'ticket' AND column_name = 'kind'",
        )
      ).rowCount;
    const kindType = async () =>
      (await db.pool.query("SELECT 1 FROM pg_type WHERE typname = 'ticket_kind'")).rowCount;
    try {
      // The M1 schema (every migration before ticket-kind) with a ticket in it.
      await migrate(db.url, 'up', migrationsBefore(TICKET_KIND));
      expect(await kindColumn()).toBe(0);
      await db.pool.query(
        "INSERT INTO workflow_definition (id, version, definition) VALUES ('wf_m1', 1, '{}')",
      );
      await db.pool.query(
        "INSERT INTO ticket (repo, title, workflow_id) VALUES ('r', 'from M1', 'wf_m1')",
      );

      await migrate(db.url, 'up');
      const { rows } = await db.pool.query<{ title: string; kind: string | null }>(
        'SELECT title, kind FROM ticket',
      );
      expect(rows).toEqual([{ title: 'from M1', kind: null }]);
      await db.pool.query(
        "INSERT INTO ticket (repo, title, workflow_id, kind) VALUES ('r', 'new', 'wf_m1', 'work')",
      );
      await expectPgError(
        db.pool.query(
          "INSERT INTO ticket (repo, title, workflow_id, kind) VALUES ('r', 'x', 'wf_m1', 'home')",
        ),
        '22P02',
      );

      // Down to just before ticket-kind (later migrations are undone first).
      await migrate(db.url, 'down', FILES.length - migrationsBefore(TICKET_KIND));
      expect([await kindColumn(), await kindType()]).toEqual([0, 0]);
      expect((await db.pool.query('SELECT 1 FROM ticket')).rowCount).toBe(2);

      await migrate(db.url, 'up');
      expect([await kindColumn(), await kindType()]).toEqual([1, 1]);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('agent-team (UX-13a): existing tickets end with agent_id NULL; down drops column and table', async () => {
    const db = await createTestDatabase({ migrate: false });
    const agentColumn = async () =>
      (
        await db.pool.query(
          "SELECT 1 FROM information_schema.columns WHERE table_name = 'ticket' AND column_name = 'agent_id'",
        )
      ).rowCount;
    try {
      await migrate(db.url, 'up', migrationsBefore(AGENT_TEAM));
      await db.pool.query(
        "INSERT INTO workflow_definition (id, version, definition) VALUES ('wf_old', 1, '{}')",
      );
      await db.pool.query(
        "INSERT INTO ticket (repo, title, workflow_id) VALUES ('r', 'before', 'wf_old')",
      );

      await migrate(db.url, 'up');
      expect((await db.pool.query('SELECT title, agent_id FROM ticket')).rows).toEqual([
        { title: 'before', agent_id: null },
      ]);
      await db.pool.query("INSERT INTO agent (account_id, name) VALUES ($1, 'Ada')", [
        LOCAL_ACCOUNT_ID,
      ]);
      await expectPgError(
        db.pool.query("INSERT INTO agent (account_id, name) VALUES ($1, 'Ada')", [
          LOCAL_ACCOUNT_ID,
        ]),
        '23505',
        'agent_account_id_name_key',
      );

      await migrate(db.url, 'down', FILES.length - migrationsBefore(AGENT_TEAM));
      expect(await agentColumn()).toBe(0);
      expect(await publicTables(db.pool)).not.toContain('agent');
      expect((await db.pool.query('SELECT 1 FROM ticket')).rowCount).toBe(1);

      await migrate(db.url, 'up');
      expect(await agentColumn()).toBe(1);
      expect(await publicTables(db.pool)).toContain('agent');
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('accounts-and-auth (M2-T03): M1b rows end in the local account; down restores M1b', async () => {
    const db = await createTestDatabase({ migrate: false });
    const q = (text: string, values?: unknown[]) => db.pool.query(text, values);
    const accountIdColumns = async () =>
      (
        await q(
          `SELECT table_name FROM information_schema.columns
           WHERE table_schema = 'public' AND column_name = 'account_id' ORDER BY 1`,
        )
      ).rows.map((r) => (r as { table_name: string }).table_name);
    const kindLabels = async () =>
      (
        await q(
          `SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
           FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
           WHERE t.typname = 'input_request_kind'`,
        )
      ).rows[0] as { labels: string[] };
    const counts = async () => {
      const out: Record<string, string> = {};
      for (const table of M1_TABLES) {
        const { rows } = await q(`SELECT count(*) AS n FROM ${table}`);
        out[table] = (rows[0] as { n: string }).n;
      }
      return out;
    };
    const expectAllLocal = async () => {
      for (const table of M1_TABLES) {
        const { rows } = await q(`SELECT DISTINCT account_id FROM ${table}`);
        expect([table, rows]).toEqual([table, [{ account_id: LOCAL_ACCOUNT_ID }]]);
      }
      const { rows } = await q('SELECT id, name FROM account');
      expect(rows).toEqual([{ id: LOCAL_ACCOUNT_ID, name: 'local' }]);
    };
    try {
      // The M1b schema with one row in every table.
      await migrate(db.url, 'up', migrationsBefore(ACCOUNTS));
      expect(await accountIdColumns()).toEqual([]);
      await q(
        `INSERT INTO machine (id, hostname, os, arch, cpu_total, mem_total_mb, disk_free_mb,
           budget_cpu, budget_mem_mb, max_sessions, max_concurrent_builds)
         VALUES ('m-m1b', 'box', 'darwin', 'arm64', 10, 1, 1, 1, 1, 1, 1)`,
      );
      await q(
        `INSERT INTO machine_repo (machine_id, repo, path, head_commit, tree_clean)
         VALUES ('m-m1b', 'github.com/o/r', '/src/r', 'abc', true)`,
      );
      await q("INSERT INTO workflow_definition (id, version, definition) VALUES ('wf', 1, '{}')");
      const tk = await q(
        `INSERT INTO ticket (repo, title, workflow_id, kind)
         VALUES ('github.com/o/r', 'm1b', 'wf', 'work') RETURNING id`,
      );
      const ticketId = (tk.rows[0] as { id: string }).id;
      const ss = await q(
        `INSERT INTO session (ticket_id, machine_id, workflow_id, workflow_version)
         VALUES ($1, 'm-m1b', 'wf', 1) RETURNING id`,
        [ticketId],
      );
      const sessionId = (ss.rows[0] as { id: string }).id;
      await q(
        "INSERT INTO input_request (session_id, kind, question) VALUES ($1, 'approval', 'ok?')",
        [sessionId],
      );
      await q("INSERT INTO event (session_id, type) VALUES ($1, 'state.entered')", [sessionId]);
      await q(
        `INSERT INTO outbox (command_id, target, kind, session_id, payload)
         VALUES (gen_random_uuid(), 'machine:m-m1b', 'kill', $1, '{}')`,
        [sessionId],
      );
      const before = await counts();
      expect(Object.values(before)).toEqual(M1_TABLES.map(() => '1'));

      await migrate(db.url, 'up', 1);
      expect(await accountIdColumns()).toEqual(
        [...M1_TABLES, 'account_member', 'web_session'].sort(),
      );
      await expectAllLocal();
      // The temporary default (TD-109) keeps M1 inserts working.
      await q("INSERT INTO event (session_id, type) VALUES ($1, 'state.entered')", [sessionId]);
      await q(
        "INSERT INTO input_request (session_id, kind, question) VALUES ($1, 'machine_lost', 'm?')",
        [sessionId],
      );
      await expectAllLocal();

      await migrate(db.url, 'down', 1);
      expect(await accountIdColumns()).toEqual([]);
      expect(await publicTables(db.pool)).toEqual([...M1_TABLES].sort());
      expect(await kindLabels()).toEqual({ labels: M1B_INPUT_REQUEST_KINDS });
      // Every M1b row survives; the machine_lost request is dropped with its enum value.
      expect(await counts()).toEqual({ ...before, event: '2' });

      await migrate(db.url, 'up');
      await expectAllLocal();
      expect(await kindLabels()).toEqual({ labels: InputRequestKindSchema.options });
      expect(await accountIdColumns()).toEqual(
        [
          ...M1_TABLES,
          'account_member',
          'web_session',
          'enrollment_token',
          'machine_alert',
          'machine_capability',
          'machine_credential',
          'permission_request',
          'push_subscription',
          'agent',
          'oauth_code',
          'oauth_token',
          'repo_checks',
          'ticket_schedule',
          'schedule_precheck',
          'assistant_job',
          'session_insight',
          'ticket_proposal_decision',
          'change_proposal',
          'attachment',
          'attachment_content',
          'page',
          'self_check_run',
          'github_webhook',
          'github_webhook_delivery',
          'user_memory',
        ].sort(),
      );
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('machine-credentials (M2-T09): M1b machines and repos survive up/down/up as reference', async () => {
    const db = await createTestDatabase({ migrate: false });
    const q = (text: string, values?: unknown[]) => db.pool.query(text, values);
    const NEW_TABLES = [
      'enrollment_token',
      'machine_alert',
      'machine_capability',
      'machine_credential',
    ];
    const newTables = async () =>
      (await publicTables(db.pool)).filter((name) => NEW_TABLES.includes(name));
    const repoRows = async () =>
      (await q('SELECT machine_id, repo, tree_clean FROM machine_repo ORDER BY repo')).rows as {
        machine_id: string;
        repo: string;
        tree_clean: boolean;
      }[];
    try {
      // Everything before T09, with M1b-style rows (no account_id, no T09 columns).
      await migrate(db.url, 'up', migrationsBefore(MACHINE_CREDENTIALS));
      await q(
        `INSERT INTO machine (id, hostname, os, arch, cpu_total, mem_total_mb, disk_free_mb,
           budget_cpu, budget_mem_mb, max_sessions, max_concurrent_builds)
         VALUES ('m-m1b', 'box.local', 'darwin', 'arm64', 10, 1, 1, 1, 1, 1, 1)`,
      );
      await q(
        `INSERT INTO machine_repo (machine_id, repo, path, head_commit, tree_clean)
         VALUES ('m-m1b', 'github.com/o/r', '/src/r', 'abc', false)`,
      );
      const before = await repoRows();

      await migrate(db.url, 'up');
      expect(await newTables()).toEqual([...NEW_TABLES].sort());
      expect(
        (await q('SELECT name, daemon_version, protocol_version, revoked_at FROM machine')).rows,
      ).toEqual([
        { name: 'box.local', daemon_version: null, protocol_version: null, revoked_at: null },
      ]);
      expect((await q('SELECT mode, remote, default_branch FROM machine_repo')).rows).toEqual([
        { mode: 'reference', remote: null, default_branch: null },
      ]);
      // The M1 repo_inventory insert still works without tree_clean (DEFAULT true).
      await q(
        `INSERT INTO machine_repo (machine_id, repo, path, head_commit)
         VALUES ('m-m1b', 'github.com/o/s', '/src/s', 'def')`,
      );
      await expectPgError(
        q(
          `INSERT INTO machine_repo (machine_id, repo, path, head_commit, mode)
           VALUES ('m-m1b', 'github.com/o/t', '/src/t', 'def', 'symlink')`,
        ),
        '23514',
      );
      const after = await repoRows();
      expect(after).toEqual([
        ...before,
        { machine_id: 'm-m1b', repo: 'github.com/o/s', tree_clean: true },
      ]);

      // Down to just before machine-credentials (later migrations are undone first).
      await migrate(db.url, 'down', FILES.length - migrationsBefore(MACHINE_CREDENTIALS));
      expect(await newTables()).toEqual([]);
      const machineCols = await q(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name IN ('machine', 'machine_repo')
           AND column_name IN ('name', 'daemon_version', 'protocol_version', 'revoked_at',
                               'default_branch', 'mode', 'remote')`,
      );
      expect(machineCols.rows).toEqual([]);
      expect(await repoRows()).toEqual(after);
      await expectPgError(
        q(
          `INSERT INTO machine_repo (machine_id, repo, path, head_commit)
           VALUES ('m-m1b', 'github.com/o/u', '/src/u', 'def')`,
        ),
        '23502',
      );

      await migrate(db.url, 'up');
      expect(await newTables()).toEqual([...NEW_TABLES].sort());
      expect((await q('SELECT DISTINCT mode FROM machine_repo')).rows).toEqual([
        { mode: 'reference' },
      ]);
      expect(await repoRows()).toEqual(after);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('priority-p-scale (ADR-0036): rewrites old priorities, defaults to P3, keeps P0–P4', async () => {
    const db = await createTestDatabase({ migrate: false });
    const q = (text: string, values?: unknown[]) => db.pool.query(text, values);
    const priorities = async (table: 'ticket' | 'ticket_schedule') =>
      (await q(`SELECT title, priority FROM ${table} ORDER BY title`)).rows as {
        title: string;
        priority: number;
      }[];
    // Old (higher = more urgent) → new (lower = more urgent); nothing becomes P0.
    const old = { a: -2, b: 0, c: 1, d: 5 };
    const mapped = [
      { title: 'a', priority: 4 },
      { title: 'b', priority: 3 },
      { title: 'c', priority: 2 },
      { title: 'd', priority: 1 },
    ];
    try {
      await migrate(db.url, 'up', migrationsBefore(PRIORITY_P_SCALE));
      await q("INSERT INTO workflow_definition (id, version, definition) VALUES ('wf', 1, '{}')");
      for (const [title, priority] of Object.entries(old)) {
        await q(
          `INSERT INTO ticket (repo, title, workflow_id, kind, priority)
           VALUES ('r', $1, 'wf', 'work', $2)`,
          [title, priority],
        );
        await q(
          `INSERT INTO ticket_schedule (account_id, name, cron, title, repo, kind, priority)
           VALUES ($1, $2, '0 9 * * *', $2, 'r', 'work', $3)`,
          [LOCAL_ACCOUNT_ID, title, priority],
        );
      }

      await migrate(db.url, 'up');
      expect(await priorities('ticket')).toEqual(mapped);
      expect(await priorities('ticket_schedule')).toEqual(mapped);
      const fresh = await q(
        "INSERT INTO ticket (repo, title, workflow_id, kind) VALUES ('r', 'e', 'wf', 'work') RETURNING priority",
      );
      expect(fresh.rows).toEqual([{ priority: 3 }]);
      for (const p of [-1, 5]) {
        await expectPgError(
          q("UPDATE ticket SET priority = $1 WHERE title = 'a'", [p]),
          '23514',
          'ticket_priority_range',
        );
        await expectPgError(
          q("UPDATE ticket_schedule SET priority = $1 WHERE title = 'a'", [p]),
          '23514',
          'ticket_schedule_priority_range',
        );
      }

      // Down maps back (lossy above 2 and below 0), then up again.
      await migrate(db.url, 'down', FILES.length - migrationsBefore(PRIORITY_P_SCALE));
      expect((await priorities('ticket')).map((r) => r.priority)).toEqual([-1, 0, 1, 2, 0]);
      await migrate(db.url, 'up');
      expect((await priorities('ticket')).map((r) => r.priority)).toEqual([4, 3, 2, 1, 3]);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('workflow-per-account + account-from-parent (M2-T12 / M2-T21): keys, copies, triggers; down and up again', async () => {
    const db = await createTestDatabase({ migrate: false });
    const q = (text: string, values?: unknown[]) => db.pool.query(text, values);
    const rows = async (text: string, values?: unknown[]): Promise<unknown[]> =>
      (await q(text, values)).rows as unknown[];
    try {
      await migrate(db.url, 'up', migrationsBefore(WORKFLOW_PER_ACCOUNT));
      // The shared workflows of before: v1 and v2 in `local`; a local ticket on v1, and a ticket of
      // account B pinned to v2 whose session took the old `local` default.
      await q("INSERT INTO workflow_definition (id, version, definition) VALUES ('wf', 1, '{}')");
      await q("INSERT INTO workflow_definition (id, version, definition) VALUES ('wf', 2, '{}')");
      const b = (
        (await rows("INSERT INTO account (name) VALUES ('B') RETURNING id"))[0] as {
          id: string;
        }
      ).id;
      const local = (
        (
          await rows(
            `INSERT INTO ticket (repo, title, workflow_id, workflow_version, kind)
           VALUES ('github.com/o/r', 'local', 'wf', 1, 'work') RETURNING id`,
          )
        )[0] as { id: string }
      ).id;
      const other = (
        (
          await rows(
            `INSERT INTO ticket (account_id, repo, title, workflow_id, workflow_version, kind)
           VALUES ($1, 'github.com/o/r', 'other', 'wf', 2, 'work') RETURNING id`,
            [b],
          )
        )[0] as { id: string }
      ).id;
      const sess = (
        await rows(
          `INSERT INTO session (ticket_id, workflow_id, workflow_version)
           VALUES ($1, 'wf', 2) RETURNING id, account_id`,
          [other],
        )
      )[0] as { id: string; account_id: string };
      expect(sess.account_id).toBe(LOCAL_ACCOUNT_ID);

      await migrate(db.url, 'up');
      // Local rows unchanged; B got its own copy of the version it pins; the session followed
      // its ticket into B.
      expect(
        await rows('SELECT account_id, id, version FROM workflow_definition ORDER BY 1, 3'),
      ).toEqual(
        [
          { account_id: LOCAL_ACCOUNT_ID, id: 'wf', version: 1 },
          { account_id: LOCAL_ACCOUNT_ID, id: 'wf', version: 2 },
          { account_id: b, id: 'wf', version: 2 },
        ].sort((x, y) => (x.account_id < y.account_id ? -1 : 1) || x.version - y.version),
      );
      expect(await rows('SELECT account_id FROM session WHERE id = $1', [sess.id])).toEqual([
        { account_id: b },
      ]);
      expect(
        await rows('SELECT title FROM ticket WHERE id = ANY($1) ORDER BY title', [[local, other]]),
      ).toEqual([{ title: 'local' }, { title: 'other' }]);
      // Version numbers are per account now: B may have its own v1.
      await q(
        "INSERT INTO workflow_definition (account_id, id, version, definition) VALUES ($1, 'wf', 1, '{}')",
        [b],
      );
      // A ticket can't pin a version its account doesn't have.
      await expectPgError(
        q(
          `INSERT INTO ticket (account_id, repo, title, workflow_id, workflow_version, kind)
           VALUES ($1, 'github.com/o/r', 'x', 'wf', 9, 'work')`,
          [b],
        ),
        '23503',
        'ticket_workflow_fkey',
      );
      // Child rows take their parent's account, and a different explicit one is refused.
      const s2 = (
        await rows(
          `INSERT INTO session (ticket_id, workflow_id, workflow_version, status)
           VALUES ($1, 'wf', 2, 'done') RETURNING id, account_id`,
          [other],
        )
      )[0] as { id: string; account_id: string };
      expect(s2.account_id).toBe(b);
      const ev = await rows(
        "INSERT INTO event (session_id, type) VALUES ($1, 'state.entered') RETURNING account_id",
        [s2.id],
      );
      expect(ev).toEqual([{ account_id: b }]);
      const ticketEvent = await rows(
        "INSERT INTO event (type, payload) VALUES ('card.upserted', $1) RETURNING account_id",
        [JSON.stringify({ ticket_id: other })],
      );
      expect(ticketEvent).toEqual([{ account_id: b }]);
      const ir = await rows(
        "INSERT INTO input_request (session_id, kind, question) VALUES ($1, 'approval', 'ok?') RETURNING account_id",
        [s2.id],
      );
      expect(ir).toEqual([{ account_id: b }]);
      await expectPgError(
        q("INSERT INTO event (session_id, type, account_id) VALUES ($1, 'state.entered', $2)", [
          s2.id,
          LOCAL_ACCOUNT_ID,
        ]),
        '23514',
      );
      // No parent and no account: refused rather than filed under `local`.
      await expectPgError(q("INSERT INTO event (type) VALUES ('state.entered')"), '23502');

      // Down: B's workflow rows go (lossy), the shared key comes back; up again works.
      await migrate(db.url, 'down', FILES.length - migrationsBefore(WORKFLOW_PER_ACCOUNT));
      expect(
        await rows('SELECT account_id, id, version FROM workflow_definition ORDER BY 3'),
      ).toEqual([
        { account_id: LOCAL_ACCOUNT_ID, id: 'wf', version: 1 },
        { account_id: LOCAL_ACCOUNT_ID, id: 'wf', version: 2 },
      ]);
      await migrate(db.url, 'up');
      expect(
        await rows('SELECT account_id FROM workflow_definition WHERE account_id = $1', [b]),
      ).toEqual([{ account_id: b }]);
    } finally {
      await db.drop();
    }
  }, 60_000);
});

describe('schema (migrated test database)', () => {
  const db = useTestDatabase();

  it('every column matches db/types.ts (name, pg type, nullability)', async () => {
    const { rows } = await db.pool.query<{
      table_name: string;
      column_name: string;
      udt_name: string;
      is_nullable: 'YES' | 'NO';
    }>(
      `SELECT table_name, column_name, udt_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> 'pgmigrations'`,
    );
    const actual: Record<string, Record<string, { udt: string; nullable: boolean }>> = {};
    for (const r of rows) {
      (actual[r.table_name] ??= {})[r.column_name] = {
        udt: r.udt_name,
        nullable: r.is_nullable === 'YES',
      };
    }
    expect(actual).toEqual(SCHEMA);
  });

  it('enum labels match the shared domain enums, in order', async () => {
    const { rows } = await db.pool.query<{ typname: string; labels: string[] }>(
      `SELECT t.typname, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
       FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY t.typname`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.typname, r.labels]))).toEqual(ENUMS);
  });

  it('has the indexes 02/10-contracts pin', async () => {
    const { rows } = await db.pool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'",
    );
    const defs = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    expect(defs.ticket_status_priority_idx).toMatch(
      /ON public\.ticket USING btree \(status, priority\)$/,
    );
    expect(defs.ticket_ready_queue_idx).toMatch(
      /ON public\.ticket USING btree \(account_id, queue_position, priority, created_at\) WHERE \(status = 'ready'::ticket_status\)$/,
    );
    expect(defs.session_status_idx).toMatch(/ON public\.session USING btree \(status\)$/);
    expect(defs.session_one_live_per_ticket).toMatch(
      /^CREATE UNIQUE INDEX .* ON public\.session USING btree \(ticket_id\) WHERE \(status <> ALL \(ARRAY\['done'.*'failed'.*'lost'.*\]\)\)$/,
    );
    expect(defs.input_request_open_idx).toMatch(/\(session_id\) WHERE \(answer IS NULL\)$/);
    expect(defs.event_session_id_idx).toMatch(/ON public\.event USING btree \(session_id, id\)$/);
    expect(defs.outbox_command_id_key).toMatch(/^CREATE UNIQUE INDEX .* \(command_id\)$/);

    // M2-T03.
    expect(defs.app_user_email_key).toMatch(
      /^CREATE UNIQUE INDEX .* ON public\.app_user USING btree \(lower\(email\)\)$/,
    );
    expect(defs.web_session_user_id_idx).toMatch(/ON public\.web_session USING btree \(user_id\)$/);
    expect(defs.web_session_expires_at_idx).toMatch(
      /ON public\.web_session USING btree \(expires_at\)$/,
    );
    expect(defs.account_member_user_id_idx).toMatch(/\(user_id\)$/);
    expect(defs.invite_token_hash_key).toMatch(/^CREATE UNIQUE INDEX .* \(token_hash\)$/);
    expect(defs.password_reset_token_hash_key).toMatch(/^CREATE UNIQUE INDEX .* \(token_hash\)$/);
    // M2-T09.
    expect(defs.enrollment_token_token_hash_key).toMatch(/^CREATE UNIQUE INDEX .* \(token_hash\)$/);
    expect(defs.machine_credential_secret_hash_key).toMatch(
      /^CREATE UNIQUE INDEX .* \(secret_hash\)$/,
    );
    expect(defs.machine_credential_machine_id_idx).toMatch(/\(machine_id\)$/);
    expect(defs.machine_capability_pkey).toMatch(
      /^CREATE UNIQUE INDEX .* ON public\.machine_capability USING btree \(machine_id, key\)$/,
    );
    expect(defs.machine_alert_open_idx).toMatch(/\(machine_id\) WHERE \(cleared_at IS NULL\)$/);
    // UX-15.
    expect(defs.push_subscription_endpoint_key).toMatch(/^CREATE UNIQUE INDEX .* \(endpoint\)$/);
    expect(defs.push_subscription_account_user_idx).toMatch(
      /ON public\.push_subscription USING btree \(account_id, user_id\)$/,
    );
    expect(defs.outbox_push_idem_idx).toMatch(
      /^CREATE UNIQUE INDEX .* ON public\.outbox USING btree \(target, idempotency_key\) WHERE \(target ~~ 'user:%'::text\)$/,
    );
    // UX-13a.
    expect(defs.agent_account_id_name_key).toMatch(
      /^CREATE UNIQUE INDEX .* ON public\.agent USING btree \(account_id, name\)$/,
    );
    expect(defs.ticket_agent_id_idx).toMatch(
      /ON public\.ticket USING btree \(agent_id\) WHERE \(agent_id IS NOT NULL\)$/,
    );
    for (const table of [
      'enrollment_token',
      'machine_credential',
      'machine_capability',
      'machine_alert',
      'agent',
    ]) {
      expect(defs[`${table}_account_id_idx`]).toBe(
        `CREATE INDEX ${table}_account_id_idx ON public.${table} USING btree (account_id)`,
      );
    }
    for (const table of M1_TABLES) {
      const columns = table === 'event' ? 'account_id, id' : 'account_id';
      expect([table, defs[`${table}_account_id_idx`]]).toEqual([
        table,
        `CREATE INDEX ${table}_account_id_idx ON public.${table} USING btree (${columns})`,
      ]);
    }
  });

  it('inserts and reads back one row per table', async () => {
    const pool = db.pool;
    const m = await pool.query<MachineRow>(
      `INSERT INTO machine (id, hostname, os, arch, tags, status, cpu_total, mem_total_mb,
         disk_free_mb, budget_cpu, budget_mem_mb, max_sessions, max_concurrent_builds)
       VALUES ('m-rows', 'box', 'darwin', 'arm64', '{macos}', 'online', 10, 32768, 500000, 8,
         24576, 3, 1) RETURNING *`,
    );
    expect(m.rows[0]).toMatchObject({ tags: ['macos'], status: 'online', last_seq: null });
    expect(m.rows[0]?.created_at).toBeInstanceOf(Date);

    const mr = await pool.query<MachineRepoRow>(
      `INSERT INTO machine_repo (machine_id, repo, path, head_commit, tree_clean)
       VALUES ('m-rows', 'github.com/org/app', '/src/app', 'abc123', true) RETURNING *`,
    );
    expect(mr.rows[0]).toMatchObject({ tree_clean: true, mode: 'reference', remote: null });

    const wf = await pool.query<WorkflowDefinitionRow>(
      `INSERT INTO workflow_definition (id, version, definition)
       VALUES ('pr_flow', 1, '{"id":"pr_flow","start":"implement","states":{}}') RETURNING *`,
    );
    expect(wf.rows[0]?.definition).toMatchObject({ id: 'pr_flow' });

    const tk = await pool.query<TicketRow>(
      `INSERT INTO ticket (repo, title, workflow_id, repo_allow_machines)
       VALUES ('github.com/org/app', 'Do it', 'pr_flow', '{m-rows}') RETURNING *`,
    );
    const tkt = tk.rows[0]!;
    expect(tkt).toMatchObject({
      status: 'ready',
      priority: 3, // ADR-0036: the default P3
      body: '',
      required_tags: [],
      repo_allow_machines: ['m-rows'],
      workflow_version: null,
    });

    const s = await pool.query<SessionRow>(
      `INSERT INTO session (ticket_id, machine_id, workflow_id, workflow_version, port_range,
         pending_answer, spend_usd)
       VALUES ($1, 'm-rows', 'pr_flow', 1, int4range(41000, 41010), $2, 0.25) RETURNING *`,
      [tkt.id, { input_request_id: 'x', answer: 'yes' }],
    );
    const ses = s.rows[0]!;
    expect(ses).toMatchObject({
      status: 'queued',
      workflow_state: null,
      port_range: '[41000,41010)',
      pending_answer: { input_request_id: 'x', answer: 'yes' },
      spend_usd: '0.25',
      wall_seconds: '0',
      retry_counters: {},
      claude_spend_totals: {},
      state_visits: {},
      context: {},
      agent_process_live: false,
      waiting_for_build_slot: false,
      state_deadline: null,
    });
    expect(ses.fencing_token).toMatch(/^\d+$/);

    const ir = await pool.query<InputRequestRow>(
      `INSERT INTO input_request (session_id, kind, question, return_to)
       VALUES ($1, 'agent_question', 'Which DB?', 'implement') RETURNING *`,
      [ses.id],
    );
    expect(ir.rows[0]).toMatchObject({ kind: 'agent_question', answer: null });

    const ev = await pool.query<EventRow>(
      `INSERT INTO event (session_id, type, payload, fencing_token)
       VALUES ($1, 'state.entered', '{"state":"implement"}', $2) RETURNING *`,
      [ses.id, ses.fencing_token],
    );
    expect(ev.rows[0]).toMatchObject({ type: 'state.entered', fencing_token: ses.fencing_token });
    expect(ev.rows[0]?.id).toMatch(/^\d+$/);

    const ob = await pool.query<OutboxRow>(
      `INSERT INTO outbox (command_id, target, kind, session_id, payload, fencing_token)
       VALUES (gen_random_uuid(), 'machine:m-rows', 'start_session', $1, '{}', $2) RETURNING *`,
      [ses.id, ses.fencing_token],
    );
    expect(ob.rows[0]).toMatchObject({ status: 'pending', attempts: 0, last_error: null });

    // M1 inserts don't name account_id: the temporary default (TD-109) puts them in `local`.
    for (const row of [m, mr, wf, tk, s, ir, ev, ob].map((r) => r.rows[0])) {
      expect(row).toMatchObject({ account_id: LOCAL_ACCOUNT_ID });
    }

    // M2-T03 instance tables; `account` keeps only the migration's `local` row.
    const u = await pool.query<AppUserRow>(
      `INSERT INTO app_user (email, display_name, password_hash)
       VALUES ('Ben@Example.com', 'Ben', '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA')
       RETURNING *`,
    );
    const user = u.rows[0]!;
    expect(user).toMatchObject({ is_admin: false, disabled_at: null });
    expect(user.password_changed_at).toBeInstanceOf(Date);

    const am = await pool.query<AccountMemberRow>(
      `INSERT INTO account_member (account_id, user_id, role) VALUES ($1, $2, 'owner')
       RETURNING *`,
      [LOCAL_ACCOUNT_ID, user.id],
    );
    expect(am.rows[0]).toMatchObject({ role: 'owner' });

    const idHash = randomBytes(32);
    const ws = await pool.query<WebSessionRow>(
      `INSERT INTO web_session (id_hash, user_id, account_id, expires_at)
       VALUES ($1, $2, $3, now() + interval '30 days') RETURNING *`,
      [idHash, user.id, LOCAL_ACCOUNT_ID],
    );
    expect(Buffer.isBuffer(ws.rows[0]?.id_hash)).toBe(true);
    expect(ws.rows[0]?.id_hash.equals(idHash)).toBe(true);
    expect(ws.rows[0]).toMatchObject({ user_agent: null, ip: null });

    const inv = await pool.query<InviteRow>(
      `INSERT INTO invite (token_hash, claims_account, expires_at)
       VALUES ($1, $2, now() + interval '1 hour') RETURNING *`,
      [randomBytes(32), LOCAL_ACCOUNT_ID],
    );
    expect(inv.rows[0]).toMatchObject({ created_by: null, is_admin: false, used_at: null });
    expect(Buffer.isBuffer(inv.rows[0]?.token_hash)).toBe(true);

    const pr = await pool.query<PasswordResetRow>(
      `INSERT INTO password_reset (token_hash, user_id, expires_at)
       VALUES ($1, $2, now() + interval '1 hour') RETURNING *`,
      [randomBytes(32), user.id],
    );
    expect(pr.rows[0]).toMatchObject({ created_by: null, used_at: null });

    // M2-T09 machine tables (account_id named: they have no default).
    const et = await pool.query<EnrollmentTokenRow>(
      `INSERT INTO enrollment_token (account_id, token_hash, expires_at, used_by_machine)
       VALUES ($1, $2, now() + interval '30 minutes', 'm-rows') RETURNING *`,
      [LOCAL_ACCOUNT_ID, randomBytes(32)],
    );
    expect(et.rows[0]).toMatchObject({ created_by: null, used_at: null });
    expect(Buffer.isBuffer(et.rows[0]?.token_hash)).toBe(true);
    const mc = await pool.query<MachineCredentialRow>(
      `INSERT INTO machine_credential (machine_id, account_id, secret_hash)
       VALUES ('m-rows', $1, $2) RETURNING *`,
      [LOCAL_ACCOUNT_ID, randomBytes(32)],
    );
    expect(mc.rows[0]).toMatchObject({ last_used_at: null, revoked_at: null });
    const cap = await pool.query<MachineCapabilityRow>(
      `INSERT INTO machine_capability (machine_id, account_id, key, kind, name, version)
       VALUES ('m-rows', $1, 'cli:gh', 'cli', 'gh', '2.60.0') RETURNING *`,
      [LOCAL_ACCOUNT_ID],
    );
    expect(cap.rows[0]).toMatchObject({ detail: {}, version: '2.60.0' });
    const al = await pool.query<MachineAlertRow>(
      `INSERT INTO machine_alert (machine_id, account_id, session_id, kind, detail)
       VALUES ('m-rows', $1, $2, 'git_tamper', '{"files":["config"]}') RETURNING *`,
      [LOCAL_ACCOUNT_ID, ses.id],
    );
    expect(al.rows[0]).toMatchObject({ kind: 'git_tamper', cleared_at: null });

    // M2-T29c permission prompts (account_id named: no default).
    const prq = await pool.query<PermissionRequestRow>(
      `INSERT INTO permission_request (id, account_id, session_id, machine_id, fencing_token, tool,
         input, expires_at)
       VALUES (gen_random_uuid(), $1, $2, 'm-rows', $3, 'Bash', '{"command":"ls"}',
         now() + interval '30 minutes') RETURNING *`,
      [LOCAL_ACCOUNT_ID, ses.id, ses.fencing_token],
    );
    expect(prq.rows[0]).toMatchObject({
      status: 'pending',
      suggestions: [],
      behavior: null,
      decided_by: null,
      resolved_at: null,
      fencing_token: ses.fencing_token,
    });
    expect((await pool.query<TicketRow>('SELECT * FROM ticket')).rows[0]?.session_allow).toEqual(
      [],
    );

    // UX-15 (account_id named: no default; user_id may be the virtual local user).
    const ps = await pool.query<PushSubscriptionRow>(
      `INSERT INTO push_subscription (account_id, user_id, endpoint, p256dh, auth)
       VALUES ($1, gen_random_uuid(), 'https://push.example/abc', 'k', 'a') RETURNING *`,
      [LOCAL_ACCOUNT_ID],
    );
    expect(ps.rows[0]).toMatchObject({ failures: 0, last_ok_at: null, user_agent: null });

    // UX-13a: an agent, and the ticket assigned to it.
    const ag = await pool.query<AgentRow>(
      "INSERT INTO agent (account_id, name) VALUES ($1, 'Ada') RETURNING *",
      [LOCAL_ACCOUNT_ID],
    );
    expect(ag.rows[0]).toMatchObject({ name: 'Ada', last_assigned_at: null });
    await pool.query('UPDATE ticket SET agent_id = $1', [ag.rows[0]!.id]);
    expect((await pool.query<TicketRow>('SELECT * FROM ticket')).rows[0]?.agent_id).toBe(
      ag.rows[0]!.id,
    );

    const lt = await pool.query<LoginThrottleRow>(
      "INSERT INTO login_throttle (email_norm) VALUES ('ben@example.com') RETURNING *",
    );
    expect(lt.rows[0]).toMatchObject({ failures: 0, lockouts: 0, locked_until: null });

    // ADR-0028: an OAuth client, a code and a token (user_id may be the virtual local user).
    await pool.query(
      "INSERT INTO oauth_client (id, name, redirect_uris) VALUES ('c1', 'Claude', '{https://claude.ai/cb}')",
    );
    const oc = await pool.query<OAuthCodeRow>(
      `INSERT INTO oauth_code (code_hash, client_id, account_id, user_id, grant_id, redirect_uri,
         code_challenge, expires_at)
       VALUES ($1, 'c1', $2, gen_random_uuid(), gen_random_uuid(), 'https://claude.ai/cb', 'ch',
         now() + interval '1 minute') RETURNING *`,
      [randomBytes(32), LOCAL_ACCOUNT_ID],
    );
    expect(oc.rows[0]).toMatchObject({ used_at: null });
    const ot = await pool.query<OAuthTokenRow>(
      `INSERT INTO oauth_token (token_hash, kind, grant_id, client_id, account_id, user_id,
         expires_at)
       VALUES ($1, 'access', gen_random_uuid(), 'c1', $2, gen_random_uuid(),
         now() + interval '1 hour') RETURNING *`,
      [randomBytes(32), LOCAL_ACCOUNT_ID],
    );
    expect(ot.rows[0]).toMatchObject({ kind: 'access', revoked_at: null });
    await expectPgError(
      pool.query(
        `INSERT INTO oauth_token (token_hash, kind, grant_id, client_id, account_id, user_id,
           expires_at) VALUES ($1, 'id', gen_random_uuid(), 'c1', $2, gen_random_uuid(), now())`,
        [randomBytes(32), LOCAL_ACCOUNT_ID],
      ),
      '23514',
    );

    // ADR-0030: a repo's check override; the repo key can't be empty.
    const rc = await pool.query<RepoChecksRow>(
      `INSERT INTO repo_checks (account_id, repo, config)
       VALUES ($1, 'github.com/acme/app', '{"checks":[{"name":"B","cmd":"make"}]}') RETURNING *`,
      [LOCAL_ACCOUNT_ID],
    );
    expect(rc.rows[0]).toMatchObject({ updated_by: null, config: { checks: [{ cmd: 'make' }] } });
    await expectPgError(
      pool.query("INSERT INTO repo_checks (account_id, repo, config) VALUES ($1, '', '{}')", [
        LOCAL_ACCOUNT_ID,
      ]),
      '23514',
    );

    // ADR-0032: a schedule, linked to the ticket as its last run; the run key is unique.
    const sch = await pool.query<TicketScheduleRow>(
      `INSERT INTO ticket_schedule (account_id, name, cron, title, repo, kind, last_ticket_id)
       VALUES ($1, 'Daily', '0 9 * * *', 'Sweep', 'github.com/org/app', 'work', $2) RETURNING *`,
      [LOCAL_ACCOUNT_ID, tkt.id],
    );
    expect(sch.rows[0]).toMatchObject({
      timezone: 'UTC',
      enabled: true,
      workflow_id: 'routine',
      body: '',
      priority: 3,
      required_tags: [],
      machine_ids: null,
      next_run_at: null,
    });
    await expectPgError(
      pool.query(
        "INSERT INTO ticket_schedule (account_id, name, cron, title, repo, kind) VALUES ($1, '', 'x', 't', 'r', 'work')",
        [LOCAL_ACCOUNT_ID],
      ),
      '23514',
    );
    const run = '2026-11-03T09:00:00Z';
    await pool.query('UPDATE ticket SET schedule_id = $1, scheduled_for = $2 WHERE id = $3', [
      sch.rows[0]!.id,
      run,
      tkt.id,
    ]);
    await expectPgError(
      pool.query(
        "INSERT INTO ticket (repo, title, workflow_id, schedule_id, scheduled_for) VALUES ('r', 'again', 'pr_flow', $1, $2)",
        [sch.rows[0]!.id, run],
      ),
      '23505',
    );

    // ADR-0050: a pre-check for the schedule's run; one open per schedule, the skip reasons.
    const pc = await pool.query<SchedulePrecheckRow>(
      `INSERT INTO schedule_precheck (account_id, schedule_id, scheduled_for, machine_id,
         command_id, timeout_ms)
       VALUES ($1, $2, $3, 'm-rows', gen_random_uuid(), 60000) RETURNING *`,
      [LOCAL_ACCOUNT_ID, sch.rows[0]!.id, run],
    );
    expect(pc.rows[0]).toMatchObject({ status: 'queued', exit_code: null, finished_at: null });
    await expectPgError(
      pool.query(
        `INSERT INTO schedule_precheck (account_id, schedule_id, scheduled_for, machine_id,
           command_id, timeout_ms)
         VALUES ($1, $2, $3, 'm-rows', gen_random_uuid(), 60000)`,
        [LOCAL_ACCOUNT_ID, sch.rows[0]!.id, run],
      ),
      '23505',
    );
    await pool.query(
      "UPDATE ticket_schedule SET last_skip_reason = 'precheck_nothing', precheck = $2::jsonb WHERE id = $1",
      [sch.rows[0]!.id, JSON.stringify({ cmd: 'true', timeout: '60s', dedupe: true })],
    );
    await expectPgError(
      pool.query("UPDATE ticket_schedule SET last_skip_reason = 'bored' WHERE id = $1", [
        sch.rows[0]!.id,
      ]),
      '23514',
    );

    // ADR-0033 P2: an analyst job and its insight; one job per idempotency key, one insight per
    // session and schema version, and the status CHECK.
    const job = await pool.query<AssistantJobRow>(
      `INSERT INTO assistant_job (account_id, kind, session_id, ticket_id, schema_version,
         machine_id, command_id, idempotency_key)
       VALUES ($1, 'session_insight', $2, $3, 1, 'm-rows', gen_random_uuid(), $4) RETURNING *`,
      [LOCAL_ACCOUNT_ID, ses.id, tkt.id, `insight:${ses.id}:1`],
    );
    expect(job.rows[0]).toMatchObject({ status: 'queued', error: null, finished_at: null });
    await expectPgError(
      pool.query(
        `INSERT INTO assistant_job (account_id, kind, session_id, ticket_id, schema_version,
           machine_id, command_id, idempotency_key)
         VALUES ($1, 'session_insight', $2, $3, 1, 'm-rows', gen_random_uuid(), $4)`,
        [LOCAL_ACCOUNT_ID, ses.id, tkt.id, `insight:${ses.id}:1`],
      ),
      '23505',
    );
    await expectPgError(
      pool.query("UPDATE assistant_job SET status = 'lost' WHERE id = $1", [job.rows[0]!.id]),
      '23514',
    );
    const ins = await pool.query<SessionInsightRow>(
      `INSERT INTO session_insight (account_id, session_id, ticket_id, schema_version, model, insight)
       VALUES ($1, $2, $3, 1, 'haiku', '{"summary":"s"}') RETURNING *`,
      [LOCAL_ACCOUNT_ID, ses.id, tkt.id],
    );
    expect(ins.rows[0]).toMatchObject({ machine_id: null, insight: { summary: 's' } });
    await expectPgError(
      pool.query(
        `INSERT INTO session_insight (account_id, session_id, ticket_id, schema_version, model, insight)
         VALUES ($1, $2, $3, 1, 'haiku', '{}')`,
        [LOCAL_ACCOUNT_ID, ses.id, tkt.id],
      ),
      '23505',
    );

    // 06 §Proposed tickets: one decision per (ticket, proposal), and the status CHECK.
    const pd = await pool.query<TicketProposalDecisionRow>(
      `INSERT INTO ticket_proposal_decision (ticket_id, proposal_id, account_id, status)
       VALUES ($1, '0123456789abcdef', $2, 'dismissed') RETURNING *`,
      [tkt.id, LOCAL_ACCOUNT_ID],
    );
    expect(pd.rows[0]).toMatchObject({ status: 'dismissed', created_ticket_id: null });
    await expectPgError(
      pool.query(
        `INSERT INTO ticket_proposal_decision (ticket_id, proposal_id, account_id, status)
         VALUES ($1, '0123456789abcdef', $2, 'approved')`,
        [tkt.id, LOCAL_ACCOUNT_ID],
      ),
      '23505',
    );
    await expectPgError(
      pool.query(
        `INSERT INTO ticket_proposal_decision (ticket_id, proposal_id, account_id, status)
         VALUES ($1, 'fedcba9876543210', $2, 'pending')`,
        [tkt.id, LOCAL_ACCOUNT_ID],
      ),
      '23514',
    );

    // ADR-0033 P3: a change proposal; the kind and status CHECKs.
    const cp = await pool.query<ChangeProposalRow>(
      `INSERT INTO change_proposal (account_id, kind, title, payload, base, diff, rationale,
         evidence, expected_effect, rollback)
       VALUES ($1, 'repo_checks', 't', '{}', '{}', '[]', 'r', '[]', '{}', 'rb') RETURNING *`,
      [LOCAL_ACCOUNT_ID],
    );
    expect(cp.rows[0]).toMatchObject({ status: 'proposed', review: null, applied_at: null });
    await expectPgError(
      pool.query("UPDATE change_proposal SET status = 'done' WHERE id = $1", [cp.rows[0]!.id]),
      '23514',
    );
    await expectPgError(
      pool.query("UPDATE change_proposal SET kind = 'machine_settings' WHERE id = $1", [
        cp.rows[0]!.id,
      ]),
      '23514',
    );

    // 06 §Attachments: an upload and its bytes; the source and sha256 CHECKs.
    const att = await pool.query<AttachmentRow>(
      `INSERT INTO attachment (account_id, ticket_id, source, name, mime, size_bytes, sha256)
       VALUES ($1, $2, 'human', 'a.png', 'image/png', 3, $3) RETURNING *`,
      [LOCAL_ACCOUNT_ID, tkt.id, Buffer.alloc(32)],
    );
    expect(att.rows[0]).toMatchObject({ session_id: null, caption: null });
    expect(att.rows[0]?.sha256).toBeInstanceOf(Buffer);
    await pool.query(
      'INSERT INTO attachment_content (attachment_id, account_id, data) VALUES ($1, $2, $3)',
      [att.rows[0]!.id, LOCAL_ACCOUNT_ID, Buffer.from([1, 2, 3])],
    );
    await expectPgError(
      pool.query("UPDATE attachment SET source = 'robot' WHERE id = $1", [att.rows[0]!.id]),
      '23514',
    );
    await expectPgError(
      pool.query('UPDATE attachment SET sha256 = $2 WHERE id = $1', [
        att.rows[0]!.id,
        Buffer.alloc(3),
      ]),
      '23514',
    );

    // ADR-0038: a hosted page; the share columns are all set or all null.
    const pg = await pool.query<PageRow>(
      `INSERT INTO page (account_id, ticket_id, workflow_state, title, html, size_bytes, expires_at)
       VALUES ($1, $2, 'planning', 'Mockup', '<p>x</p>', 8, now() + interval '7 days') RETURNING *`,
      [LOCAL_ACCOUNT_ID, tkt.id],
    );
    expect(pg.rows[0]).toMatchObject({ session_id: null, share_token: null, shared_by: null });
    await expectPgError(
      pool.query("UPDATE page SET share_token = 'x' WHERE id = $1", [pg.rows[0]!.id]),
      '23514',
    );
    await expectPgError(
      pool.query("UPDATE page SET title = '' WHERE id = $1", [pg.rows[0]!.id]),
      '23514',
    );

    // R4: a run_gate self-check; finished and passed are set together.
    const sc = await pool.query<SelfCheckRunRow>(
      `INSERT INTO self_check_run (account_id, ticket_id, session_id, workflow_state, transition, sha)
       VALUES ($1, $2, $3, 'implementing', 'pr_ready', $4) RETURNING *`,
      [LOCAL_ACCOUNT_ID, tkt.id, ses.id, 'a'.repeat(40)],
    );
    expect(sc.rows[0]).toMatchObject({ finished_at: null, passed: null, results: null });
    await expectPgError(
      pool.query('UPDATE self_check_run SET passed = true WHERE id = $1', [sc.rows[0]!.id]),
      '23514',
    );

    // R11: an account's webhook secret (one per account) and a delivery (dedup by its id).
    await pool.query("INSERT INTO github_webhook (account_id, secret) VALUES ($1, 'hush')", [
      LOCAL_ACCOUNT_ID,
    ]);
    await expectPgError(
      pool.query("INSERT INTO github_webhook (account_id, secret) VALUES ($1, 'again')", [
        LOCAL_ACCOUNT_ID,
      ]),
      '23505',
    );
    const delivery = [LOCAL_ACCOUNT_ID, new Date()];
    await pool.query(
      "INSERT INTO github_webhook_delivery (delivery_id, account_id, event, received_at) VALUES ('d-1', $1, 'check_run', $2)",
      delivery,
    );
    await expectPgError(
      pool.query(
        "INSERT INTO github_webhook_delivery (delivery_id, account_id, event, received_at) VALUES ('d-1', $1, 'check_run', $2)",
        delivery,
      ),
      '23505',
    );

    // ADR-0047: a user-level memory (one name per account; the body's size is bounded).
    await pool.query(
      "INSERT INTO user_memory (account_id, name, description, body) VALUES ($1, 'flags', 'd', 'b')",
      [LOCAL_ACCOUNT_ID],
    );
    await expectPgError(
      pool.query(
        "INSERT INTO user_memory (account_id, name, description, body) VALUES ($1, 'flags', 'd', 'c')",
        [LOCAL_ACCOUNT_ID],
      ),
      '23505',
    );
    await expectPgError(
      pool.query(
        "INSERT INTO user_memory (account_id, name, description, body) VALUES ($1, 'big', 'd', repeat('x', 8193))",
        [LOCAL_ACCOUNT_ID],
      ),
      '23514',
    );

    // Every table has exactly the row just written.
    for (const table of TABLES) {
      const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
      expect([table, rows[0]?.n]).toEqual([table, '1']);
    }
  });

  it('rejects unknown enum values and a duplicate outbox command_id', async () => {
    await expectPgError(
      db.pool.query(
        `INSERT INTO machine (id, hostname, os, arch, status, cpu_total, mem_total_mb,
           disk_free_mb, budget_cpu, budget_mem_mb, max_sessions, max_concurrent_builds)
         VALUES ('m-bad', 'h', 'linux', 'x64', 'asleep', 1, 1, 1, 1, 1, 1, 1)`,
      ),
      '22P02',
    );
    const id = '7d3f0d3c-8f4e-4b0b-9a6e-0d2b3c4d5e6f';
    const insert = () =>
      db.pool.query(
        `INSERT INTO outbox (command_id, target, kind, payload, account_id)
         VALUES ($1, 'connector:github', 'connector_call', '{}', '00000000-0000-4000-8000-000000000001')`,
        [id],
      );
    await insert();
    await expectPgError(insert(), '23505', 'outbox_command_id_key');
  });

  it('permission_request CHECKs keep status, decision and expiry consistent (M2-T29c)', async () => {
    const pool = db.pool;
    await pool.query(
      `INSERT INTO machine (id, hostname, os, arch, cpu_total, mem_total_mb, disk_free_mb,
         budget_cpu, budget_mem_mb, max_sessions, max_concurrent_builds)
       VALUES ('m-prq', 'h', 'linux', 'x64', 1, 1, 1, 1, 1, 1, 1)`,
    );
    await pool.query(
      `INSERT INTO workflow_definition (id, version, definition) VALUES ('wf_prq', 1, '{}')`,
    );
    const t = await pool.query<{ id: string }>(
      "INSERT INTO ticket (repo, title, workflow_id) VALUES ('r', 't', 'wf_prq') RETURNING id",
    );
    const sess = await pool.query<{ id: string }>(
      `INSERT INTO session (ticket_id, workflow_id, workflow_version) VALUES ($1, 'wf_prq', 1)
       RETURNING id`,
      [t.rows[0]!.id],
    );
    const insert = (cols: string, vals: string) =>
      pool.query(
        `INSERT INTO permission_request (id, account_id, session_id, machine_id, fencing_token,
           tool, input, expires_at${cols})
         VALUES (gen_random_uuid(), $1, $2, 'm-prq', 1, 'Bash', '{}', now()${vals})`,
        [LOCAL_ACCOUNT_ID, sess.rows[0]!.id],
      );
    // Decided without a behavior; a behavior while pending; expired without a reason; a reason
    // while pending; resolved while pending; a deny with scope always; a rule without always.
    for (const [cols, vals] of [
      [', status, resolved_at', ", 'allowed', now()"],
      [', behavior, scope', ", 'allow', 'once'"],
      [', status, resolved_at', ", 'expired', now()"],
      [', expired_reason', ", 'timeout'"],
      [', resolved_at', ', now()'],
      [', status, behavior, scope, resolved_at', ", 'denied', 'deny', 'always', now()"],
      [
        ', status, behavior, scope, rule, resolved_at',
        ", 'allowed', 'allow', 'once', 'Bash(ls)', now()",
      ],
      [', status', ", 'maybe'"],
    ] as const) {
      await expectPgError(insert(cols, vals), '23514');
    }
    await insert(
      ', status, behavior, scope, rule, resolved_at',
      ", 'allowed', 'allow', 'always', 'Bash(ls)', now()",
    );
    await insert(', status, expired_reason, resolved_at', ", 'expired', 'agent_gone', now()");
  });

  describe('accounts and sign-in constraints (M2-T03)', () => {
    const user = async (email: string) =>
      (
        await db.pool.query<{ id: string }>(
          "INSERT INTO app_user (email, display_name, password_hash) VALUES ($1, 'x', 'h') RETURNING id",
          [email],
        )
      ).rows[0]!.id;

    it('emails are unique case-insensitively', async () => {
      await user('Dup@Example.com');
      await expectPgError(user('dup@example.COM'), '23505', 'app_user_email_key');
    });

    it('token hashes are unique and 32 bytes', async () => {
      const hash = randomBytes(32);
      const invite = (h: Buffer) =>
        db.pool.query('INSERT INTO invite (token_hash, expires_at) VALUES ($1, now())', [h]);
      await invite(hash);
      await expectPgError(invite(hash), '23505', 'invite_token_hash_key');
      await expectPgError(invite(randomBytes(16)), '23514');
      const id = await user('reset@example.com');
      const reset = (h: Buffer) =>
        db.pool.query(
          'INSERT INTO password_reset (token_hash, user_id, expires_at) VALUES ($1, $2, now())',
          [h, id],
        );
      await reset(hash);
      await expectPgError(reset(hash), '23505', 'password_reset_token_hash_key');
      await expectPgError(
        db.pool.query(
          `INSERT INTO web_session (id_hash, user_id, account_id, expires_at)
           VALUES ($1, $2, $3, now())`,
          [randomBytes(31), id, LOCAL_ACCOUNT_ID],
        ),
        '23514',
      );
    });

    it('account_member.role is owner or member', async () => {
      const id = await user('role@example.com');
      await expectPgError(
        db.pool.query(
          "INSERT INTO account_member (account_id, user_id, role) VALUES ($1, $2, 'admin')",
          [LOCAL_ACCOUNT_ID, id],
        ),
        '23514',
      );
    });

    it('account_id must name an account', async () => {
      await db.pool.query(
        `INSERT INTO workflow_definition (id, version, definition) VALUES ('wf_acct', 1, '{}')
         ON CONFLICT DO NOTHING`,
      );
      await expectPgError(
        db.pool.query(
          `INSERT INTO ticket (repo, title, workflow_id, account_id)
           VALUES ('r', 't', 'wf_acct', gen_random_uuid())`,
        ),
        '23503',
        'ticket_account_id_fkey',
      );
    });
  });

  describe('session_one_live_per_ticket', () => {
    async function newTicket(): Promise<string> {
      await db.pool.query(
        `INSERT INTO workflow_definition (id, version, definition) VALUES ('wf_live', 1, '{}')
         ON CONFLICT DO NOTHING`,
      );
      const { rows } = await db.pool.query<{ id: string }>(
        "INSERT INTO ticket (repo, title, workflow_id) VALUES ('r', 't', 'wf_live') RETURNING id",
      );
      return rows[0]!.id;
    }
    const newSession = (ticketId: string, status = 'queued') =>
      db.pool.query<{ id: string }>(
        `INSERT INTO session (ticket_id, workflow_id, workflow_version, status)
         VALUES ($1, 'wf_live', 1, $2) RETURNING id`,
        [ticketId, status],
      );

    it('a second live session for one ticket fails', async () => {
      const ticketId = await newTicket();
      await newSession(ticketId, 'running');
      for (const status of ['queued', 'assigned', 'needs_input', 'waiting_external']) {
        await expectPgError(newSession(ticketId, status), '23505', 'session_one_live_per_ticket');
      }
    });

    it('allows any number of finished sessions, plus one live one', async () => {
      const ticketId = await newTicket();
      for (const status of ['done', 'failed', 'lost', 'failed']) await newSession(ticketId, status);
      const live = await newSession(ticketId, 'queued');
      await expectPgError(newSession(ticketId, 'running'), '23505', 'session_one_live_per_ticket');
      // Ending the live one frees the slot.
      await db.pool.query("UPDATE session SET status = 'lost' WHERE id = $1", [live.rows[0]!.id]);
      await newSession(ticketId, 'queued');
    });

    it('another ticket is unaffected', async () => {
      const a = await newTicket();
      const b = await newTicket();
      await newSession(a);
      await newSession(b);
    });
  });

  describe('fencing_seq', () => {
    it('nextval increments, globally', async () => {
      const { rows } = await db.pool.query<{ a: string; b: string }>(
        "SELECT nextval('fencing_seq') AS a, nextval('fencing_seq') AS b",
      );
      const { a, b } = rows[0]!;
      expect(BigInt(b)).toBe(BigInt(a) + 1n);
      const { rows: type } = await db.pool.query<{ data_type: string }>(
        "SELECT data_type FROM information_schema.sequences WHERE sequence_name = 'fencing_seq'",
      );
      expect(type[0]?.data_type).toBe('bigint');
    });

    it('each new session takes a fresh, higher token; a requeue bumps it again', async () => {
      await db.pool.query(
        `INSERT INTO workflow_definition (id, version, definition) VALUES ('wf_fence', 1, '{}')
         ON CONFLICT DO NOTHING`,
      );
      const tickets = await db.pool.query<{ id: string }>(
        "INSERT INTO ticket (repo, title, workflow_id) VALUES ('r', 'a', 'wf_fence'), ('r', 'b', 'wf_fence') RETURNING id",
      );
      const tokens: bigint[] = [];
      for (const { id } of tickets.rows) {
        const { rows } = await db.pool.query<{ id: string; fencing_token: string }>(
          `INSERT INTO session (ticket_id, workflow_id, workflow_version)
           VALUES ($1, 'wf_fence', 1) RETURNING id, fencing_token`,
          [id],
        );
        tokens.push(BigInt(rows[0]!.fencing_token));
      }
      expect(tokens[1]! > tokens[0]!).toBe(true);
      const { rows } = await db.pool.query<{ fencing_token: string }>(
        `UPDATE session SET fencing_token = nextval('fencing_seq')
         WHERE ticket_id = $1 RETURNING fencing_token`,
        [tickets.rows[0]!.id],
      );
      expect(BigInt(rows[0]!.fencing_token) > tokens[1]!).toBe(true);
    });
  });

  describe('createDb + withTransaction', () => {
    it('createDb returns a pool on the given URL', async () => {
      const pool = createDb({ databaseUrl: db.url });
      try {
        const { rows } = await pool.query<{ db: string }>('SELECT current_database() AS db');
        expect(rows[0]?.db).toBe(db.name);
      } finally {
        await pool.end();
      }
    });

    it('commits on success and rolls back on throw', async () => {
      const pool = createDb({ databaseUrl: db.url });
      try {
        const insert = (tx: Q, id: string) =>
          tx.query(
            `INSERT INTO machine (id, hostname, os, arch, cpu_total, mem_total_mb, disk_free_mb,
               budget_cpu, budget_mem_mb, max_sessions, max_concurrent_builds)
             VALUES ($1, 'h', 'linux', 'x64', 1, 1, 1, 1, 1, 1, 1)`,
            [id],
          );
        const value = await withTransaction(pool, async (tx) => {
          await insert(tx, 'm-commit');
          return 42;
        });
        expect(value).toBe(42);

        const boom = new Error('boom');
        await expect(
          withTransaction(pool, async (tx) => {
            await insert(tx, 'm-rollback');
            throw boom;
          }),
        ).rejects.toBe(boom);

        const { rows } = await pool.query<{ id: string }>(
          "SELECT id FROM machine WHERE id IN ('m-commit', 'm-rollback')",
        );
        expect(rows).toEqual([{ id: 'm-commit' }]);
        // The client went back to the pool clean (no transaction left open).
        expect(pool.totalCount).toBeGreaterThan(0);
        expect(pool.idleCount).toBe(pool.totalCount);
      } finally {
        await pool.end();
      }
    });
  });
});
