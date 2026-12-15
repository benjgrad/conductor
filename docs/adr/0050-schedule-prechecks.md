# ADR-0050 · Schedule pre-checks: start an agent only when a script finds something to do

- **Status**: proposed (ticket "Deterministic trigger rules for schedules", 2026-12-15)
- **Date**: 2026-12-15
- **Deciders**: Ben (+ the conductor planning and implementing sessions on that ticket)
- **Amends**: [ADR-0032](0032-recurring-tickets.md) (recurring tickets). A schedule without a pre-check works exactly as ADR-0032 says.

## Context
Ben's sweeps (PR comments, Slack) run on a cron. Each run starts an agent, and most runs find nothing to do, so most of their tokens are spent finding that out. Whether there is anything to do is usually a deterministic question that a script answers in a second: "is there an unresolved review comment on one of my open PRs that I haven't answered?". Ben asked for "deterministic trigger rules": run the check without a model, and start the agent only when it finds something.

The check has to run where the credentials are (the laptop's `gh` login, a Slack token). The orchestrator holds none of them and must never run user commands itself. A daemon already runs ticketless, machine-level jobs for the orchestrator: ADR-0033 P2's `assistant_job`, with a durable result. A pre-check follows that pattern.

## Decision
1. **A schedule may have a `precheck`**: `{cmd, timeout = 60s (≤ 2m), dedupe = true}`, in `ticket_schedule.precheck` (jsonb, null = none). It is set with `POST/PATCH /api/schedules`, MCP `save_schedule` (null removes it), and the web schedule editor. `list_schedules` and the DTO show it, along with `last_precheck_at`, `last_precheck_error` and `precheck_failures`.
2. **A due run with a pre-check doesn't make a ticket at once.** The sweep sends a `precheck_job` to one machine instead and leaves `next_run_at` where it is. The machine must be online, not revoked, and advertising the `precheck_job` feature; if the schedule names `machine_ids`, it must be one of them. The least busy such machine is chosen. The job is a schedule_precheck row plus a machine-level `outbox` row of kind `precheck_job` (session_id null), in the sweep's transaction. Only one pre-check per schedule is open at a time (a partial unique index); later sweeps see it and wait. A run whose previous ticket is still open is skipped `previous_run_open` as before, with no pre-check.
3. **The daemon runs it with no model**: `sh -c <cmd>` (Git Bash on Windows) in an empty private directory that is removed afterwards. The env carries `CONDUCTOR_SCHEDULE_ID`, `CONDUCTOR_SCHEDULED_FOR` and `CONDUCTOR_LAST_RUN_AT`. stdout is capped at 16 KiB and stderr keeps a 500-char tail. Whatever the outcome, the daemon replies with a durable `precheck_result` (`seq`, deduped on `machine.last_seq` like `assistant_result`): `{exit_code, stdout, stderr_tail?}`, or `{error: timeout | spawn_failed | output_too_large, detail?}`. It runs at most 4 at once (`busy` past that); they don't take a session slot.
4. **The result decides the run** (`decidePrecheck`, pure):
   - **exit 0, blank stdout**: nothing to do. The run is skipped `precheck_nothing` and makes no ticket or session. The dedupe hash is cleared, so the same findings coming back later count as new.
   - **exit 0 with output**: the run's ticket is made (`fireSchedule`, the same insert and run key as ADR-0032). The output is appended to its body under "Pre-check findings", in a fence longer than any backtick run in it. The output's sha256 (trailing whitespace ignored) becomes `precheck_handled_hash`.
   - **the same output as the last ticket's, with `dedupe`**: skipped `precheck_unchanged`. So a check should print stable, sorted lines that change when something new happens, such as comment ids and timestamps.
   - **anything else** (non-zero exit, a daemon error, a refused or timed-out ack, no answer within timeout + 60 s): `precheck_failed`, with the error in `last_precheck_error`. When no machine can take the job: `precheck_no_machine`.
5. **Fail open after 3 failures in a row** (`PRECHECK_FAIL_OPEN_AFTER`). A failed run below that is skipped and its `next_run_at` advances. The third failure in a row fires the run anyway, with a "Pre-check skipped" note in the body giving the count and the last error. From then on every run fires that way until a pre-check works, which resets the count. A pre-check that is broken (expired login, missing tool) therefore never silently stops a schedule; it surfaces as a ticket. Editing the pre-check resets the count and the hash.
6. **`run_schedule_now` ignores the pre-check.** A person asking for a run gets one, and its body is the template's alone.
7. **Lock order.** Outbox row, then schedule row, then schedule_precheck row (the result handler, the ack paths and expiry), and schedule then a new outbox row in the sweep. This keeps the dispatcher's ack timeout from deadlocking with a result.
8. **Wire and rollout.** The change is additive: `precheck_job` and `precheck_result` are new message types, `precheck_job` is a new `register.features` name, and there is no `PROTOCOL_VERSION` bump. An older daemon doesn't advertise the feature and is never sent the job. If no machine has it, the schedule records `precheck_no_machine`, then fails open on the third run.

## Consequences
- A sweep that usually finds nothing costs a shell command instead of an agent session.
- The pre-check is user code that runs on the user's own machine, with the daemon's environment, just as an agent's Bash calls do. The orchestrator stores and forwards the command; it never runs it. Its output is data: it lands in the ticket body for the agent to act on, fenced.
- The findings reach the agent through the ticket body, so the run's agent sees exactly what triggered it.
- One more machine-level message pair to keep in sync across zod, generated Rust and fixtures (10 §Schedule pre-checks).
- Not done: rules expressed as data (e.g. a "GitHub unresolved threads" rule type), per-run retries of a failed pre-check, or a pre-check on run-now. A command covers today's cases, and the Slack rule needs a token Ben doesn't have yet (a follow-up ticket).

## Alternatives considered
- **Run the check in the orchestrator.** It has no credentials, and running user commands there would cross the line ADR-0026 draws between the orchestrator and machines.
- **Let the agent decide, on a cheaper model.** That still starts a session and spends tokens on every run, and it isn't deterministic.
- **Retry a failed pre-check within the same run.** It adds a loop for little gain: the next cron run is the retry, and fail-open bounds how long a broken check can hide work.
- **Fail closed (never fire while the check fails).** A silently broken check would stop the schedule for good. Fail open after 3 makes the breakage visible as a ticket.
