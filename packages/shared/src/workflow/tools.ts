// Workflow `tools` names → ADR-0005 ToolPolicy fragments (09 §Controls, 10-contracts §Tools).
// The engine passes a state's raw `tools` list in start_session; the daemon (T05) resolves it
// with `resolveToolPolicy` and hands the result to the driver as `DriverStartOptions.tools`.
// The validator (T03) rejects names not in TOOL_ALIAS_NAMES.
//
// Rules from ADR-0005, amended by ADR-0006: `builtin` limits the visible tools; `allow` rules are
// pre-approved on top of the user's own Claude Code settings (their mode decides the rest);
// `deny` holds in every mode. File-writing tools are always path-scoped (`Edit(./**)`, `Write(./**)`): a bare `Edit` escapes
// the worktree. Bash entries are prefix rules. `git push` is always denied for agents (command /
// connector states push). The conductor MCP outcome tools are added by the driver, not here.

/** Same shape as the daemon's `ToolPolicy` (daemon/src/claude/driver.ts). */
export interface ToolPolicyFragment {
  /** `--tools`: visible built-ins. */
  builtin: readonly string[];
  /** `--allowedTools` rules. */
  allow: readonly string[];
  /** `--disallowedTools` rules. */
  deny: readonly string[];
}

/** Every agent gets read-only access to its worktree, and never `git push`. */
export const BASE_TOOL_POLICY: ToolPolicyFragment = {
  builtin: ['Read', 'Glob', 'Grep'],
  allow: ['Read(./**)', 'Glob(./**)', 'Grep(./**)'],
  deny: ['Bash(git push:*)'],
};

// Inspection commands are exact matches: diff/log/show accept `--output=<file>`, so an open
// `git diff:*` prefix would be an arbitrary file write. Global options (`git -c`, `--exec-path`)
// can't match any rule because every rule starts with `git <subcommand>`.
const GIT_EXACT = [
  'status',
  'status --short',
  'diff',
  'diff --cached',
  'diff --stat',
  'log --oneline -n 20',
  'rev-parse HEAD',
  'branch --show-current',
];
// `commit` is a prefix rule on purpose: agents write `git commit -q -m …`, `-am`, `-F -`, etc.,
// and a `commit -m:*` prefix denied all of those (found driving a real session). commit has no
// file-writing flag like diff's --output, and hooks live in the shared .git the agent can't edit.
// TD-082: it does match `commit -F <any file>`; narrow it now that auto mode judges the rest.
const GIT_PREFIX = ['add', 'commit', 'restore'];

/**
 * ADR-0009: the git inspection commands a requirements reviewer may run, all exact (TD-082
 * caution: diff/log/show accept `--output=<file>`, so no prefix rules). Enough to see the
 * uncommitted work and the last commits; the review prompt lists them (engine/review.ts).
 * TD-091: no exact rule diffs against the branch base (its sha isn't recorded).
 */
export const REVIEW_GIT_COMMANDS: readonly string[] = [
  'git status',
  'git status --short',
  'git diff',
  'git diff --cached',
  'git diff --stat',
  'git diff HEAD~1',
  'git diff --stat HEAD~1',
  'git log --oneline -n 20',
  'git log --stat -n 10',
  'git log -p -n 5',
  'git show',
  'git show --stat',
  'git rev-parse HEAD',
  'git branch --show-current',
];

/**
 * ADR-0020 §2: fixed diff commands against `qa-base`, the ref the daemon creates at the merge base
 * in a QA checkout (exact, for the same `--output` reason as above).
 */
export const QA_GIT_COMMANDS: readonly string[] = [
  'git diff --stat qa-base...HEAD',
  'git diff qa-base...HEAD',
  'git log --oneline qa-base..HEAD',
];

/**
 * ADR-0043: the read-only `gh` commands a triage session may run, as prefixes (it needs a run or
 * PR number). None of them has a flag that writes a file or changes GitHub: `pr view` / `pr checks`
 * / `pr diff` read a PR, `run list` / `run view` (with `--log` / `--log-failed`) read CI. No
 * `gh api`, which can POST.
 */
export const TRIAGE_GH_PREFIXES: readonly string[] = [
  'gh pr view',
  'gh pr checks',
  'gh pr diff',
  'gh run list',
  'gh run view',
];

/** ADR-0020 §2: the test runners a QA session may run (prefixes, then exact commands). */
const QA_TEST_PREFIXES = ['pnpm test', 'pnpm vitest', 'pnpm exec vitest', 'npm test', 'npm run'];
const QA_TEST_EXACT = ['pnpm typecheck', 'pnpm lint'];

/**
 * ADR-0035: the built-ins that go with Bash's `run_in_background`, so an agent can start a long
 * command, stay free to answer messages, and stop the job again. Claude Code 2.1.318 has only
 * `TaskStop` (a job's output is a file the agent reads with Read, which the CLI allows); the older
 * names `BashOutput` / `KillShell` are listed for older CLIs. The CLI ignores names it doesn't have.
 */
export const BACKGROUND_TOOLS: readonly string[] = ['TaskStop', 'BashOutput', 'KillShell'];

/**
 * R7 (`bash_readonly`): the read-only inspection commands, as prefix rules (`Bash(<c>:*)`), so the
 * planner can run `git log -- <path>`, `git show <sha>`, `rg <pattern>`, `gh run view <id>`.
 */
export const READONLY_SHELL_PREFIXES: readonly string[] = [
  'git log',
  'git show',
  'git diff',
  'git grep',
  'git blame',
  'git ls-files',
  'gh pr view',
  'gh pr checks',
  'gh run view',
  'gh run list',
  'rg',
  'ls',
  'cat',
];

/** R7: exact read-only commands (`Bash(<c>)`). */
export const READONLY_SHELL_EXACT: readonly string[] = ['git status', 'git branch --show-current'];

/**
 * R7: flags of the prefix commands above that write a file or run a program: `--output=<file>`
 * (TD-082), `git grep -O<pager>`, `rg --pre <cmd>`, and `gh --web` (opens a browser). The
 * `:*` prefix forms match the flag as the first argument followed by a space; the mid-command `*` forms rely on Claude Code's wildcard
 * support, and a CLI that treats `*` literally simply never matches them (harmless). TD-221.
 */
export const READONLY_SHELL_DENY: readonly string[] = [
  'Bash(git log --output:*)',
  'Bash(git show --output:*)',
  'Bash(git diff --output:*)',
  'Bash(git grep -O:*)',
  'Bash(git grep --open-files-in-pager:*)',
  'Bash(rg --pre:*)',
  // Glued values (`--output=/tmp/x`, `-Osh`, `--pre=sh`) and later positions need `*` globs.
  'Bash(git * --output*)',
  'Bash(git grep -O*)',
  'Bash(git grep * -O*)',
  'Bash(git grep * --open-files-in-pager*)',
  'Bash(rg --pre*)',
  'Bash(rg * --pre*)',
  'Bash(gh * --web*)',
];

export const TOOL_ALIASES = {
  /** Read only (the base policy). */
  read: { builtin: [], allow: [], deny: [] },
  /** Edit/write files inside the worktree. */
  edit: {
    builtin: ['Edit', 'Write'],
    allow: ['Edit(./**)', 'Write(./**)'],
    deny: [],
  },
  /**
   * Shell for building and testing the repo's own scripts, with npm or pnpm (M2-T30). No
   * interpreters or general runners (node/npx/`pnpm exec`/`pnpm dlx`/cat): `pnpm exec` is allowed
   * only for vitest, prettier, eslint and `tsc -b`, and the installs are exact (`pnpm install` /
   * `pnpm i`, each also with `--frozen-lockfile`; no `pnpm add`). M2-T30b: the script shorthands
   * agents actually type (`pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm format`, exact, as in
   * ADR-0020's `qa` alias) and `pnpm vitest:*`; without them every gate run was silently denied
   * under `--permission-prompts none`. TD-019: `npm run`/`pnpm run`/the installs still execute
   * repo-defined code the agent can edit (scripts, lifecycle hooks, tool config files), and
   * `chmod +x:*` is a prefix rule that can make any file executable, in or outside the worktree
   * (TD-175), so this is not a security boundary; that needs the sandbox (U-004).
   */
  bash: {
    builtin: ['Bash', ...BACKGROUND_TOOLS],
    allow: [
      ...BACKGROUND_TOOLS,
      'Bash(npm run:*)',
      'Bash(npm test:*)',
      'Bash(npm install)',
      'Bash(npm ci)',
      'Bash(pnpm run:*)',
      'Bash(pnpm test:*)',
      'Bash(pnpm install)',
      'Bash(pnpm i)',
      'Bash(pnpm install --frozen-lockfile)',
      'Bash(pnpm i --frozen-lockfile)',
      'Bash(pnpm typecheck)',
      'Bash(pnpm lint)',
      'Bash(pnpm build)',
      'Bash(pnpm format)',
      'Bash(pnpm vitest:*)',
      'Bash(pnpm exec vitest:*)',
      'Bash(pnpm exec prettier:*)',
      'Bash(pnpm exec eslint:*)',
      'Bash(pnpm exec tsc -b)',
      // TD-175: a prefix rule, so it also matches `-R`, absolute paths and `--reference=`.
      'Bash(chmod +x:*)',
    ],
    deny: [],
  },
  /** Local git: inspect, stage, commit. Never push. */
  git: {
    builtin: ['Bash', ...BACKGROUND_TOOLS],
    allow: [
      ...BACKGROUND_TOOLS,
      ...GIT_EXACT.map((c) => `Bash(git ${c})`),
      ...GIT_PREFIX.map((c) => `Bash(git ${c}:*)`),
    ],
    deny: [],
  },
  /**
   * The requirements reviewer (ADR-0009): the read base plus exact git inspection commands. No
   * edit tools, no staging or committing. The engine gives a reviewer only this alias.
   */
  review: {
    builtin: ['Bash', ...BACKGROUND_TOOLS],
    allow: [...BACKGROUND_TOOLS, ...REVIEW_GIT_COMMANDS.map((c) => `Bash(${c})`)],
    deny: [],
  },
  /**
   * A `role: 'qa'` state (ADR-0020 §2), run in forced dontAsk: the read base, the reviewer's git
   * commands plus the `qa-base` diffs, and test runners. No tool can change the PR (U-085): no
   * Edit/Write, no staging or committing, no gh. The test runners execute repository code, so
   * this is not a security boundary (TD-019, U-004).
   */
  qa: {
    builtin: ['Bash', ...BACKGROUND_TOOLS],
    allow: [
      ...BACKGROUND_TOOLS,
      ...[...REVIEW_GIT_COMMANDS, ...QA_GIT_COMMANDS].map((c) => `Bash(${c})`),
      ...QA_TEST_PREFIXES.map((c) => `Bash(${c}:*)`),
      ...QA_TEST_EXACT.map((c) => `Bash(${c})`),
    ],
    deny: ['Edit', 'Write', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(gh:*)'],
  },
  /**
   * A `role: 'triage'` state (ADR-0043), run in forced dontAsk: the read base, the reviewer's exact
   * git commands and the read-only `gh` prefixes (CI logs, PR checks). Nothing can change the
   * branch or GitHub: no Edit/Write, no staging or committing, no `gh` writes, no `gh api`.
   */
  triage: {
    builtin: ['Bash', ...BACKGROUND_TOOLS],
    allow: [
      ...BACKGROUND_TOOLS,
      ...REVIEW_GIT_COMMANDS.map((c) => `Bash(${c})`),
      ...TRIAGE_GH_PREFIXES.map((c) => `Bash(${c}:*)`),
    ],
    deny: [
      'Edit',
      'Write',
      'Bash(git add:*)',
      'Bash(git commit:*)',
      'Bash(git reset:*)',
      'Bash(git checkout:*)',
      'Bash(git stash:*)',
      'Bash(gh api:*)',
      'Bash(gh pr create:*)',
      'Bash(gh pr merge:*)',
      'Bash(gh pr close:*)',
      'Bash(gh pr edit:*)',
      'Bash(gh pr comment:*)',
      'Bash(gh pr review:*)',
      'Bash(gh run rerun:*)',
      'Bash(gh run cancel:*)',
      'Bash(gh workflow:*)',
    ],
  },
  /**
   * R7: a read-only shell for inspecting history and CI (git log/show/diff/grep/blame/ls-files,
   * gh pr view/checks, gh run view/list, rg, ls, cat). With no write alias beside it
   * (`forcesDontAsk`) the daemon runs the session in dontAsk: anything else is denied, never
   * prompted. TD-221: prefix rules, so it relies on READONLY_SHELL_DENY; not a sandbox (U-004).
   */
  bash_readonly: {
    builtin: ['Bash', ...BACKGROUND_TOOLS],
    allow: [
      ...BACKGROUND_TOOLS,
      ...READONLY_SHELL_EXACT.map((c) => `Bash(${c})`),
      ...READONLY_SHELL_PREFIXES.map((c) => `Bash(${c}:*)`),
    ],
    deny: [...READONLY_SHELL_DENY],
  },
  /**
   * The PR skill (pr_flow `open_pr`, M3). `gh pr create` can push the branch, so agents only get
   * the Skill tool and `gh pr view`; pushing and creating the PR belong to a trusted command or
   * connector state (TD-020).
   */
  pr_skill: {
    builtin: ['Skill', 'Bash', ...BACKGROUND_TOOLS],
    allow: ['Skill', ...BACKGROUND_TOOLS, 'Bash(gh pr view:*)'],
    deny: ['Bash(gh pr create:*)'],
  },
  /**
   * ADR-0038: the `publish_page` MCP tool (one self-contained HTML page hosted by conductor at
   * `/p/:id`). No built-ins: the driver lists and pre-approves `mcp__conductor__publish_page`
   * itself when a state has this alias (and the machine's daemon advertises DAEMON_FEATURE_PAGES).
   */
  pages: { builtin: [], allow: [], deny: [] },
  /**
   * ADR-0047: the `save_memory` MCP tool (a user-level memory, stored by conductor for the
   * ticket's account and put in the prompt of that account's later agents, on any ticket and
   * machine). No built-ins and no file access: the driver lists and pre-approves
   * `mcp__conductor__save_memory` itself when a state has this alias (and the machine's daemon
   * advertises DAEMON_FEATURE_MEMORY). Not a write alias: it changes nothing on the machine.
   */
  memory: { builtin: [], allow: [], deny: [] },
} as const satisfies Record<string, ToolPolicyFragment>;

export type ToolAlias = keyof typeof TOOL_ALIASES;
export const TOOL_ALIAS_NAMES = Object.keys(TOOL_ALIASES) as ToolAlias[];

/** Tool aliases the validator accepts in a definition (rule 14, "not available yet" otherwise). */
export const AVAILABLE_TOOL_ALIASES: readonly ToolAlias[] = TOOL_ALIAS_NAMES;

export function isToolAlias(name: string): name is ToolAlias {
  return Object.prototype.hasOwnProperty.call(TOOL_ALIASES, name);
}

export class UnknownToolAliasError extends Error {
  constructor(readonly names: string[]) {
    super(`unknown workflow tool name(s): ${names.join(', ')}`);
    this.name = 'UnknownToolAliasError';
  }
}

/**
 * The base policy merged with each alias's fragment, de-duplicated, in a stable order. Deny
 * wins: an `allow` rule that also appears in `deny` is dropped. Throws UnknownToolAliasError.
 */
export function resolveToolPolicy(tools: readonly string[]): {
  builtin: string[];
  allow: string[];
  deny: string[];
} {
  const unknown = tools.filter((t) => !isToolAlias(t));
  if (unknown.length > 0) throw new UnknownToolAliasError(unknown);
  const frags = [BASE_TOOL_POLICY, ...tools.map((t) => TOOL_ALIASES[t as ToolAlias])];
  const uniq = (xs: readonly string[]) => [...new Set(xs)];
  const deny = uniq(frags.flatMap((f) => f.deny));
  return {
    builtin: uniq(frags.flatMap((f) => f.builtin)),
    allow: uniq(frags.flatMap((f) => f.allow)).filter((r) => !deny.includes(r)),
    deny,
  };
}

/** R7: the aliases that let an agent change files or the repo (`forcesDontAsk`). */
export const WRITE_TOOL_ALIASES: readonly ToolAlias[] = ['edit', 'bash', 'git', 'pr_skill', 'qa'];

/**
 * R7: whether a state's `tools` make its session run in dontAsk (`--permission-prompts none`):
 * `bash_readonly` with no write alias, so its shell stays read-only (anything outside the
 * allow-list is denied, never prompted). Beside a write alias it is only pre-approvals. The
 * daemon decides from `start_session.tools` (`forces_dont_ask`, vectors/forcesDontAsk.json).
 */
export function forcesDontAsk(tools: readonly string[]): boolean {
  return (
    tools.includes('bash_readonly') &&
    !tools.some((t) => (WRITE_TOOL_ALIASES as readonly string[]).includes(t))
  );
}
