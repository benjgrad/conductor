# ADR-0049 · "Interrupt & send": a human message that stops the agent's running tool

- **Status**: proposed (ticket "Long running commands block agents", 2026-12-09)
- **Date**: 2026-12-09
- **Deciders**: Ben (+ the conductor planning and implementing sessions on that ticket)
- **Extends**: [ADR-0007](0007-live-messages-to-agents.md) (live messages) and [ADR-0035](0035-background-work-and-live-messages.md) (background work). It reverses neither: a plain message still never interrupts.

## Context
Ben: *"A long-running command can block an agent. When a long-running bash command is running, there's no way of interrupting it, or sending its command to the background so I can continue asking the agent questions, or ask it to do multiple things at once."*

ADR-0035 already lets an agent run long work in the background and take messages while it runs. It relies on the agent choosing `run_in_background`, though. A command run in the foreground still holds every message until it returns, because Claude Code reads stdin only between tool calls. ADR-0035 rejected interrupting on every message ("it throws away work the human didn't ask to stop") and named the revisit case: *"Ben wants an explicit 'interrupt and send'"*. This ADR is that action.

### Spike (claude 2.1.340, haiku, `-p --input-format stream-json --output-format stream-json --verbose`; scripts not kept)
1. **Interrupt mid-tool.** A foreground `Bash` (`python3 -c "time.sleep(120)"`) was running. Writing `{"type":"control_request","request_id":"int-1","request":{"subtype":"interrupt"}}` to stdin got `{"type":"control_response","response":{"subtype":"success","request_id":"int-1","response":{"still_queued":[]}}}` at once. The command was killed (no process left, its follow-up `echo` never ran). The tool result reads "The user doesn't want to proceed with this tool use…", followed by a user line `[Request interrupted by user for tool use]`, then `result` `subtype: error_during_execution`. All of it came within about 0.1 s of the request.
2. **Message after the interrupt.** A user message written right after the request ran as a new turn (a new `system/init`, then the answer, then `result/success`). It was not dropped or folded into the interrupted turn.
3. **Interrupt while idle** (after `result`): `control_response` success, and no `result`. It is a no-op.
4. **Background job, idle.** An interrupt while only a `run_in_background` job ran did not stop it. The job was killed only when stdin closed 15 s later (`task_updated status: killed`). *This differs from ADR-0035's spike on 2.1.318, where stdin EOF waited for the job; the daemon closes stdin only after `complete_state`, which the prompt already says comes after every job is finished or stopped.*
5. **Backgrounding a running tool.** `{"subtype":"background"}` is refused: `Unsupported control request subtype: background` (`unsupported_request`). `claude --help` has no flag for it. Interactive Claude Code's Ctrl+B has no headless equivalent today.

## Decision
1. **API.** `POST /api/sessions/:id/messages` and MCP `message_agent` take an optional `interrupt: boolean`. MCP refuses it together with `as_answer` (`invalid_input`): an agent waiting on its question runs nothing. The engine event `operator.message` carries `interrupt`. Its acceptance rules are unchanged (ADR-0007), and the one `send_message` effect carries `interrupt: true`. Only a human's message sets it; overrule, requirements and default-answer messages never do. The `user` chat chunk of an interrupt starts with `INTERRUPT_ECHO_MARK` (`⏹ Interrupted:`), so the thread shows it.
2. **Wire.** WS `send_message` gains an optional `interrupt` (fixture `M2_WS_FIXTURES.send_message_interrupt`). It is optional and not in `deny_unknown_fields`, so a daemon that predates it delivers a plain message.
3. **Driver.** `DriverSession::interrupt()` writes the stream-json `interrupt` control request (`control_request_line`). The stream parser keeps treating `control_response` as a debug line.
4. **Daemon** (`send_message` with `interrupt: true`, after the same target, fencing and parked checks as a plain message):
   - **Idle** (its last turn is over: `turn_over`, e.g. waiting on background jobs): nothing to stop. The text is written at once as a plain message.
   - **Mid-turn:** the daemon calls `interrupt()`, acks `accepted` and holds the text. When the interrupted turn's `turn_end` arrives, it writes the text prefixed by `INTERRUPTED_NOTE` ("[conductor: a human interrupted the step you were running to send this. That tool call was stopped; if its command is still needed, rerun it with run_in_background so you stay reachable.]"). That turn is **not** nudged or parked: the message's own turn owes the outcome, and an outcome-less one is nudged as usual (U-028).
   - **Fallback:** if the turn hasn't ended after `interrupt_grace_ms` (15 s), the text is written anyway, as a folded message. This covers a CLI that ignores the request. A second interrupt while one is held joins its text.
   - If the agent reported an outcome in that instant (`complete_state` / `ask_user`), the held text is dropped with a debug line.
   - `turn_over` now also clears when a message starts a turn, or when the agent produces assistant or tool output (a turn the CLI started on its own). That makes "idle" accurate for this decision and for the ADR-0021 update check.
   - Holding until `turn_end` instead of writing right after the request (spike 2 shows that works too) keeps delivery independent of how the CLI treats stdin during an abort.
5. **Prompt.** `## Long-running work` says a human may interrupt a foreground command, what the note means, and that background jobs keep running.
6. **Board.** In the composer while an agent works in its own state (message mode, not during conductor's checks or a wait), an **Interrupt & send** icon button sits left of Send, with the shortcut **Ctrl/Cmd+Shift+Enter** (named in the fine-pointer hint). It never sends a slash command.

## Alternatives considered
| Option | Why not |
|---|---|
| Interrupt on every message | ADR-0035's reason: it throws away work the human didn't ask to stop. Most messages are notes that can wait for the tool. |
| A bare "Stop" button with no message | The interrupted turn ends with no outcome, so the daemon would nudge and the agent would just carry on. The human has to say what to do instead. |
| Move the running command to the background (Ctrl+B) | No headless control request exists (spike 5). Interrupting and asking the agent to rerun it in the background is the closest. |
| Write the message right after the interrupt | Works on 2.1.340 (spike 2), but depends on CLI queue behaviour during an abort. Holding is as fast (the turn ends in ~0.1 s) and safe if that changes. |
| Kill the tool's process tree from the daemon | The daemon doesn't know which child is the tool. The CLI does, and it also writes the tool result. |

## Consequences
- Good: a human can always reach a busy agent within moments: stop its long command and redirect it, with no state, schema or engine routing change.
- Good: an old daemon or an old CLI degrades to a plain message (after at most 15 s), never to a lost one.
- Bad / accepted cost: the interrupted command's partial work is lost; the agent reruns it if it still needs it.
- Bad: on Windows, a Git Bash child can escape the CLI's kill (TD-189), leaving a stray process.
- Not covered: moving a running foreground command to the background. That needs a CLI feature.

## Revisit when
- Claude Code gains a headless way to background a running tool (a `background` control subtype or similar): offer "Background it" next to Interrupt & send.
- A CLI upgrade changes how `interrupt` ends a turn (re-run the spike).
