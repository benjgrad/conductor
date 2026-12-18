import {
  API_PATHS,
  CleanupReportSchema,
  AGENT_RUNTIMES,
  AgentRuntimeDefaultSchema,
  AgentUsageSchema,
  DAEMON_FEATURE_CODEX,
  DAEMON_FEATURE_PERMISSION_MODE,
  type AgentRuntimeDefault,
  type AgentUsage,
  EnrollRequestSchema,
  MACHINE_CANNOT_TAKE_MAX,
  MACHINE_UPDATE_ALERTS_MAX,
  MachineAlertKindSchema,
  MachineUpdateAlertDtoSchema,
  UpdateMachineRequestSchema,
  type CleanupReport,
  type MachineCannotTake,
  type EnrollmentTokenCreated,
  type MachineAlertDto,
  type MachineCapabilityDto,
  type MachineDetail,
  type MachineRepoDto,
  type MachineRow,
  type MachineUpdateAlertDto,
  type OkResponse,
} from '@conductor/shared';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { rateLimitRouteConfig } from '../auth/throttle.js';
import type { Queryable } from '../contracts.js';
import { withTransaction } from '../db/index.js';
import type {
  MachineAlertRow,
  MachineCapabilityRow,
  MachineRepoRow,
  MachineRow as MachineDbRow,
  TicketRow,
} from '../db/types.js';
import { isOutdated } from '../distribution.js';
import { createEnrollmentToken, enrollMachine } from '../gateway/enroll.js';
import {
  cannotTake,
  EFFECTIVE_VERSION_SQL,
  loadExclusiveRules,
  machineFacts,
  requiredCaps,
} from '../gateway/routing.js';
import { SLOT_SESSION_SQL } from '../gateway/claim.js';
import { revokeMachine, type MachineSockets } from '../gateway/revoke.js';
import type { Db } from '../main.js';
import { parseBody, sendError } from './errors.js';

// M2-T17: the machines REST routes (10-contracts §Accounts and web auth; ADR-0013 §Enrollment,
// ADR-0017 §Daemon distribution). Every route but the enroll is the signed-in account's; another
// account's machine id is 404. Registered as a plugin so the enroll route's per-IP limit applies
// (`rateLimitRouteConfig`, after `registerRateLimit`).

export interface MachineRoutesOptions {
  db: Db;
  /** Closes a revoked machine's daemon sockets (the gateway). */
  sockets: MachineSockets;
  /** The origin the install command downloads from (no trailing slash). */
  installUrl: (req: FastifyRequest) => string;
  /** The daemon version this orchestrator serves; null = none built (`outdated` is false). */
  servedVersion: string | null;
}

type IdParams = { Params: { id: string } };

/** Statuses a revoke hands to a human (`revokeMachine`'s `live_session_ids`). */
const ENDED_STATUSES = ['done', 'failed', 'lost'];

/** base64url, so it needs no quoting in the shell command. */
const TOKEN_RE = /^[A-Za-z0-9_-]+$/;

const OK: OkResponse = { ok: true };

/** The line shown once on Add a machine; install.sh moves the token off argv (TD-117). */
export function installCommand(installUrl: string, token: string): string {
  if (!TOKEN_RE.test(token)) throw new Error('enrollment token is not base64url');
  return `curl -fsSL ${installUrl}${API_PATHS.installScript} | sh -s -- --token ${token}`;
}

/**
 * The same for Windows PowerShell (MW-T11). `irm | iex` takes no arguments, so the token goes in
 * the session's environment; install.ps1 removes it as soon as it reads it.
 */
export function installCommandWindows(installUrl: string, token: string): string {
  if (!TOKEN_RE.test(token)) throw new Error('enrollment token is not base64url');
  return `$env:CONDUCTOR_ENROLL_TOKEN='${token}'; irm ${installUrl}${API_PATHS.installScriptWindows} | iex`;
}

/**
 * The tokenless re-run of install.sh that upgrades a daemon in place, keeping its enrollment and
 * restarting an installed service. Daemons update themselves (ADR-0021), but one installed before
 * MR-T14 has a launcher that can't roll back, so it stages builds without switching to them: this
 * command is how such a machine gets the trial-v1 launcher. Remove in MR-T18a.
 */
export function upgradeCommand(installUrl: string): string {
  return `curl -fsSL ${installUrl}${API_PATHS.installScript} | sh`;
}

/** The same for Windows PowerShell (see `upgradeCommand`); remove in MR-T18a. */
export function upgradeCommandWindows(installUrl: string): string {
  return `irm ${installUrl}${API_PATHS.installScriptWindows} | iex`;
}

type MachineListRow = MachineDbRow & {
  running_sessions: number;
  repo_count: number;
  /** The open `update_failed` alerts' `detail`, newest first (ADR-0021 §3, M2-T18d). */
  update_alerts: unknown[];
};

const MACHINE_SELECT =
  'SELECT m.*, ' +
  '(SELECT count(*)::int FROM session s WHERE s.machine_id = m.id ' +
  `AND ${SLOT_SESSION_SQL}) AS running_sessions, ` +
  '(SELECT count(*)::int FROM machine_repo r WHERE r.machine_id = m.id) AS repo_count, ' +
  "(SELECT coalesce(json_agg(a.detail ORDER BY a.created_at DESC, a.id DESC), '[]'::json) " +
  'FROM (SELECT detail, created_at, id FROM machine_alert WHERE machine_id = m.id ' +
  "AND kind = 'update_failed' AND cleared_at IS NULL " +
  `ORDER BY created_at DESC, id DESC LIMIT ${MACHINE_UPDATE_ALERTS_MAX}) a) AS update_alerts ` +
  'FROM machine m WHERE m.account_id = $1';

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** The stored `update_failed` details as DTOs; a row that doesn't parse is left out. */
function updateAlerts(details: readonly unknown[] | null | undefined): MachineUpdateAlertDto[] {
  const out: MachineUpdateAlertDto[] = [];
  for (const d of details ?? []) {
    const r = MachineUpdateAlertDtoSchema.safeParse({
      ...(d as Record<string, unknown>),
      kind: 'update_failed',
    });
    if (r.success) out.push(r.data);
  }
  return out;
}

/** The stored `last_cleanup`, or null when absent or not a CleanupReport. */
function lastCleanup(v: unknown): CleanupReport | null {
  const r = CleanupReportSchema.safeParse(v);
  return r.success ? r.data : null;
}

/** ADR-0051: the stored default, `auto` when absent or unknown. */
function agentRuntimeDefault(v: string | undefined): AgentRuntimeDefault {
  const r = AgentRuntimeDefaultSchema.safeParse(v);
  return r.success ? r.data : 'auto';
}

/** ADR-0051: the stored `agent_usage` jsonb, null when absent or not a valid AgentUsage[]. */
function agentUsage(v: unknown): AgentUsage[] | null {
  if (v == null) return null;
  const r = z.array(AgentUsageSchema).max(AGENT_RUNTIMES.length).safeParse(v);
  return r.success ? r.data : null;
}

/**
 * `installUrl`: the origin the upgrade commands use; null (callers without a request, e.g. the MCP
 * tools) leaves them null.
 */
function toMachineRow(
  m: MachineListRow,
  servedVersion: string | null,
  installUrl: string | null,
): MachineRow {
  const outdated = isOutdated(m.daemon_version, servedVersion);
  // For machines whose launcher predates auto-update (see `upgradeCommand`); remove in MR-T18a.
  const upgradable = outdated && m.revoked_at === null && installUrl !== null;
  return {
    id: m.id,
    hostname: m.hostname,
    status: m.status,
    tags: m.tags,
    last_heartbeat_at: iso(m.last_heartbeat_at),
    max_sessions: m.max_sessions,
    running_sessions: m.running_sessions,
    cpu_free: m.cpu_free,
    mem_free_mb: m.mem_free_mb,
    name: m.name ?? m.hostname,
    daemon_version: m.daemon_version,
    claude_version: m.claude_code_version,
    // Computed at read time, never stored (DECISIONS_LOG 2026-10-27).
    outdated,
    repo_count: m.repo_count,
    revoked_at: iso(m.revoked_at),
    repo_allow: m.repo_allow,
    repo_exclusive: m.repo_exclusive,
    upgrade_command: upgradable ? upgradeCommand(installUrl) : null,
    upgrade_command_windows: upgradable ? upgradeCommandWindows(installUrl) : null,
    update_alerts: updateAlerts(m.update_alerts),
    git_identity_missing: m.git_identity_missing,
    // 07 §Worktree cleanup: only from a daemon that reports `heartbeat.disk`.
    disk_free_mb: m.disk_total_mb == null ? null : m.disk_free_mb,
    disk_total_mb: m.disk_total_mb ?? null,
    disk_low: m.disk_low ?? null,
    last_cleanup: lastCleanup(m.last_cleanup),
    // ADR-0039.
    skip_permissions_default: m.skip_permissions_default ?? false,
    skip_permissions_supported: m.features.includes(DAEMON_FEATURE_PERMISSION_MODE),
    // ADR-0051.
    agent_runtime_default: agentRuntimeDefault(m.agent_runtime_default),
    agent_runtimes: m.features.includes(DAEMON_FEATURE_CODEX) ? ['claude', 'codex'] : ['claude'],
    agent_usage: agentUsage(m.agent_usage),
    // ADR-0050: only while the limit window hasn't reset yet.
    usage_limited_until: usageLimitedUntil(m.usage_limited_until),
  };
}

/** ADR-0050: `MachineRow.usage_limited_until`: the stored time while it is still ahead. */
export function usageLimitedUntil(
  at: Date | null | undefined,
  now: Date = new Date(),
): string | null {
  return at != null && at.getTime() > now.getTime() ? at.toISOString() : null;
}

export async function listMachineRows(
  db: Queryable,
  accountId: string,
  servedVersion: string | null,
  installUrl: string | null = null,
): Promise<MachineRow[]> {
  const res = await db.query<MachineListRow>(`${MACHINE_SELECT} ORDER BY m.created_at, m.id`, [
    accountId,
  ]);
  return res.rows.map((m) => toMachineRow(m, servedVersion, installUrl));
}

async function loadMachine(
  db: Queryable,
  accountId: string,
  id: string,
): Promise<MachineListRow | null> {
  const res = await db.query<MachineListRow>(`${MACHINE_SELECT} AND m.id = $2`, [accountId, id]);
  return res.rows[0] ?? null;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function toCapabilityDto(c: MachineCapabilityRow): MachineCapabilityDto {
  const detail = c.detail as Record<string, unknown>;
  return {
    name: c.name,
    version: c.version,
    authed: c.kind === 'cli' && typeof detail.authed === 'boolean' ? detail.authed : null,
    repo: c.kind === 'skill' || c.kind === 'agent' ? str(detail.repo) : null,
  };
}

function toAlertDto(a: MachineAlertRow): MachineAlertDto {
  const detail = a.detail as Record<string, unknown>;
  // The query takes only the session-level kinds; `update_failed` is MachineRow.update_alerts.
  const kind = MachineAlertKindSchema.parse(a.kind);
  const files = Array.isArray(detail.files)
    ? detail.files.filter((f): f is string => typeof f === 'string')
    : [];
  return {
    id: a.id,
    kind,
    repo: str(detail.repo),
    session_id: a.session_id,
    files,
    created_at: a.created_at.toISOString(),
  };
}

/** Ready tickets scanned for `cannot_take`, in queue order (06 §Queue order; lowest P first). */
const CANNOT_TAKE_SCAN = 500;

/**
 * M2-T16a: the account's queued tickets this machine can't take (the claim's rules, 10-contracts
 * "Matching"), at most MACHINE_CANNOT_TAKE_MAX.
 * TD: only the first CANNOT_TAKE_SCAN ready tickets are checked.
 */
async function loadCannotTake(
  db: Queryable,
  m: MachineListRow,
  repos: readonly MachineRepoRow[],
  caps: readonly MachineCapabilityRow[],
): Promise<MachineCannotTake[]> {
  const facts = machineFacts(
    m.id,
    repos.flatMap((r) => (r.remote === null ? [] : [r.remote])),
    caps.map((c) => c.key),
    m.repo_allow,
  );
  const exclusive = await loadExclusiveRules(db, m.account_id);
  const tickets = await db.query<{
    id: string;
    title: string;
    repo: string;
    kind: TicketRow['kind'];
    workflow_id: string;
    v: number | null;
  }>(
    `SELECT t.id, t.title, t.repo, t.kind, t.workflow_id, ${EFFECTIVE_VERSION_SQL} AS v
       FROM ticket t WHERE t.account_id = $1 AND t.status = 'ready'
      ORDER BY t.queue_position ASC NULLS LAST, t.priority ASC, t.created_at, t.id
      LIMIT ${CANNOT_TAKE_SCAN}`,
    [m.account_id],
  );
  const out: MachineCannotTake[] = [];
  for (const t of tickets.rows) {
    if (t.v === null) continue;
    const reqs = await requiredCaps
      .get(db, m.account_id, t.workflow_id, t.v, t.kind)
      .catch(() => null);
    if (reqs === null) continue;
    const why = cannotTake(facts, t.repo, reqs, exclusive);
    if (why === null) continue;
    out.push({ ticket_id: t.id, title: t.title, ...why });
    if (out.length === MACHINE_CANNOT_TAKE_MAX) break;
  }
  return out;
}

async function loadMachineDetail(
  db: Queryable,
  m: MachineListRow,
  servedVersion: string | null,
  installUrl: string,
): Promise<MachineDetail> {
  const repos = await db.query<MachineRepoRow>(
    'SELECT * FROM machine_repo WHERE machine_id = $1 ORDER BY path',
    [m.id],
  );
  const caps = await db.query<MachineCapabilityRow>(
    'SELECT * FROM machine_capability WHERE machine_id = $1 ORDER BY kind, name, key',
    [m.id],
  );
  const alerts = await db.query<MachineAlertRow>(
    "SELECT * FROM machine_alert WHERE machine_id = $1 AND kind = 'git_tamper' " +
      'AND cleared_at IS NULL ORDER BY created_at, id',
    [m.id],
  );
  const live = await db.query<{ session_id: string; ticket_id: string; title: string }>(
    'SELECT s.id AS session_id, s.ticket_id, t.title FROM session s ' +
      'JOIN ticket t ON t.id = s.ticket_id ' +
      'WHERE s.machine_id = $1 AND NOT (s.status = ANY($2::session_status[])) ' +
      'ORDER BY s.created_at, s.id',
    [m.id, ENDED_STATUSES],
  );
  const capabilities: MachineDetail['capabilities'] = {
    cli: [],
    mcp: [],
    skill: [],
    agent: [],
    claude: [],
    codex: [],
  };
  for (const c of caps.rows) capabilities[c.kind].push(toCapabilityDto(c));
  return {
    ...toMachineRow(m, servedVersion, installUrl),
    os: m.os,
    arch: m.arch,
    repos: repos.rows.map((r): MachineRepoDto => ({
      remote: r.remote,
      path: r.path,
      mode: r.mode,
      default_branch: r.default_branch,
    })),
    capabilities,
    alerts: alerts.rows.map(toAlertDto),
    live_sessions: live.rows,
    cannot_take: await loadCannotTake(db, m, repos.rows, caps.rows),
  };
}

/**
 * PATCH /api/machines/:id and MCP `set_machine_repo_rules`: rename, repo rules (ADR-0013
 * amendment 2026-10-30) and the skip-permissions default. The account's machines are locked for
 * the exclusive-conflict check, so two updates can't both claim the same pattern.
 * TD-199: only identical exclusive patterns conflict; overlapping ones (`org/*` and `org/app` on
 * two machines) are accepted and leave those tickets to nobody.
 */
export async function updateMachine(
  db: Db,
  accountId: string,
  id: string,
  body: z.output<typeof UpdateMachineRequestSchema>,
): Promise<{ updated: boolean } | { conflict: string }> {
  return withTransaction(db, async (tx) => {
    const others = await tx.query<{ id: string; name: string; repo_exclusive: string[] }>(
      `SELECT id, COALESCE(name, hostname) AS name, repo_exclusive FROM machine
        WHERE account_id = $1 AND revoked_at IS NULL ORDER BY id FOR UPDATE`,
      [accountId],
    );
    if (body.repo_exclusive !== undefined) {
      for (const o of others.rows) {
        if (o.id === id) continue;
        const theirs = new Set(o.repo_exclusive.map((p) => p.toLowerCase()));
        const clash = body.repo_exclusive.find((p) => theirs.has(p.toLowerCase()));
        if (clash !== undefined) return { conflict: `${clash} is already exclusive to ${o.name}` };
      }
    }
    const res = await tx.query(
      `UPDATE machine SET name = CASE WHEN $3 THEN $4 ELSE name END,
              repo_allow = CASE WHEN $5 THEN $6::text[] ELSE repo_allow END,
              repo_exclusive = CASE WHEN $7 THEN $8::text[] ELSE repo_exclusive END,
              skip_permissions_default = COALESCE($9::boolean, skip_permissions_default),
              agent_runtime_default = COALESCE($10::text, agent_runtime_default),
              updated_at = now()
        WHERE id = $1 AND account_id = $2`,
      [
        id,
        accountId,
        body.name !== undefined,
        body.name ?? null,
        body.repo_allow !== undefined,
        body.repo_allow ?? null,
        body.repo_exclusive !== undefined,
        body.repo_exclusive ?? [],
        body.skip_permissions_default ?? null,
        body.agent_runtime_default ?? null,
      ],
    );
    return { updated: res.rowCount !== 0 };
  });
}

export const registerMachineRoutes: FastifyPluginAsync<MachineRoutesOptions> = (app, opts) => {
  const { db, sockets, installUrl, servedVersion } = opts;
  const notFound = (id: string) => `machine ${id} not found`;

  // Public: the token authenticates (the auth hook and the security guard let it through).
  app.post(
    API_PATHS.machinesEnroll,
    { config: rateLimitRouteConfig('enroll') },
    async (req, reply) => {
      const body = parseBody(EnrollRequestSchema, req.body, reply);
      if (!body) return reply;
      const enrolled = await enrollMachine(db, body);
      if (enrolled === null) {
        return sendError(
          reply,
          401,
          'unauthorized',
          'enrollment token is unknown, used or expired',
        );
      }
      return reply.code(201).send(enrolled);
    },
  );

  app.post(API_PATHS.machineEnrollmentTokens, async (req, reply) => {
    const issued = await createEnrollmentToken(db, req.auth!.scope);
    const out: EnrollmentTokenCreated = {
      token: issued.token,
      command: installCommand(installUrl(req), issued.token),
      command_windows: installCommandWindows(installUrl(req), issued.token),
      expires_at: issued.expires_at.toISOString(),
    };
    return reply.code(201).send(out);
  });

  app.get(API_PATHS.machines, (req) =>
    listMachineRows(db, req.auth!.scope.account_id, servedVersion, installUrl(req)),
  );

  app.get<IdParams>(API_PATHS.machine(':id'), async (req, reply) => {
    const m = await loadMachine(db, req.auth!.scope.account_id, req.params.id);
    if (!m) return sendError(reply, 404, 'not_found', notFound(req.params.id));
    return loadMachineDetail(db, m, servedVersion, installUrl(req));
  });

  // Rename, repo rules and the skip-permissions default (`updateMachine`; ADR-0039: any member of
  // the account, no role check yet).
  // TD: no routing fan-out on a rule change (see MachineCardFields): Queued cards show the new
  // routing on their next card event or board load.
  app.patch<IdParams>(API_PATHS.machine(':id'), async (req, reply) => {
    const body = parseBody(UpdateMachineRequestSchema, req.body, reply);
    if (!body) return reply;
    const accountId = req.auth!.scope.account_id;
    const id = req.params.id;
    const outcome = await updateMachine(db, accountId, id, body);
    if ('conflict' in outcome) return sendError(reply, 409, 'conflict', outcome.conflict);
    const m = outcome.updated ? await loadMachine(db, accountId, id) : null;
    if (!m) return sendError(reply, 404, 'not_found', notFound(id));
    return toMachineRow(m, servedVersion, installUrl(req));
  });

  app.post<IdParams>(API_PATHS.machineRevoke(':id'), async (req, reply) => {
    const res = await revokeMachine({ db, sockets }, req.auth!.scope, req.params.id);
    if (!res) return sendError(reply, 404, 'not_found', notFound(req.params.id));
    // M2-T20 hands live_session_ids to a human (machine.lost {reason: 'revoked'}).
    return OK;
  });

  return Promise.resolve();
};
