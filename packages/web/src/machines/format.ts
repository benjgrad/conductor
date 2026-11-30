import {
  cliVersionAtLeast,
  GH_MIN_VERSION,
  type BoardCardRouting,
  type CleanupReport,
  type MachineCannotTake,
  type MachineDetail,
} from '@conductor/shared';

// M2-T11: text for the Machines page and the board's routing / alert badges.

/**
 * The add-a-machine guide (UX-8): a page of the web app itself (help/HelpPage.tsx), which works
 * signed out and makes no API calls. docs/setup/add-a-machine.md is a copy for the repo.
 */
export const SETUP_GUIDE_URL = '/help/add-a-machine';

/**
 * Whether the installer's `--service` (start the daemon at login) works yet. The daemon's
 * `service install` arrives with M2-T18; until then the setup guide says it's coming.
 */
// TD-189: flip when M2-T18 ships `conductor-daemon service install`.
export const SERVICE_INSTALL_AVAILABLE = false;

/**
 * The machine's `gh` version when it is below GH_MIN_VERSION (open_pr can't use it), else null.
 * An unknown version (null) is not flagged: the probe may simply have failed.
 */
export function ghTooOld(capabilities: MachineDetail['capabilities']): string | null {
  const gh = capabilities.cli.find((c) => c.name === 'gh');
  if (!gh || gh.version === null) return null;
  return cliVersionAtLeast(gh.version, GH_MIN_VERSION) ? null : gh.version;
}

export function ghTooOldText(version: string): string {
  return `gh ${version} is too old for pull requests (needs ≥ ${GH_MIN_VERSION})`;
}

/** WF-T02: the daemon has no git identity, so agent commits are authored conductor@localhost. */
export const GIT_IDENTITY_MISSING_TEXT =
  'No git identity: agent commits are authored conductor <conductor@localhost>. Set ' +
  'git config --global user.name and user.email (or CONDUCTOR_GIT_NAME/CONDUCTOR_GIT_EMAIL) ' +
  'for the user the daemon runs as, then restart the daemon.';

/** UXR-48: one thing wrong with a machine; the table shows a count, the drawer the text. */
export interface MachineProblem {
  key: 'gh-too-old' | 'git-identity' | 'disk-low';
  /** A few words (the chip's tooltip). */
  summary: string;
  /** The full text, with the fix. */
  text: string;
}

/**
 * The machine's problems, in a fixed order. gh's version is only in the detail, so without one a
 * row can only show the git identity problem.
 */
/** `412 GB` / `840 MB`. */
function mbText(mb: number): string {
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${mb} MB`;
}

/**
 * 07 §Worktree cleanup: the daemon reports free disk below its `cleanup.disk_low_percent`; what
 * its last cleanup pass did, and what the owner can do.
 */
export function diskLowText(m: {
  disk_free_mb?: number | null | undefined;
  disk_total_mb?: number | null | undefined;
  last_cleanup?: CleanupReport | null | undefined;
}): string {
  const free =
    m.disk_free_mb != null && m.disk_total_mb != null && m.disk_total_mb > 0
      ? `Low disk: ${mbText(m.disk_free_mb)} free of ${mbText(m.disk_total_mb)}.`
      : 'Low disk.';
  const c = m.last_cleanup;
  const pass = c
    ? ` The last cleanup (${c.at.slice(0, 16).replace('T', ' ')} UTC) removed ${c.removed} ` +
      `worktree${c.removed === 1 ? '' : 's'} and freed ${mbText(c.freed_mb)}; ${c.kept} kept ` +
      '(the daemon log says why).'
    : '';
  return (
    `${free}${pass} Free space on the machine, or lower cleanup.worktree_retention_days in ` +
    '~/.conductor/config.json.'
  );
}

export function machineProblems(
  m: {
    git_identity_missing?: boolean | null | undefined;
    disk_low?: boolean | null | undefined;
    disk_free_mb?: number | null | undefined;
    disk_total_mb?: number | null | undefined;
    last_cleanup?: CleanupReport | null | undefined;
  },
  detail?: Pick<MachineDetail, 'capabilities'>,
): MachineProblem[] {
  const problems: MachineProblem[] = [];
  const oldGh = detail ? ghTooOld(detail.capabilities) : null;
  if (oldGh !== null) {
    problems.push({ key: 'gh-too-old', summary: 'gh too old', text: ghTooOldText(oldGh) });
  }
  if (m.git_identity_missing === true) {
    problems.push({
      key: 'git-identity',
      summary: 'No git identity',
      text: GIT_IDENTITY_MISSING_TEXT,
    });
  }
  if (m.disk_low === true) {
    problems.push({ key: 'disk-low', summary: 'Low disk', text: diskLowText(m) });
  }
  return problems;
}

export function problemsLabel(n: number): string {
  return n === 1 ? '1 problem' : `${n} problems`;
}

/**
 * The install command with `--service` (start the daemon at login), or null when `command` isn't
 * one of the two shapes we know; the page then hides the variant rather than guess. 10-contracts
 * says the web appends ` --service`, which is right for `… | sh -s -- --token <t>`. A command that
 * pipes into a bare `sh` (the token in CONDUCTOR_ENROLL_TOKEN, T17's fix) needs `-s --` first, or
 * `sh` would take `--service` as its own option.
 */
export function serviceCommand(command: string): string | null {
  const trimmed = command.trimEnd();
  if (/(^|[\s|])sh -s -- /.test(trimmed)) return `${trimmed} --service`;
  if (/(^|[\s|])sh$/.test(trimmed)) return `${trimmed} -s -- --service`;
  return null;
}

/** `mm:ss` for a countdown; never negative. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** `github.com/org/app` → `org/app`; other hosts keep the host. */
export function shortRepo(remote: string): string {
  return remote.replace(/^github\.com\//i, '');
}

/** A capability key (10-contracts key table) as a person reads it: `cli:az:authed` → `az (signed in)`. */
export function formatRequirement(key: string): string {
  if (key === 'claude') return 'claude';
  const [kind, ...rest] = key.split(':');
  const name = rest.join(':');
  switch (kind) {
    case 'cli':
      return name.endsWith(':authed') ? `${name.slice(0, -':authed'.length)} (signed in)` : name;
    case 'mcp':
      return `${name} MCP server`;
    case 'skill':
    case 'agent': {
      const at = name.indexOf('@');
      return `${kind} ${at === -1 ? name : name.slice(0, at)}`;
    }
    default:
      return key;
  }
}

/** What a Queued card is waiting for (ADR-0013 §Routing): the repo first, then capabilities. */
export function routingNeeds(routing: BoardCardRouting): string[] {
  return [
    ...(routing.missing_repo ? [shortRepo(routing.missing_repo)] : []),
    ...routing.missing_capabilities.map(formatRequirement),
  ];
}

/** `only A takes this repo`, `only A and B take this repo`, `only A, B and C take this repo`. */
function onlyTakes(names: readonly string[]): string {
  if (names.length <= 1) return `only ${names[0] ?? ''} takes this repo`;
  return `only ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} take this repo`;
}

/**
 * The repo-rule part of a Queued card's routing (ADR-0013 amendment 2026-10-30), or null: the
 * machines that alone take the repo (none online), else that the online machines' own repo rules
 * leave it out.
 */
export function routingRule(routing: BoardCardRouting): string | null {
  if (routing.exclusive_to && routing.exclusive_to.length > 0) {
    return onlyTakes(routing.exclusive_to);
  }
  return routing.excluded_by_rule ? "left out by the machines' repo rules" : null;
}

/** `a`, `a and b`, `a, b and c`. */
function andList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * UXR-34: why no machine can take a Queued card, as one sentence without its full stop: the repo
 * rule first, then what is missing ("needs acme/shop and az (signed in)"). '' when the routing
 * names nothing (no online machine at all).
 */
export function routingSentence(routing: BoardCardRouting): string {
  const needs = routingNeeds(routing);
  const rule = routingRule(routing);
  return [
    ...(rule !== null ? [rule] : []),
    ...(needs.length > 0 ? [`needs ${andList(needs)}`] : []),
  ].join('; ');
}

/** Why one machine can't take a queued ticket: its repo rules first, then what it lacks. */
export function cannotTakeReasons(t: MachineCannotTake): string[] {
  const needs = routingNeeds(t);
  return [
    ...(t.exclusive_to && t.exclusive_to.length > 0 ? [onlyTakes(t.exclusive_to)] : []),
    ...(t.excluded_by_rule ? ["not in this machine's repo rules"] : []),
    ...(needs.length > 0 ? [`needs ${needs.join(', ')}`] : []),
  ];
}
