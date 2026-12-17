# ADR-0051 · Codex as a second agent runtime, routed by usage

- **Status**: proposed (ticket "codex support", 2026-12-15)
- **Date**: 2026-12-15
- **Deciders**: Ben (+ the conductor planning and implementing sessions on that ticket)
- **Extends**: [ADR-0005](0005-claude-code-driver.md) (Claude Code driver) and [ADR-0050](0050-usage-limit-pause.md) (usage-limit pause). Claude Code stays the default; nothing here changes a Claude session.

## Context
Ben: *"We should support codex agents with our daemon, and we should assign (and reassign) conductor tickets to codex depending on our usage. It should be fully featured."* A subscription's five-hour and weekly windows run out; when Claude's do, tickets stall until they reset. OpenAI's Codex CLI (`codex`, checked on 0.178.0) can do the same work if the daemon drives it behind the same contract.

## Decision

### Driver: `codex app-server`
The daemon runs one `codex app-server` child per session (`CodexDriver`, `crates/conductor-daemon/src/codex/`) behind the existing `ClaudeDriver`/`DriverSession` contract, speaking its JSON-RPC over stdio (no `jsonrpc` field): `initialize` → `initialized` → `thread/start` (fresh) or `thread/resume` (resume) with `cwd`, `model`, `sandbox`, `approvalPolicy`, `developerInstructions` (the appended system prompt) and `config.mcp_servers.conductor.url` (the existing per-session outcome server, so `complete_state`, `ask_user`, `attach_file`, `run_gate`, pages and memories work unchanged) → one `turn/start` per user message. `send_input`/`send_message` start a turn when idle and `turn/steer` one that runs; `interrupt` is `turn/interrupt`; `end` closes stdin; `kill` kills the child. The thread id is reported as the session's `claude_session_id` (the name stays; TD below), with `runtime: codex`.
- **Model**: a Claude model name in a workflow maps to Codex's default model with a reasoning effort (`opus` → high, `sonnet`/`claude-*` → medium, `haiku` → low); a `gpt-*`/`o*` name is passed through.
- **Resume** needs the thread's rollout file under `$CODEX_HOME/sessions` on this machine (`has_thread`), like `--resume` needs the transcript (`no_conversation` otherwise).

### Permissions
A state's tool policy (the rules Claude gets as `--allowedTools`/`--disallowedTools`) decides each Codex approval request:

| session | sandbox | approvalPolicy | an approval request |
|---|---|---|---|
| working agent | `workspace-write` | `on-request` | deny rule → decline; allow rule → accept; else a conductor permission request on the board (ADR-0023) |
| skip permissions (ADR-0039) | `workspace-write` | `on-request` | deny rule → decline; else accept |
| reviewer (ADR-0009), `dont_ask` | `read-only` | `never` | declined |

Deny rules always win (`Bash(git push:*)` is declined everywhere). A compound shell command is allowed only when every part is. A file change that asks for a root outside the worktree (`grantRoot`) goes to the board unless skip permissions is on. MCP elicitations from the `conductor` server are accepted; others are declined.

### Limits and spend
`max_turns` ends the turn as `error_max_turns`. Codex reports tokens, so spend is estimated from a price table (USD per million tokens, API list prices; unknown models at the most expensive entry) and `max_budget_usd` ends the turn as `error_max_budget_usd` once the estimate reaches it.

### Capability and wire
On macOS/Linux the daemon probes `codex --version` (`CONDUCTOR_CODEX_BIN` overrides the binary): found → a `codex` capability in its inventory and `DAEMON_FEATURE_CODEX` in `register.features`. `start_session.agent_runtime` (`codex`; absent ≡ `claude`) is sent only to such a daemon.

### Usage
The daemon parses Claude's `rate_limit_event` (status, `resetsAt`, `rateLimitType`, utilization) and Codex's `account/rateLimits/updated` (primary/secondary windows) and reports per-runtime windows in `heartbeat.agent_usage`; the orchestrator stores them as `machine.agent_usage` (+ `_at`).

### Routing (`chooseAgentRuntime`, shared, pure)
For every `start_session`: a **resume keeps its conversation's runtime** (remembered in `context.__agent_conversations`). A fresh conversation: away from a runtime that just hit its limit (`context.__agent_runtime_avoid`, until its reset), else the **ticket's pin** (`ticket.agent_runtime`), else the **machine's default** (`machine.agent_runtime_default`: `auto` | `claude` | `codex`), else (`auto`) **Claude, unless a live Claude window is at or above 90% or rejected** and Codex is available and not limited itself. Usage older than 6 h, and windows already reset, are ignored. A pin or default the machine can't run falls through.

### Reassign
A usage limit is ADR-0050's single daemon event `usage_limited`, now with `runtime` (absent ≡ `claude`) and `alternatives` (the other runtimes this daemon can run and doesn't know to be limited; absent ≡ none). The Codex driver reports its own limit the same way. Apply's `agent.usage_limited` first tries to **restart the state as a fresh conversation with the full prompt** and a hand-off note on an alternative, recording `conversation_reset` (`rate_limited`) and the avoid marker, at most **2 times per state visit**. It doesn't when no alternative is left, the ticket is pinned (the gateway empties `alternatives`), the state is QA or triage, or a gate step (requirements review, checks) is running. Then ADR-0050 applies: the ticket is **paused and resumes automatically when the limit resets**, on the same conversation and runtime. The wrapper marks the machine `usage_limited_until` only for a pause, and a machine whose daemon can run Codex keeps claiming work while marked (routing sends new conversations to Codex).

### Orphans
A `codex` agent record is killed only when the process matches the persisted pid, start time and an argv of `<codex bin> app-server` (Codex rejects unknown `-c` keys, so no marker argument).

### Scope
Codex is Claude-scope only where this ADR says: transcripts/history, one-shot jobs and Windows stay Claude-only.

## Alternatives considered
| Option | Why not |
|---|---|
| `codex exec --json` per turn | No live stdin, no approvals mid-turn, no steer/interrupt; every answer would be a resume. |
| Switch on every rate-limit *warning* | Kills working conversations; routing new conversations at 90% is enough. |
| Resume the Claude conversation on Codex | The transcripts aren't portable; a fresh full prompt plus a hand-off is honest about what carries over (the branch). |

## Consequences
- New tickets on a busy account keep flowing when Claude's windows run out.
- Codex spend on a subscription is an estimate of API cost, not a bill.
- A ticket pinned to Claude can still be claimed by a Codex-capable machine while Claude is limited there; it pauses again on its first turn (bounded by ADR-0050).
- Tech debt: Codex on Windows; Codex transcripts and one-shot jobs; the `claude_session_id` name for thread ids; the price table needs keeping current; a user's own `~/.codex` MCP servers still load; the read-only sandbox blocks network for `dont_ask` `gh` calls.
