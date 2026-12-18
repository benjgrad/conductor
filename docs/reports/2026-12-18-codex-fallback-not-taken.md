# Why a Claude usage limit paused planning instead of switching to Codex (2026-12-18)

Ticket: "Investigate why Claude usage limits paused planning instead of switching to Codex". Affected: tickets
5384a9b0 (session `ed42cc62-0f0d-4191-9693-044854163dc9`) and c9b7583d (session
`52c3760d-f7eb-4530-8a69-0a8e98fa58be`), both `github.com/benjgrad/grocery-assistant`, personal.
Related: ticket b67d3662 / PR #288 (Codex support), [ADR-0051](../adr/0051-codex-agent-runtime.md),
[ADR-0050](../adr/0050-usage-limit-pause.md).

All evidence below was read-only: production Postgres on gradyserver (`cdc exec -T postgres psql`), the
`Server` machine over ssh, and the MacBook's `~/.conductor`. Nothing live was changed.

## Root cause, in one paragraph

Both sessions ran on the **`Server`** machine (gradyserver), not on the `bengrady` MacBook. Its daemon,
0.0.1349+89baf94 (the PR #288 build), **started at 02:24:47Z, about 45 minutes before Codex was installed
on that machine (03:10Z)**. The daemon checks for `codex` once at startup (`commands/run.rs:171`, `:248`),
found nothing, and so never enabled its Codex driver, never advertised the `codex` feature and never
offered Codex as an alternative. The inventory scan, which re-probes on every scan, did find `codex 0.179.0`
at 03:14:48Z. But that only lands in `machine_capability`, which routing and reassignment don't read. So at
04:12 the orchestrator correctly routed both planning sessions to Claude (no `codex` feature). When Claude
refused with its five-hour limit, the daemon reported **no alternatives**, and apply took ADR-0050's pause
path, exactly as designed for a machine without Codex. The MacBook shows the identical split (daemon started
02:24:44Z, Codex installed 03:06Z). The fault is a **deployment-order problem made silent and sticky by a
code defect**: the Codex probe runs once, logs nothing on failure, and is never repeated.

## Timeline (UTC)

| time | what | evidence |
|---|---|---|
| 02:13 | PR #288 (Codex) merged; orchestrator deploys 89baf94 | ticket b67d3662 moves; `~/deploy/conductor/current.env` = `89baf94d…` |
| 02:24:44 | MacBook daemon restarts on 0.0.1349+89baf94 | `ps`: pid 44288 started `Thu Dec 17 21:24:44 2026` EST; `daemon.log:2836-2851` |
| 02:24:47 | Server daemon restarts on 0.0.1349+89baf94 | `ps`: pid 3243038 started `Thu Dec 17 21:24:47 2026` EST; `machine.daemon_version` |
| 03:06:15 | Codex installed on the MacBook | `~/.local/bin/codex` symlink mtime `2026-12-17T22:06:15-0500` |
| 03:10 | Codex installed on Server | `/home/bengrady4/.local/bin/codex -> ~/.codex/packages/standalone/current/bin/codex`, mtime `Dec 17 22:10` EST |
| 03:14:48 | Server inventory reports `codex 0.179.0` | `machine_capability` (Server, kind `codex`, updated_at 03:14:48.93) |
| 03:59:02 | MacBook inventory reports `codex 0.179.0` | `machine_capability` (MacBook, kind `codex`, updated_at 03:59:02.74); `~/.conductor/state/inventory.json` |
| 04:12:32 | both tickets claimed by Server, enter `planning` | event 218397/218402 `session.assigned {machine_id: 2cfee65a…}` |
| 04:12:32 | both `start_session` sent to `machine:2cfee65a…` with **no `agent_runtime`** (Claude) | `outbox` rows, `payload->>'agent_runtime'` null |
| 04:12:50 | Claude conversations start (`runtime: claude`) | events 218413/218414 `agent.claude_session_id` |
| 04:12:50–51 | `agent.usage_limited {runtime: claude, resets_at: 04:50:00Z, limit_type: five_hour}`, **no `alternatives`**, then `session.status → paused` | events 218415-218416, 218419-218420 |
| 04:12:50 | Server and MacBook `usage_limited_until = 04:51:00` | `machine.usage_limited_until` |
| 04:51:00 | sweep `pause.elapsed`; queued; re-claimed by Server; resumed on the **same** Claude conversations | events 218546-218574 (same `claude_session_id`s) |

## Execution host

- The production `session` rows: `ed42cc62…` and `52c3760d…` have `machine_id = 2cfee65a-68e2-41a1-b910-4d53a2540071` = **`Server`**, `agent_runtime = claude`.
- Their `session.assigned` events (04:12:32 and 04:51:02) both name `2cfee65a…`.
- The MacBook's `~/.conductor/logs/daemon.log` never mentions either session id or grocery-assistant. The worktrees are `/home/bengrady4/.conductor/wt/…` (Linux, Server).
- The `bengrady` shell that "reported Codex logged in" is the MacBook, which is a different machine. It also wasn't Codex-enabled (below).

## Each decision, with code and evidence

### 1. Initial routing → Claude (expected, given the machine's features)
- Code: `engine/service.ts:780` wraps every `start_session` in `withAgentRuntime` (`engine/agent-runtime.ts:66-87`). That function **returns the payload unchanged unless `machine.features` contains `codex`** (`:84`). Only then does it ask `chooseAgentRuntime` (`shared/src/agents/runtime.ts:145`).
- Evidence: `machine.features` for Server (and the MacBook) = `{assistant_job,ticket_attachments,agent_attachments,message_attachments,pages,permission_mode,run_gate,triage,memory}`, **no `codex`**. The outbox `start_session` rows have no `agent_runtime`.
- `machine.features` comes from `register.features`. The daemon adds `codex` only when `codex_driver.is_some()` (`crates/conductor-daemon/src/daemon.rs:879-883`). `codex_driver` is set once, from the startup probe `codex_version()` (`commands/run.rs:226-263`).
- Had the feature been there: `chooseAgentRuntime` with `machineDefault: auto` and Claude usage `{five_hour, status: allowed, used_percent: null}` (`machine.agent_usage`) would **still** have picked Claude at 04:12 (`runtime.ts:165-172`: Codex only when a Claude window is ≥90% or `rejected`). The switch would then have come at step 3.

### 2. The usage_limited event and its alternatives → none
- Code: `daemon.rs:2423-2453` builds `alternatives` from `UsageTracker::alternatives(runtime, installed, now)` (`usage.rs:128`), where `installed(codex) = codex_driver.is_some()`. The generated wire type drops an empty list (`crates/conductor-protocol/src/generated.rs:7198`, `skip_serializing_if = "Vec::is_empty"`). The gateway only copies `alternatives` when present (`gateway/events.ts:42-52`).
- Evidence: both stored `agent.usage_limited` payloads are `{"message": "Claude usage limit reached (five_hour)", "runtime": "claude", "resets_at": "2026-12-18T04:50:00.000Z", "limit_type": "five_hour"}`. No `alternatives` key means the daemon offered none (ADR-0051: "absent ≡ none").
- Pin: `ticket.agent_runtime` is null for both tickets, so the gateway's pin rule (`gateway/index.ts:1132-1138`) didn't apply.

### 3. switchRuntime → not taken (expected: no alternative)
- Code: `shared/src/engine/apply.ts:1281-1317`. It needs an agent state, no gate step, an active agent on a machine, a state that isn't QA or triage, an alternative `≠ runtime`, and fewer than `RATE_LIMIT_SWITCHES_MAX` (2) switches this visit. It failed only on **`to === undefined`** (`:1292-1293`).
- **Restart eligibility otherwise: yes.** `planning` is an agent state, not QA or triage. Visit 1, and the `__rate_limit` counter was absent (`retry_counters = {}`). There was no gate step (`step` null), the session was `running` on Server, and there was no pin. With `alternatives: ["codex"]` both sessions would have restarted as fresh Codex planning conversations with a hand-off. `packages/orchestrator/test/engine/usage-limit.test.ts` reproduces exactly that.

### 4. Pause (expected, ADR-0050)
- Code: `apply.ts:946-962` `onUsageLimited` → `onPause` with `resume_at = resets_at + 60 s` (`pause.ts:73`).
- Evidence: `session.status → paused`. The card reason is "Claude usage limit reached (five_hour); resumes automatically at 2026-12-18T04:51:00.000Z". The `kill` outbox row went to Server at 04:12:50.

### 5. usage_limited_until (expected)
- Code: `engine/service.ts:274-283` marks the machine only when the event paused the session.
- Evidence: Server `usage_limited_until = 2026-12-18 04:51:00+00` (the MacBook is marked too, by this ticket's own planning session pausing there).

### 6. Claim while limited (expected for a non-Codex machine)
- Code: `gateway/claim.ts:101-113`: `usage_limited = usage_limited_until > now() AND NOT 'codex' = ANY(features)`.
- Evidence: MacBook `daemon.log:2862` `no work: usage_limited` right after this ticket's session paused (line 2861). That is only possible because its `features` lack `codex`.

### 7. Resume (expected)
- Code: the sweep fires `pause.elapsed` → `onResume` (`apply.ts:965-1043`), which queues the session with `USAGE_LIMIT_RESUME_TEXT` and the machine pin, and resumes the same conversation.
- Evidence: events 218546/218549 `pause.elapsed {resume_at: 04:51:00Z}` → queued → assigned to Server → `agent.claude_session_id` with the **same** ids (`bcc82458…`, `af9d950f…`). Both then made progress (ed42cc62 → implementing; 52c3760d → needs_input).

## Classification

| cause | kind | detail |
|---|---|---|
| Pause instead of switch, given no alternative | **Expected policy** (ADR-0050/0051) | Correct behaviour for a machine whose daemon doesn't run Codex. |
| Codex installed ~45 min after both daemons restarted on the Codex build | **Deployment / configuration** | Nothing told anyone to restart the daemon after installing Codex; no doc covers installing Codex for a daemon (`docs/setup/`, `deploy/` have no mention). |
| Codex probed once at startup, never again | **Code defect** | `codex_driver` is fixed for the process's life (`commands/run.rs:248`). The inventory re-probes and reports `codex 0.179.0` (`inventory/capabilities.rs:199`), so `machine_capability` and `machine.features` disagree indefinitely. |
| Probe failure is silent | **Code defect** | `run.rs:250` logs only on success. Nothing says "codex not found: Codex sessions disabled". |
| Server daemon stderr isn't kept | **Deployment / configuration** | Server's `~/.conductor/logs/daemon.log` was last written Dec 3. The systemd user unit has no persistent journal ("No journal files were found"). So Server's startup log for 0.0.1349 can't be read. |
| Usage-limit doesn't teach routing that Claude is limited | **Code gap** (not the cause here) | The tracker learns "rejected" only from `rate_limit_event` (`daemon.rs:2216`), not from `UsageLimited`, and `chooseAgentRuntime` ignores `machine.usage_limited_until`. Server's `agent_usage` still said Claude `allowed` after the limit. On a Codex machine every new conversation would still start on Claude, fail once, then switch. |

## Why no fresh Codex planning session was attempted

`switchRuntime` restarts a state on another runtime only when the daemon lists one in `usage_limited.alternatives`.
Server's daemon listed none, because its Codex driver was never enabled: Codex didn't exist when it started.
Every other eligibility condition held.

## Missing evidence

- **Server daemon's startup log for pid 3243038** (to show the absent `codex … found` line directly). It isn't retained (see above). It's inferred instead from `features` without `codex` + the process start time + the Codex install time. To keep it next time: give the unit `StandardError=append:%h/.conductor/logs/daemon.log`, or enable persistent journald for the user.
- Whether an older `codex` existed on PATH on the MacBook before 03:06 (`~/.codex/auth.json` dates from 16:36Z, so Codex was logged in earlier, perhaps via a different install). Either way the daemon didn't enable it at 02:24:44, and the reason can't be read because the probe logs nothing.

Reproduce the queries (read-only, on gradyserver, the `cdc` alias in [deploy-gradyserver](../setup/deploy-gradyserver.md)):

```sql
SELECT name, daemon_version, features, agent_runtime_default, agent_usage, agent_usage_at, usage_limited_until
  FROM machine WHERE name IN ('Server','Bens-MacBook-Air.local');
SELECT m.name, c.kind, c.version, c.updated_at FROM machine_capability c JOIN machine m ON m.id = c.machine_id
 WHERE c.kind IN ('codex','claude') AND m.name IN ('Server','Bens-MacBook-Air.local');
SELECT id, machine_id, agent_runtime, status, retry_counters FROM session
 WHERE id IN ('ed42cc62-0f0d-4191-9693-044854163dc9','52c3760d-f7eb-4530-8a69-0a8e98fa58be');
SELECT id, agent_runtime FROM ticket
 WHERE id IN ('5384a9b0-3f0b-4f42-bb18-bf872978b1cc','c9b7583d-7159-49b3-ae1a-90411d2d2779');
SELECT session_id, id, ts, type, payload FROM event
 WHERE session_id IN ('ed42cc62-0f0d-4191-9693-044854163dc9','52c3760d-f7eb-4530-8a69-0a8e98fa58be')
   AND type IN ('session.assigned','agent.claude_session_id','agent.usage_limited','conversation.reset','pause.elapsed')
 ORDER BY id;
SELECT session_id, created_at, kind, target, payload->>'agent_runtime' AS runtime FROM outbox
 WHERE session_id IN ('ed42cc62-0f0d-4191-9693-044854163dc9','52c3760d-f7eb-4530-8a69-0a8e98fa58be')
 ORDER BY id;
```

On a daemon machine: `ps -eo pid,lstart,args | grep 'conductor-daemon run'` (when it started),
`ls -la ~/.local/bin/codex` (when Codex appeared), `grep -n 'codex .* found' ~/.conductor/logs/daemon.log`.

## Smallest corrective action

1. **Ops, now:** restart the daemon on Server (`systemctl --user restart conductor-daemon`) and on the MacBook (its launchd service) so the startup probe sees Codex. Then confirm `machine.features` contains `codex` (the board's machine drawer shows Codex under agent runtimes) and the log has `codex 0.179.0 found: Codex sessions enabled`. Nothing else is needed for the next Claude limit to switch to Codex. This ticket didn't do it, because changing live routing was out of scope.
2. **Code, follow-ups** (proposed tickets):
   - Daemon: log a failed Codex probe, and when an inventory scan finds `codex` while `codex_driver` is None, enable it (or drain and restart through the update restart path) so it re-registers with the feature.
   - Routing: record a `UsageLimited` as Claude rejected in the usage tracker (or let `chooseAgentRuntime` read `machine.usage_limited_until`), so new conversations go straight to Codex while Claude is out.
   - Docs/ops: a setup section for enabling Codex on a daemon machine (install, `codex login` as the daemon's user, restart, verify), and persistent stderr for the Server unit.

## How to reproduce (tests)

`packages/orchestrator/test/engine/usage-limit.test.ts`, "agent.usage_limited with Codex available vs unavailable (ADR-0051)" (real EngineService and Postgres; `pnpm db:up`, then
`pnpm vitest run --project orchestrator test/engine/usage-limit.test.ts`):

- **Codex available**: machine `features = {codex}`, `usage_limited {runtime: claude, alternatives: [codex]}`. The session isn't paused, the Claude conversation is reset (`conversation.reset`, reason `rate_limited`), a new `start_session` goes to the machine with `agent_runtime: codex` and no resume id, `__agent_runtime_avoid = {claude, resets_at}`, and `usage_limited_until` stays null.
- **Codex unavailable**: `features = {}`, no `alternatives` (what Server sent). The session pauses with `resume_at = resets_at + 60 s`, keeps its Claude conversation, gets no new start, and the machine is marked `usage_limited_until`.
- **Codex machine, alternative gone** (`alternatives: []`): pauses too.

Daemon side, already covered: `crates/conductor-daemon/src/usage.rs` (`a_rejection_limits_the_runtime_until_it_resets`: not installed → no alternative).
