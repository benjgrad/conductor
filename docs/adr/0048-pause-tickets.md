# ADR-0048 · Pausing a ticket: a `paused` session status that holds no machine slot

- **Status**: accepted (Ben approved the plan, 2026-12-01, on ticket "Pause tickets")
- **Date**: 2026-12-01
- **Deciders**: Ben (+ the conductor planning and implementing sessions on that ticket)
- **Extends**: [U-068](../tracking/UNKNOWNS.md) lost machines (the pin a resume reuses), 06 §Backlog (a session-less ticket's pause)

## Context

A machine runs at most `max_sessions` sessions. When a more important ticket arrives, the only ways to make room were to cancel a running ticket, which is terminal and needs a reopen, or to wait. Ben wants to be able to pause any ticket and resume it later, by hand on the board or through an AI client (MCP), whatever column or status it is in.

The existing mechanisms don't do this:
- The Backlog only holds tickets no machine has started.
- A lost-machine park moves the session into a human state. That keeps a slot (`needs_input` is a slot status), moves the card out of its column, and overwrites an open question's `return_to`.

## Decision

**A new session status `paused`. Pausing stops everything that runs for the session, and the session keeps its place. Resuming puts it back where it was.**

1. **`operator.pause {reason?}`** is accepted in any non-terminal status except `paused`.
   - **Gate step.** A running gate step ends: `leaveStep`, back in its source state. Its progress is not kept; on resume the agent reports its outcome again and the step re-runs.
   - **Kill.** A session kill stops the agent (a parked live process too), a command, a connector, or a step's reviewer or check.
   - **Wall time.** The state's wall time is banked.
   - **Timers.** The state deadline, the watch and an armed ADR-0041 default are cleared.
   - **Kept.** The `pending_answer` and an open `input_request` stay as they are.
   - **Mark.** `context.__paused` (`PausedMark`: `state`, `status`, `machine_id`, `at`, `reason`, `resumed`, `step`) records where the session was.
   - **Ticket.** A queued session's ticket leaves `ready`.
   - **Fencing.** The wrapper bumps the fencing token, so nothing the killed process still sends lands.
2. **`paused` holds no slot.** It is not in the claim's `SLOT_STATUSES`, so the machine can claim other work at once. The claim never takes a ticket whose session is paused (one live session per ticket). No timer fires, because a paused session has no deadlines. While paused, apply refuses answers, human transitions, messages, timers, budget trips and late agent outcomes. `operator.cancel` still works.
3. **`operator.resume`** is accepted only while paused, and puts the session back in the state it was paused in:
   - **Agent, command or connector state (or none yet).** The session is requeued: status `queued`, ticket `ready`, `machine_id` null. An agent gets a resume message as its pending answer, after any answer it never ran on. The mark, now `resumed: true`, pins the claim to the machine the session was paused on, like the lost-machine pin, because the worktree and the Claude transcript are there. Resuming never starts on the machine directly, which would overrun its `max_sessions`. The pin is used up on `session.started`, or on a claim that re-emits no `start_session`.
   - **Human state.** The session goes back to `needs_input` with its open question intact, and the deadline and watch are re-armed. If the pause had ended a gate step leaving that human state, its question was already answered, so the human state is entered again with a new question.
   - **Event state.** The session goes back to `waiting_external`, with the deadline and watch re-armed.
4. **A revoked machine while paused** parks the session as any revoke does: a `machine_lost` request, Cancel only, and the pause mark dropped. Other `machine.lost` reasons are ignored, because a paused session runs nothing.
5. **Tickets without a session.** Pausing a queued (`ready`) ticket with no session moves it to the Backlog, and resuming a backlog ticket queues it. Pausing a backlog, paused or finished ticket is a 409, and so is resuming a ticket that is neither paused nor in the backlog.
6. **Surfaces.**
   - REST: `POST /api/tickets/:id/pause {reason?}` and `/resume`.
   - MCP: `pause_ticket` and `resume_ticket`. `get_ticket` reports a paused ticket as `waiting_on: nobody`, with a status line that names resume_ticket.
   - Board: the card stays in its column with a `paused` badge, and the session panel's Actions offer Pause or Resume.

## Consequences

- `session_status` gains a value (migration `1764600000000_session-status-paused.sql`). The down migration requeues paused sessions and rebuilds the type.
- A resumed session whose pinned machine never comes back waits in Queued until a human cancels it. This is the same limitation as the reopen and lost-machine pins (TD-088).
- Pausing mid gate step throws the step's progress away. The checks or the review run again after the resume.
- Automatic pre-emption is not part of this ADR. It would pause lower-priority work when a P0 ticket arrives (domain.ts reserves P0 for that); this primitive is what it would use.
