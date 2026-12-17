# ADR-0050 · Claude usage limits: pause the ticket, resume it when the window resets

- **Status**: accepted (Ben approved the plan, 2026-12-16, on ticket "Time window limits hit")
- **Date**: 2026-12-16
- **Deciders**: Ben (+ the conductor planning and implementing sessions on that ticket)
- **Extends**: [ADR-0048](0048-pause-tickets.md) (pausing a ticket), [ADR-0005](0005-claude-code-driver.md) §Parsing. Touches [U-014](../tracking/UNKNOWNS.md) (subscription rate limits)

## Context

A machine runs `claude` under a subscription login, which has usage limits over time windows: a 5-hour window and a weekly one. When the account runs out, the CLI ends the turn with an error. Before this ADR, the daemon treated that turn as one without an outcome. It nudged the agent, the nudge failed the same way, and the daemon emitted `no_outcome`, which left the ticket waiting on a human. Nothing retried once the window reset. The same machine also kept claiming new tickets, which hit the same wall at once.

## Decision

**A usage limit is an automatic [ADR-0048](0048-pause-tickets.md) pause that carries the time to resume. A sweep resumes the ticket then, and the machine claims nothing until that time.**

1. **Detection (daemon, `stream_parser.rs`)**. Either of these produces a `UsageLimited` driver event:
   - A `rate_limit_event` whose `rate_limit_info.status` is `rejected`, with `resetsAt` (unix seconds; a value that large is read as milliseconds) and `rateLimitType`. It is ignored when `overageStatus` is `allowed` / `allowed_warning`, because the account goes on in overage.
   - An `is_error` `result` whose text reports the limit. `…usage limit reached|<epoch>` (older CLIs) gives the reset time. Other wordings (`usage limit`, `hit your limit`, `5-hour limit`, `weekly limit`, `session limit reached`) give none.
   - The line is still kept as debug output. Both shapes are lenient guesses that have not yet been recorded from a real limit ([U-121](../tracking/UNKNOWNS.md)). A clock time in the newer wording ("resets 3pm (Europe/London)") is not parsed, and the fallback applies ([TD-224](../tracking/TECH_DEBT.md)).
2. **Daemon**. The first `UsageLimited` of a process emits `session_event usage_limited {resets_at: iso|null, limit_type: string|null, message}` (message ≤ 1000 UTF-16 units) plus a debug output line. The turn that ends on the limit is neither nudged nor reported as `no_outcome`.
3. **Engine** (`agent.usage_limited`, accepted while `assigned` / `running`, a gate step included):
   - It pauses exactly as `operator.pause` does.
   - The `PausedMark` gains `cause: 'usage_limit'` and `resume_at`. Both are optional, so old marks still parse, and an operator's pause writes neither.
   - `resume_at` = the reset time + 60 s. A reset time in the past becomes now + 60 s, and the wait is capped at 8 days. With no reset time, it is now + 30 min.
   - The reason reads e.g. `Claude usage limit reached (five_hour); resumes automatically at <iso>`.
4. **Bound.**
   - `retry_counters.__usage_limit` counts usage-limit pauses in a row. An agent outcome (`complete_state`, `ask_user`) or a human resume clears it.
   - The sixth pause in a row (past `USAGE_LIMIT_MAX_AUTO_RESUMES` = 5) gets `resume_at: null`: it stays paused until a human resumes it.
5. **Resume.**
   - Each sweep tick finds paused sessions whose `context.__paused.resume_at` has passed and applies `pause.elapsed {resume_at}`.
   - It resumes them most urgent first, in the claim's queue order ([06 §Queue order](../design/06-human-input.md#queue-order)): the ticket's hand-set `queue_position`, then priority (P0 first), then the earliest `resume_at` (`duePauses`). When one window resets for many tickets, the urgent ones are requeued first, and a batch cut at `SWEEP_BATCH` leaves the least urgent for the next tick.
   - apply resumes as `operator.resume` does (requeued, pinned to the machine the session was paused on, which holds the worktree and the transcript). It only does so while the mark is a usage-limit pause with that same `resume_at`; anything else is `stale_timer`, and the sweep then clears the mark's `resume_at`.
   - The resumed agent's pending answer is `USAGE_LIMIT_RESUME_TEXT`.
   - A note goes to the Messages thread.
6. **The machine.**
   - The wrapper sets `machine.usage_limited_until` (migration `1764900000000`), only ever moving it later, to the pause's `resume_at`, or to the computed time when the bound left none. It does this in the same transaction as the pause, and the applied event also bumps the fencing token, as a pause does.
   - `claimWork` gives that machine no work (`no_work: usage_limited`) until then.
7. **Surfaces.**
   - `BoardCard.paused {reason, usage_limit, resumes_at}` while paused. The board badge reads "paused · usage limit, resumes HH:MM".
   - The MCP status line names the time and `resume_ticket`.
   - `MachineRow.usage_limited_until` and MCP `list_machines` carry the machine's limit while it is ahead.

## Consequences

- A limit stops a machine claiming anything, command-only tickets included. Sessions already running on it are each paused by their own turn's limit.
- The limit is per machine. Machines that share one Claude account each find it out separately.
- A human can still resume early (Resume, `resume_ticket`), which drops the auto-resume, or cancel.
- If the detection misses a reset time, the 30-minute retries are bounded at 5 in a row, then a human decides.
