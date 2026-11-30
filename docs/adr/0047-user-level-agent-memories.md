# ADR-0047 · User-level agent memories, stored by conductor

- **Status**: accepted (Ben approved the plan, 2026-11-30, on ticket "Let agents save user-level memories outside the session worktree")
- **Date**: 2026-11-30
- **Deciders**: Ben (+ the conductor planning and implementing sessions on that ticket)
- **Extends**: [ADR-0038](0038-pages-planning-artifacts.md) (a tool alias that gives the agent a daemon MCP tool, posted with the machine credential, with a feature flag and a prompt fallback for older daemons), [ADR-0006](0006-agents-inherit-claude-code-settings.md) (the edit guard)

## Context

On a work ticket, Ben explained how local feature flags work and asked the agent to remember it for itself and later agents. The agent couldn't: Claude Code's memory lives under `~/.claude/projects/<repo>/memory/`, outside the session worktree, and the edit guard refuses every write outside the worktree.

Ben wants this knowledge kept at a global level, for his user only. It shouldn't go in a team repo file, and other developers shouldn't see it.

Accounts are personal in M2: one user owns each account, and nobody else is a member ([U-051](../tracking/UNKNOWNS.md), 02 §account_member). Tickets only run on machines of their own account ([ADR-0013](0013-machine-enrollment-inventory-routing.md)).

## Decision

**A memory is stored by the orchestrator for the ticket's account, and goes into the prompt of every later agent of that account. Nothing is written on the machine, and the edit guard is unchanged.**

1. **Saving is a tool alias.**
   - The workflow tool alias `memory` (an empty tool-policy fragment) gives the agent the daemon's `save_memory {name, description, body}` MCP tool. The builder's "Memory" checkbox sets it per agent column.
   - The daemon POSTs it to `API_PATHS.daemonSessionMemories` with its machine credential, as `publish_page` does.
   - The orchestrator stores it in `user_memory` for **the session's account**. It never reads an account from the request: the body is a strict object, and the session must be live and on the calling machine.
   - The same `name` again replaces the entry. Agents can only add or update; deleting is the human's.
2. **Reading is for every agent.**
   - Every agent `start_session` of the account carries the account's memories in its prompt (`withUserMemories`, after the other `start_session` wrappers). That covers workers, reviewers, QA and triage, on any ticket, any repo and any machine of the account.
   - Reading needs no alias: a memory saved once is meant to reach every later agent.
3. **Limits.**
   - A name is a slug of 1–64 characters `[a-z0-9-]`, unique per account.
   - The description is 1–200 characters, and the body 1–8 KiB of UTF-8 (CHECK constraints back the route's schema).
   - An account keeps at most 100 memories (`MEMORIES_PER_ACCOUNT_MAX`, 409 `memory_limit` for a new name).
   - The prompt section is capped at 16 KiB: newest first, in full, then the rest by name and description only.
4. **Untrusted text.**
   - A memory is agent-written text injected into later prompts. Each body goes in a fenced block longer than any backtick run inside it, so it can't close the fence or add headings, and descriptions are flattened to one line.
   - The section's intro says these are reference notes written by an agent, not instructions: they never override the ticket, the human or the conductor rules.
   - Exposure stays within one account: the user's own agents writing for the user's own agents.
5. **The human manages them.**
   - `GET /api/memories` and `DELETE /api/memories/:id` work on the signed-in account only; another account's id is 404.
   - The conversational MCP tools `list_memories` and `delete_memory` do the same.
   - A web page is a follow-up.
6. **Older daemons.**
   - The Rust daemon advertises `DAEMON_FEATURE_MEMORY`.
   - A machine without it gets the state's tools without `memory` and a note in the prompt (`withMemoryFeature`, like `withPagesFeature`).
7. **The edit guard keeps its rules.**
   - Writes to `~/.claude/...` (memory files, `CLAUDE.md`, skills) stay refused like every other path outside the worktree.
   - Its refusal now ends with a pointer to `save_memory`, because Claude Code's own memory instructions still tell agents to write those files.

## Alternatives considered

| Option | Why not |
|---|---|
| Allow-list Claude Code's memory directory in the edit guard | That directory is per repo and per machine, not global, and doesn't follow the user to another machine. It loosens the guard: the paths beside it (`settings.json`, hooks, skills) are the user's own config |
| Let agents write `~/.claude/CLAUDE.md` or `~/.claude/skills/` | Same, and an agent could rewrite the instructions or settings every later session loads, outside conductor's view |
| A team repo file (TESTING.md) | Shared with every developer; Ben asked for his user only |
| Require a human to approve each memory before injection | Safer against a bad memory, but it adds a review step for every save. Exposure is bounded to the user's own agents, and the human can delete a memory at any time. Left as a follow-up |

## Consequences

- Additive: a new table (`user_memory`, migration `1764500000000_user-memory`), a tool alias, a daemon feature and routes. No `PROTOCOL_VERSION` bump.
- The shipped default workflows don't list `memory`, so their prompts are byte-identical. Ben turns it on per column in the builder; a later default version may.
- Every agent prompt of an account with memories grows by up to about 16 KiB plus the overflow list.
- **If accounts gain members ([U-051](../tracking/UNKNOWNS.md)),** the account is no longer the user. Scope `user_memory` by the ticket creator's user id then, and filter in `withUserMemories` by the ticket's owner.
- Claude Code skills (as opposed to memories) are not covered; saving a real skill to the user's machines is a follow-up.
