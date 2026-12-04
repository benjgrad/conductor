# 07 · Many sessions on one machine

There are four things to isolate: **code**, **CPU/memory**, **network ports**, and **caches**. The daemon is the local authority.

## Code: one worktree per session
- The daemon keeps one **shared clone** per repo (recorded in `machine_repo`). Agents never edit it.
- Each session gets `git worktree add <root>/wt/<session_id> -b conductor/<ticket>/<short> <base>`. The object store is shared, so checkout is cheap. Five agents on one repo never touch each other's files.
- **Fresh base (M2-T13a, TD-026).** Before creating a *new* session branch the daemon runs `git -c core.hooksPath=/dev/null fetch origin <default_branch>` in the shared clone, serialised per clone (concurrent starts fetch one at a time), and `<base>` is the fetched `origin/<default_branch>` (no upstream tracking), never the clone's own `HEAD`. `<default_branch>` is the caller's value when given (`start_session.working_copy.default_branch` once the contract carries it), else the clone's `origin/HEAD`, set once with `git remote set-head origin --auto` if missing. `base_ref` `HEAD` (the M1 default) means exactly this; another `base_ref` is used as given after the fetch. A failed fetch fails the start with an error naming the repo: no silent stale base. An existing worktree or branch (resume, re-sent start, ADR-0008 reopen) is reused untouched: no fetch into it, no rebase.
- `machine_repo.tree_clean` therefore describes only the shared clone. A dirty main checkout no longer matters.
- Worktree GC: see [Worktree cleanup](#worktree-cleanup) below.

## Worktree cleanup
The daemon removes its own stale data (`crates/conductor-daemon/src/cleanup.rs`), so a machine's disk doesn't fill up with finished sessions' worktrees (a machine reached 98 % full with 159 of them, ~168 GB, mostly `node_modules` and build output).
- **When.** A pass runs 2 minutes after the daemon first registers, then every `cleanup.interval_hours` (24), alongside running sessions; never two at once. When free disk under the root falls below `cleanup.disk_low_percent` (10 %) a heartbeat starts one early (at most once an hour), and `heartbeat.disk.low` shows "Low disk" on the Machines page with the last pass's result.
- **What the server says.** The daemon asks `worktree_status_request` about every session owning a worktree: the dir's own session and any [ADR-0008](../adr/0008-transcript-history-and-reopen.md) reopen that reused it (from the daemon's store). A session the server doesn't know (local mode, an older orchestrator, a timeout, another account) keeps the worktree.
- **The rules.** A `<root>/wt/<dir>` is removed only when all hold, checked in this order; the first that fails keeps it, and the log says which:
  1. no session using it is running, starting or holds a work assignment on this daemon (checked again under the clone's lock right before removing);
  2. every owning session's ticket is `done` or `cancelled` and none of its sessions is active. A `failed` ticket counts as open: it is often reopened in the same worktree;
  3. it has been idle at least `cleanup.worktree_retention_days` (7): the newest of the dir's and its git dir's `index` / `HEAD` / `logs/HEAD` mtimes and the store's `last_used_at`;
  4. no tracked changes and no untracked, non-ignored files (the [ADR-0010](../adr/0010-one-workflow-columns-are-states.md) clean check). Ignored build output doesn't count;
  5. its HEAD is contained in a remote branch of the clone (`git branch -r --contains`, run in the clone, never the worktree) after `git fetch --all --prune` there (hooks off). Session branches have no upstream, so `@{u}` can't be used. A squash-merged branch whose remote branch was deleted therefore stays (TD).
- **How.** `git worktree remove --force` then `git worktree prune` in the shared clone, under the same per-clone lock as worktree creation. Branches, local and remote, are never deleted, so a reopen checks the branch out again. The store's session entries are kept: transcript history finds the transcript after the worktree is gone (ADR-0008).
- **Other data.** `<root>/artifacts/<sid>` of a released session (rule 2) idle past the retention is removed. `<root>/logs/*.log` above `cleanup.log_max_mb` (10) is copied to `<name>.1` and truncated (copy-truncate: launchd and the Windows launcher keep it open). The event buffer in `state/daemon.json` is already bounded (`MAX_BUFFERED_EVENTS`, trimmed on every `registered`), and `<root>/daemon` is pruned by the updater. Not here: Docker build cache and images made by agents, and reclaiming `node_modules` in kept worktrees.
- **Log.** One line per removed worktree (`cleanup: removed wt/<sid> (1.2 GB)`) and a summary with the kept ones counted by reason (`cleanup: removed N worktrees and M artifact dirs, kept K (31 too new, 9 ticket open), freed X (trigger scheduled)`). Why each one was kept (`cleanup: kept wt/<sid>: HEAD is on no remote branch (unpushed work)`) goes to the debug log only (`CONDUCTOR_DEBUG=1`), so a root with a hundred worktrees logs one line per pass. A pass runs only after `registered`, never before the daemon connects.
- **Settings** (`~/.conductor/config.json`, all optional; written only when changed): `"cleanup": {"enabled": true, "worktree_retention_days": 7, "interval_hours": 24, "disk_low_percent": 10, "log_max_mb": 10}`. `enabled: false` stops the passes; the heartbeat still reports the disk.

## Worktree setup (R2)
An agent starts in a worktree whose dependencies are installed (workflow retrospective R2: missing `node_modules`, corepack download prompts and the like were a third of implementing's friction).
- **When.** Every working-agent `start_session` (not a requirements reviewer, `review: true`, and not a QA start with `checkout`, which runs its own setup in its checkout), on a new worktree or one reused after a reclaim or reopen, after the worktree and attachments and before Claude is spawned.
- **What.** `start_session.worktree_setup`: the repo checks override's `setup` ([ADR-0030](../adr/0030-per-repo-checks-and-mcp-workflow-tools.md)), set by the orchestrator only when the repo has an override; absent or null = the check checkout's lockfile auto-detect ([05](05-workflow-engine.md#requirements-to-enter-a-column-adr-0010)), `''` = none. One difference from the check checkout: a bare `package.json` (no lockfile) runs `npm install --no-package-lock --no-audit --no-fund`, because a plain `npm install` would leave an untracked `package-lock.json` in the worktree and fail every later `require_clean` entry check. A workflow's own `entry.setup` is not used here.
- **Skipped while unchanged.** A successful run writes a marker, `<git dir>/conductor-worktree-setup` (the worktree's own git dir from `git rev-parse --absolute-git-dir`, so it is never in the work tree, never committed, never dirty), holding a sha256 over the command and the content of `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`, `package.json` and `Cargo.lock`. The next start skips the setup while the key matches (a debug line says so). A failed run removes the marker.
- **How it runs.** Through the command runner, so under the build semaphore (a waiting setup reports `build_slot`), with a 15 minute timeout (`WORKTREE_SETUP_TIMEOUT`), env `CONDUCTOR_SESSION_ID`, `CONDUCTOR_TICKET_ID`, the git identity and `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`. Its output and `conductor: worktree setup …` lines go to the session output. A kill or a superseding start cancels it.
- **Ack.** A setup can outlast the orchestrator's ~35 s ack window (TD-200), so a start that runs one is acked `accepted` before the setup, once the spawn's own refusal checks (worktree in use, superseded or killed, `no_conversation`) have passed. From then on the start never becomes a refusal: if it ends without a process (killed, superseded, a spawn error) the daemon reports `session_event exit {command_id, code: null, signal: null, stderr_tail: <why>}`, which apply handles as an agent that exited (`start_failed: …` included, so it is not counted like a `start_failed` refusal). A daemon restart during the setup reports `exit {signal: daemon_restart}` for it. A start with nothing to run (no setup, or up to date) is acked at the spawn, as before.
- **Failures** are triaged like the check checkout's ([05 §Setup failures](05-workflow-engine.md#requirements-to-enter-a-column-adr-0010)) and the agent is started anyway, with a `## Setup failed` section appended to its prompt.
- **Every agent** (reviewers included) also gets `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`: one of the driver's fixed agent-env pins (`agent_env_pins`, ADR-0006's `AGENT_ENV`), so the state-env allowlist never drops it.

## Compute: reservations, not live usage
- The machine advertises a budget. Example: 8 cores and 16 GB, minus an **owner reserve** on laptops (default 25 %).
- Each session reserves **1 core / 2 GB** (configurable per workflow later). Eligibility in [04](04-scheduler.md) uses reservations.
- **Build semaphore**: command states (build/test/lint), entry checks and their setup, and the agent-worktree setup below go through a per-machine semaphore, `max_concurrent_builds` (default 2). Waiting sessions report `waiting_for_build_slot` (`session_event build_slot`), so the UI shows "waiting for build slot" and not "stuck".
- Enforcement uses cgroups or container limits where available (Linux). On macOS, `nice` plus a watchdog that kills commands over a memory limit ([U-004](../tracking/UNKNOWNS.md)).
- **Daemon veto**: under high memory pressure the daemon refuses `start_session` (`command_ack accepted=false`), and the ticket returns to `ready`.

## Ports
- The daemon allocates each session a port range (default 10 ports from a pool, e.g. 41000–48999). It passes the range as env: `CONDUCTOR_PORT_BASE`, `PORT`, `CONDUCTOR_PORT_COUNT`.
- Later: container per session with its own network namespace.

## Caches
- Package caches and build outputs live per worktree.
- Shared, content-addressed caches are safe to share read-mostly (pnpm store, Docker layer cache).

## Logical conflicts
Two tickets editing the same files is a merge-time problem, not a machine problem. Later the scheduler can penalise co-placing tickets tagged with the same area, and a workflow `rebase` state handles the rest. Not in M1.
