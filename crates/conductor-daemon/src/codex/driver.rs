//! ADR-0051: the Codex [`ClaudeDriver`]: one long-lived `codex app-server` child per session,
//! spoken to over stdio JSON-RPC (`codex::protocol`), with conductor's outcome tools on the same
//! daemon-hosted MCP server Claude uses (`claude::outcome_server`, passed in `thread/start`'s
//! `config.mcp_servers.conductor.url`).
//!
//! The driver contract maps as follows:
//! - start: `initialize` → `initialized` → `thread/start` (or `thread/resume` with the stored
//!   thread id) → `turn/start` with the prompt. The thread id is the session's conversation id:
//!   it is reported as `claude_session_id` (ADR-0051 keeps the name) and resumed later.
//! - `turn/completed` → `turn_end` (`success`, or an error subtype); a turn stopped by the usage
//!   limit first reports a rejected `rate_limit`.
//! - send_input / send_message: `turn/steer` while a turn runs, else a new `turn/start`.
//! - interrupt: `turn/interrupt`. end: close stdin (the server exits), kill after a grace.
//! - approvals: decided by `codex::policy`; one the policy can't decide is held as a conductor
//!   permission request (ADR-0023) and answered by `resolve_permission` / `deny_permission` or
//!   declined when it expires.
//! - spend: `thread/tokenUsage/updated` priced by `codex::pricing` (cumulative per thread).
//! - `max_turns` (tool calls in one turn) and `max_budget_usd` (estimated, this process): the turn
//!   is interrupted and ends as `error_max_turns` / `error_max_budget_usd`.
//!
//! Event delivery follows the CLI driver: events before the first listener are held and handed to
//! it, nothing after `exit`, listeners run under the delivery lock.

use std::collections::{HashMap, HashSet};
use std::process::ExitStatus;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use conductor_protocol::{DEFAULT_PERMISSION_TIMEOUT_MS, PermissionBehavior, PermissionScope};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::claude::cli_driver::{
    DEFAULT_END_GRACE, DEFAULT_KILL_GRACE, StateEnvFilter, agent_env, attach_handler,
    attach_target, memory_handler, memory_target, publish_handler, publish_target,
    run_gate_handler, set_branch_handler, take_utf8, trim_eol,
};
use crate::claude::driver::{
    ClaudeDriver, DriverError, DriverEvent, DriverListener, DriverSession, DriverStartOptions,
    ListenerId, Listeners, OutputStream, PermissionDecision, PermissionResolution, ToolPolicy,
    Usage,
};
use crate::claude::outcome_server::{
    OutcomeHandlers, OutcomeRegisterOptions, OutcomeRegistration, OutcomeServer, iso_string,
};
use crate::codex::policy::{
    Approval, SessionMode, decide_command, decide_file_change, session_mode,
};
use crate::codex::pricing::{cost_usd, price_for};
use crate::codex::protocol::{
    Incoming, ThreadConfig, error_response_line, initialize_params, is_tool_item, item_events,
    model_choice, notification_line, parse_line, rate_limit_event, request_line, response_line,
    thread_params, token_usage, turn_completed, user_input,
};
use crate::platform::kill_tree::{
    KillTarget, KillTreeHandle, KillTreeOptions, KilledExit, Signal, kill_tree, killed_exit,
};
use crate::platform::spawn::{CliChild, CliOptions, StdioKind, TreeHandle, exit_parts, spawn_cli};

/// After the child exits, how long to wait for its pipes to drain before `exit`.
const DRAIN: Duration = Duration::from_millis(2_000);

/// `CodexDriverOptions`.
#[derive(Clone)]
pub struct CodexDriverOptions {
    /// Path or name of the `codex` executable. Default: $CONDUCTOR_CODEX_BIN, else `codex`.
    pub codex_bin: Option<String>,
    pub outcome_server: Arc<OutcomeServer>,
    pub kill_grace: Option<Duration>,
    pub end_grace: Option<Duration>,
    /// Tests only: args before `app-server` (e.g. node + a fake script).
    pub prefix_args: Vec<String>,
    /// Tests only: extra state-env keys to pass through.
    pub extra_state_env: Option<StateEnvFilter>,
    /// How long a held approval waits for the board (default DEFAULT_PERMISSION_TIMEOUT_MS).
    pub permission_timeout: Option<Duration>,
    /// Reported in `initialize.clientInfo.version`.
    pub client_version: String,
}

impl CodexDriverOptions {
    pub fn new(outcome_server: Arc<OutcomeServer>) -> Self {
        CodexDriverOptions {
            codex_bin: None,
            outcome_server,
            kill_grace: None,
            end_grace: None,
            prefix_args: Vec::new(),
            extra_state_env: None,
            permission_timeout: None,
            client_version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }
}

/// What a request was for, so its response can be handled.
#[derive(Clone, Debug)]
enum Purpose {
    Initialize,
    ReviewConfig,
    Thread,
    TurnStart,
    /// The text, re-sent as a new turn if the steer is refused (the turn already ended).
    Steer(String),
    Other,
}

/// A held approval request.
struct HeldApproval {
    rpc_id: Value,
    timer: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct State {
    pending: Option<Vec<DriverEvent>>,
    /// The conversation id: the requested one until the server reports the thread's.
    id: String,
    exited: bool,
    child_gone: bool,
    kill_requested: bool,
    last_signal: Option<Signal>,
    exit_info: Option<KilledExit>,
    stdin: Option<mpsc::UnboundedSender<String>>,
    end_timer: Option<JoinHandle<()>>,
    escalation: Option<KillTreeHandle>,
    next_id: i64,
    requests: HashMap<i64, Purpose>,
    submission_error: Option<String>,
    thread_ready: bool,
    model: Option<String>,
    turn_id: Option<String>,
    turn_running: bool,
    /// A `turn/start` was sent and its turn hasn't started yet.
    turn_requested: bool,
    /// Inputs that arrived before the thread was ready or between turns.
    queued: Vec<String>,
    tool_calls: u32,
    /// Why conductor stopped the running turn (`error_max_turns`, `error_max_budget_usd`).
    stop_reason: Option<&'static str>,
    /// The estimated USD the thread had cost before this process (for `max_budget_usd`).
    baseline_usd: Option<f64>,
    /// The latest reset time of a refused usage window.
    limit_resets_at: Option<String>,
    approvals: HashMap<String, HeldApproval>,
    resolved: HashSet<String>,
}

struct Shared {
    listeners: Listeners,
    st: Mutex<State>,
    delivery: Mutex<()>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn deliver(&self, ev: DriverEvent, exit: bool) {
        let _order = self.delivery.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut st = self.lock();
            if st.exited {
                return;
            }
            if exit {
                st.exited = true;
            }
            if let Some(q) = st.pending.as_mut() {
                q.push(ev);
                return;
            }
        }
        self.listeners.emit(&ev);
    }

    fn emit(&self, ev: DriverEvent) {
        self.deliver(ev, false);
    }

    fn output(&self, stream: OutputStream, text: impl Into<String>) {
        self.emit(DriverEvent::Output {
            stream,
            text: text.into(),
        });
    }

    fn attach(&self, listener: DriverListener) -> ListenerId {
        if self.lock().pending.is_none() {
            return self.listeners.add(listener);
        }
        let _order = self.delivery.lock().unwrap_or_else(|e| e.into_inner());
        let (id, backlog) = {
            let mut st = self.lock();
            let backlog = st.pending.take().unwrap_or_default();
            (self.listeners.add(listener.clone()), backlog)
        };
        for ev in &backlog {
            listener(ev);
        }
        id
    }
}

/// What a session was started with.
struct SessionCfg {
    review: bool,
    thread: ThreadConfig,
    resume: Option<String>,
    effort: Option<&'static str>,
    prompt: String,
    policy: ToolPolicy,
    mode: SessionMode,
    max_turns: Option<u32>,
    max_budget_usd: Option<f64>,
    permission_timeout: Duration,
    client_version: String,
}

struct Inner {
    shared: Arc<Shared>,
    reg: OutcomeRegistration,
    tree: TreeHandle,
    bin: String,
    kill_grace: Duration,
    end_grace: Duration,
    cfg: SessionCfg,
}

impl Inner {
    fn st(&self) -> MutexGuard<'_, State> {
        self.shared.lock()
    }

    /// Write a line (false: stdin is closed).
    fn send(&self, line: String) -> bool {
        let tx = self.st().stdin.clone();
        tx.is_some_and(|tx| tx.send(line).is_ok())
    }

    fn request(&self, method: &str, params: Value, purpose: Purpose) {
        let line = {
            let mut st = self.st();
            st.next_id += 1;
            let id = st.next_id;
            st.requests.insert(id, purpose);
            request_line(id, method, params)
        };
        self.send(line);
    }

    /// A new turn with `text` (the effort and nothing else: the thread holds the rest).
    fn start_turn(&self, text: &str) {
        let thread = self.st().id.clone();
        {
            let mut st = self.st();
            st.turn_requested = true;
        }
        let mut params = json!({ "threadId": thread, "input": user_input(text) });
        if let Some(e) = self.cfg.effort {
            params["effort"] = json!(e);
        }
        self.request("turn/start", params, Purpose::TurnStart);
    }

    /// An input from the human (or the daemon's nudge): steer the running turn, start one, or
    /// queue it until the thread is ready.
    fn input(&self, text: &str) -> Result<(), DriverError> {
        enum Do {
            Queue,
            Steer(String, String),
            Start,
        }
        let action = {
            let mut st = self.st();
            if st.child_gone || st.stdin.is_none() {
                return Err(DriverError::Exited);
            }
            if !st.thread_ready || (st.turn_requested && st.turn_id.is_none()) {
                st.queued.push(text.to_string());
                Do::Queue
            } else if st.turn_running {
                match st.turn_id.clone() {
                    Some(t) => Do::Steer(st.id.clone(), t),
                    None => {
                        st.queued.push(text.to_string());
                        Do::Queue
                    }
                }
            } else {
                Do::Start
            }
        };
        match action {
            Do::Queue => {}
            Do::Steer(thread, turn) => self.request(
                "turn/steer",
                json!({ "threadId": thread, "input": user_input(text), "expectedTurnId": turn }),
                Purpose::Steer(text.to_string()),
            ),
            Do::Start => self.start_turn(text),
        }
        Ok(())
    }

    /// Start a turn with whatever was queued (joined), if anything was.
    fn flush_queued(&self) {
        let text = {
            let mut st = self.st();
            if st.queued.is_empty() || st.turn_running || st.turn_requested || !st.thread_ready {
                return;
            }
            std::mem::take(&mut st.queued).join("\n\n")
        };
        self.start_turn(&text);
    }

    fn interrupt_turn(&self) {
        let ids = {
            let st = self.st();
            st.turn_id.clone().map(|t| (st.id.clone(), t))
        };
        if let Some((thread, turn)) = ids {
            self.request(
                "turn/interrupt",
                json!({ "threadId": thread, "turnId": turn }),
                Purpose::Other,
            );
        }
    }

    /// Stop the turn for conductor's own reason (a limit); it ends as `reason`.
    fn stop_turn(&self, reason: &'static str, why: String) {
        {
            let mut st = self.st();
            if st.stop_reason.is_some() {
                return;
            }
            st.stop_reason = Some(reason);
        }
        self.shared.output(
            OutputStream::Debug,
            format!("conductor: {why}; stopping the turn"),
        );
        self.interrupt_turn();
    }

    fn review_failure(&self, kind: &str, message: &str) {
        let reason = message
            .split_whitespace()
            .map(|w| {
                if w.contains("://") || w.contains("/mcp/") {
                    "[redacted]"
                } else {
                    w
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        self.shared.emit(DriverEvent::ReviewFailure {
            kind: kind.into(),
            reason: reason.chars().take(512).collect(),
        });
    }

    fn sandbox_failed(&self, msg: &str) -> bool {
        if self.cfg.review
            && let Some(line) = msg.lines().find(|l| l.trim_start().starts_with("bwrap: "))
        {
            self.review_failure("sandbox", line);
            return true;
        }
        false
    }

    /// A startup step failed: say so and stop the process (its exit fails the state).
    fn fail(&self, what: &str, msg: &str) {
        self.sandbox_failed(msg);
        self.shared.output(
            OutputStream::Stderr,
            format!("conductor: codex {what} failed: {msg}\n"),
        );
        self.kill(None);
    }

    fn on_line(self: &Arc<Self>, line: &str) {
        let Some(msg) = parse_line(line) else {
            if !line.trim().is_empty() {
                self.shared.output(OutputStream::Debug, line.to_string());
            }
            return;
        };
        match msg {
            Incoming::Response { id, result } => {
                let purpose = self.st().requests.remove(&id);
                if let Some(p) = purpose {
                    self.on_response(p, result);
                }
            }
            Incoming::Request { id, method, params } => self.on_request(id, &method, &params),
            Incoming::Notification { method, params } => self.on_notification(&method, &params),
        }
    }

    fn on_response(&self, purpose: Purpose, result: Result<Value, String>) {
        match (purpose, result) {
            (Purpose::Initialize, Ok(_)) => {
                self.send(notification_line("initialized"));
                if self.cfg.review {
                    self.request(
                        "config/read",
                        json!({"cwd":self.cfg.thread.cwd}),
                        Purpose::ReviewConfig,
                    );
                    return;
                }
                let (method, resume) = match &self.cfg.resume {
                    Some(id) => ("thread/resume", Some(id.as_str())),
                    None => ("thread/start", None),
                };
                self.request(
                    method,
                    thread_params(&self.cfg.thread, resume),
                    Purpose::Thread,
                );
            }
            (Purpose::ReviewConfig, Ok(r)) => {
                let Some(config) = r.get("config") else {
                    return self.fail("config/read", "missing config");
                };
                let mut p = thread_params(&self.cfg.thread, None);
                let c = &mut p["config"];
                // Codex merges server tables with user/project configuration.
                if let Some(servers) = config["mcp_servers"].as_object() {
                    for name in servers.keys() {
                        if name != "conductor" {
                            c["mcp_servers"][name] = json!({"enabled":false});
                        }
                    }
                }
                c["mcp_servers"]["conductor"] = json!({
                    "url": self.cfg.thread.mcp_url,
                    "enabled": true,
                    "enabled_tools": ["complete_state"],
                    "tools": {"complete_state": {"approval_mode": "approve"}}
                });
                c["features"] = json!({"apps":false,"plugins":false,"multi_agent":false});
                c["web_search"] = json!("disabled");
                self.request("thread/start", p, Purpose::Thread);
            }
            (Purpose::ReviewConfig, Err(e)) => self.fail("config/read", &e),
            (Purpose::Initialize, Err(e)) => self.fail("initialize", &e),
            (Purpose::Thread, Ok(r)) => {
                let Some(id) = r.pointer("/thread/id").and_then(Value::as_str) else {
                    return self.fail("thread/start", "no thread id in the response");
                };
                {
                    let mut st = self.st();
                    st.id = id.to_string();
                    st.thread_ready = true;
                    st.model = r.get("model").and_then(Value::as_str).map(String::from);
                }
                if let Some(m) = r.get("model").and_then(Value::as_str) {
                    let (_, known) = price_for(Some(m));
                    let note = if known {
                        ""
                    } else {
                        " (no price for it: spend is estimated high)"
                    };
                    self.shared
                        .output(OutputStream::Debug, format!("codex model {m}{note}"));
                }
                self.shared
                    .emit(DriverEvent::ClaudeSessionId { id: id.to_string() });
                let mut prompt = self.cfg.prompt.clone();
                if self.cfg.review {
                    prompt.push_str("\nInspect the local commit in this worktree with read-only git commands. It may be unpushed. Submit the verdict through conductor complete_state.");
                }
                self.start_turn(&prompt);
            }
            (Purpose::Thread, Err(e)) => {
                let what = if self.cfg.resume.is_some() {
                    "thread/resume"
                } else {
                    "thread/start"
                };
                self.fail(what, &e);
            }
            (Purpose::TurnStart, Ok(r)) => {
                let mut st = self.st();
                if st.turn_id.is_none() {
                    st.turn_id = r
                        .pointer("/turn/id")
                        .and_then(Value::as_str)
                        .map(String::from);
                }
            }
            (Purpose::TurnStart, Err(e)) => {
                self.sandbox_failed(&e);
                let limited = e.to_ascii_lowercase().contains("usage limit");
                let resets = {
                    let mut st = self.st();
                    st.turn_requested = false;
                    st.limit_resets_at.clone()
                };
                self.shared.output(
                    OutputStream::Stderr,
                    format!("conductor: codex turn/start failed: {e}\n"),
                );
                if limited {
                    self.emit_usage_limited(resets, e.clone());
                }
                self.shared.emit(DriverEvent::TurnEnd {
                    is_error: true,
                    subtype: "error_during_execution".into(),
                    permission_denials: 0,
                });
            }
            (Purpose::Steer(text), Err(_)) => {
                // The turn ended before the steer landed: run it as the next turn.
                self.st().queued.push(text);
                self.flush_queued();
            }
            _ => {}
        }
    }

    /// ADR-0050/0051: the turn failed on Codex's usage limit: the usage report says it is refused
    /// now, then `UsageLimited` (before the turn's `TurnEnd`), as the Claude parser does.
    fn emit_usage_limited(&self, resets_at: Option<String>, message: String) {
        self.shared.emit(DriverEvent::RateLimit {
            windows: Vec::new(),
            rejected: true,
            resets_at: resets_at.clone(),
        });
        let resets_at_s = resets_at
            .as_deref()
            .and_then(crate::usage::parse_iso)
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|d| i64::try_from(d.as_secs()).ok());
        self.shared.emit(DriverEvent::UsageLimited {
            resets_at_s,
            limit_type: None,
            message: message.chars().take(1000).collect(),
        });
    }

    fn on_notification(&self, method: &str, params: &Value) {
        match method {
            "turn/started" => {
                let mut st = self.st();
                st.turn_running = true;
                st.turn_requested = false;
                st.turn_id = params
                    .pointer("/turn/id")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or(st.turn_id.take());
                st.tool_calls = 0;
                st.stop_reason = None;
            }
            "turn/completed" => {
                let ended = turn_completed(params);
                let (stop, resets) = {
                    let mut st = self.st();
                    st.turn_running = false;
                    st.turn_requested = false;
                    st.turn_id = None;
                    (st.stop_reason.take(), st.limit_resets_at.clone())
                };
                if let Some(e) = &ended.error {
                    self.sandbox_failed(e);
                    self.shared
                        .output(OutputStream::Stderr, format!("codex: {e}\n"));
                }
                let rejection = self.st().submission_error.take();
                if let Some(reason) = rejection {
                    self.review_failure("submission", &reason);
                }
                if ended.usage_limit {
                    let msg = ended
                        .error
                        .clone()
                        .unwrap_or_else(|| "usage limit reached".into());
                    self.emit_usage_limited(resets, msg);
                }
                let (is_error, subtype) = match (stop, ended.status.as_str()) {
                    (Some(r), _) => (true, r.to_string()),
                    (None, "completed") => (false, "success".to_string()),
                    _ => (true, "error_during_execution".to_string()),
                };
                self.shared.emit(DriverEvent::TurnEnd {
                    is_error,
                    subtype,
                    permission_denials: 0,
                });
                self.flush_queued();
            }
            "item/started" | "item/completed" => {
                let Some(item) = params.get("item") else {
                    return;
                };
                let started = method == "item/started";
                if self.cfg.review && !started {
                    if item["type"] == "commandExecution"
                        && (item["status"] == "failed"
                            || item["exitCode"].as_i64().is_some_and(|n| n != 0))
                        && self
                            .sandbox_failed(item["aggregatedOutput"].as_str().unwrap_or_default())
                    {
                        self.kill(None);
                        return;
                    }
                    if let Some(reason) = submission_error(item) {
                        self.st().submission_error = Some(reason.to_owned());
                    }
                }
                for ev in item_events(item, started) {
                    self.shared.emit(ev);
                }
                if !started && is_tool_item(item) {
                    let n = {
                        let mut st = self.st();
                        st.tool_calls += 1;
                        st.tool_calls
                    };
                    if let Some(max) = self.cfg.max_turns
                        && n > max
                    {
                        self.stop_turn(
                            "error_max_turns",
                            format!("the turn made {n} tool calls, over max_turns {max}"),
                        );
                    }
                }
            }
            "thread/tokenUsage/updated" => {
                let Some((total, last)) = token_usage(params) else {
                    return;
                };
                let (price, baseline) = {
                    let mut st = self.st();
                    let (price, _) = price_for(st.model.as_deref());
                    let base = *st.baseline_usd.get_or_insert_with(|| {
                        (cost_usd(price, total) - cost_usd(price, last)).max(0.0)
                    });
                    (price, base)
                };
                let total_usd = cost_usd(price, total);
                self.shared.emit(DriverEvent::Spend {
                    total_usd,
                    usage: Usage {
                        input_tokens: total.input.saturating_sub(total.cached_input),
                        output_tokens: total.output,
                        cache_read_tokens: total.cached_input,
                        cache_creation_tokens: 0,
                    },
                });
                if let Some(max) = self.cfg.max_budget_usd
                    && total_usd - baseline > max
                {
                    self.stop_turn(
                        "error_max_budget_usd",
                        format!(
                            "estimated spend ${:.2} is over the budget ${max:.2}",
                            total_usd - baseline
                        ),
                    );
                }
            }
            "account/rateLimits/updated" => {
                if let Some(ev) = rate_limit_event(params) {
                    if let DriverEvent::RateLimit {
                        rejected: true,
                        resets_at: Some(r),
                        ..
                    } = &ev
                    {
                        self.st().limit_resets_at = Some(r.clone());
                    }
                    self.shared.emit(ev);
                }
            }
            "error" => {
                let msg = params
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("error");
                self.shared
                    .output(OutputStream::Stderr, format!("codex: {msg}\n"));
            }
            _ => {}
        }
    }

    fn on_request(self: &Arc<Self>, id: Value, method: &str, params: &Value) {
        let mode = self.cfg.mode;
        let (tool, approval, input) = match method {
            "item/commandExecution/requestApproval" | "execCommandApproval" => {
                let command = match params.get("command") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Array(a)) => a
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" "),
                    _ => String::new(),
                };
                let approval = decide_command(&self.cfg.policy, mode, &command);
                let input = json!({
                    "command": command,
                    "cwd": params.get("cwd").cloned().unwrap_or(Value::Null),
                    "reason": params.get("reason").cloned().unwrap_or(Value::Null),
                });
                ("Bash", approval, input)
            }
            "item/fileChange/requestApproval" | "applyPatchApproval" => {
                let grant = params.get("grantRoot").and_then(Value::as_str);
                let approval = decide_file_change(&self.cfg.policy, mode, grant);
                let input = json!({
                    "grant_root": grant,
                    "reason": params.get("reason").cloned().unwrap_or(Value::Null),
                });
                ("Edit", approval, input)
            }
            "mcpServer/elicitation/request" => {
                // Conductor's own tools never need a human's consent; other servers' prompts
                // can't reach one, so they are declined.
                let ours = !self.cfg.review
                    && params.get("serverName").and_then(Value::as_str) == Some("conductor");
                let action = if ours { "accept" } else { "decline" };
                self.send(response_line(
                    &id,
                    json!({ "action": action, "content": if ours { json!({}) } else { Value::Null }, "_meta": null }),
                ));
                return;
            }
            _ => {
                self.shared.output(
                    OutputStream::Debug,
                    format!("conductor: declined codex request {method} (not supported)"),
                );
                self.send(error_response_line(
                    &id,
                    -32601,
                    "not supported by conductor",
                ));
                return;
            }
        };
        match approval {
            Approval::Accept => {
                self.send(response_line(&id, json!({ "decision": "accept" })));
            }
            Approval::Decline(why) => {
                self.shared.output(
                    OutputStream::Debug,
                    format!("conductor: declined {tool} {input}: {why}"),
                );
                self.send(response_line(&id, json!({ "decision": "decline" })));
            }
            Approval::Ask => self.hold(id, tool, input, params),
        }
    }

    /// ADR-0023: hold the request for a human, declining it when it expires.
    fn hold(self: &Arc<Self>, rpc_id: Value, tool: &str, input: Value, params: &Value) {
        let request_id = uuid::Uuid::new_v4().to_string();
        let expires_at = iso_string(SystemTime::now() + self.cfg.permission_timeout);
        let timer = {
            let inner = self.clone();
            let rid = request_id.clone();
            let timeout = self.cfg.permission_timeout;
            tokio::spawn(async move {
                tokio::time::sleep(timeout).await;
                inner.deny(&rid, "the permission request expired");
            })
        };
        self.st().approvals.insert(
            request_id.clone(),
            HeldApproval {
                rpc_id,
                timer: Some(timer),
            },
        );
        let JsonObj(input) = JsonObj::from(input);
        self.shared.emit(DriverEvent::PermissionRequest {
            request_id,
            tool: tool.to_string(),
            input: conductor_protocol::JsonObject(input),
            suggestions: None,
            tool_use_id: params
                .get("itemId")
                .and_then(Value::as_str)
                .map(String::from),
            expires_at,
        });
    }

    fn take_approval(&self, request_id: &str) -> Option<HeldApproval> {
        let mut st = self.st();
        let held = st.approvals.remove(request_id)?;
        st.resolved.insert(request_id.to_string());
        Some(held)
    }

    fn deny(&self, request_id: &str, why: &str) -> bool {
        let Some(held) = self.take_approval(request_id) else {
            return false;
        };
        if let Some(t) = held.timer {
            t.abort();
        }
        self.shared.output(
            OutputStream::Debug,
            format!("conductor: permission request {request_id} declined: {why}"),
        );
        self.send(response_line(
            &held.rpc_id,
            json!({ "decision": "decline" }),
        ));
        true
    }

    fn kill(&self, grace: Option<Duration>) {
        {
            let mut st = self.st();
            if st.child_gone || st.kill_requested {
                return;
            }
            st.kill_requested = true;
            st.last_signal = Some(Signal::Term);
        }
        let h = kill_tree(
            KillTarget::Child(&self.tree),
            KillTreeOptions {
                signal: Some(Signal::Term),
                grace: Some(grace.unwrap_or(self.kill_grace)),
            },
        )
        .ok();
        let mut st = self.st();
        if let Some(h) = h {
            if st.child_gone {
                h.cancel();
            } else {
                st.escalation = Some(h);
            }
        }
    }

    fn on_child_gone(&self, status: Option<&ExitStatus>) {
        let (code, signal) = status.map(exit_parts).unwrap_or((None, None));
        let (killed, held) = {
            let mut st = self.st();
            if st.child_gone {
                return;
            }
            st.child_gone = true;
            let sent = if st.kill_requested {
                st.last_signal
            } else {
                None
            };
            st.exit_info = Some(killed_exit(code, signal.as_deref(), sent));
            if let Some(t) = st.end_timer.take() {
                t.abort();
            }
            if let Some(h) = st.escalation.take() {
                h.cancel();
            }
            st.stdin = None;
            let held: Vec<HeldApproval> = st.approvals.drain().map(|(_, h)| h).collect();
            (st.kill_requested, held)
        };
        for h in held {
            if let Some(t) = h.timer {
                t.abort();
            }
        }
        self.reg.unregister();
        if killed {
            self.st().last_signal = Some(Signal::Kill);
            let _ = kill_tree(
                KillTarget::Child(&self.tree),
                KillTreeOptions {
                    signal: Some(Signal::Kill),
                    grace: None,
                },
            );
        }
    }

    fn finish(&self) {
        // A server may exit before sending turn/completed.
        let rejection = self.st().submission_error.take();
        if let Some(reason) = rejection {
            self.review_failure("submission", &reason);
        }
        let Some(info) = self.st().exit_info.clone() else {
            return;
        };
        self.shared.deliver(
            DriverEvent::Exit {
                code: info.code,
                signal: info.signal,
            },
            true,
        );
    }
}

/// A JSON object from a value (non-objects become `{value}`).
struct JsonObj(serde_json::Map<String, Value>);

impl From<Value> for JsonObj {
    fn from(v: Value) -> Self {
        match v {
            Value::Object(m) => JsonObj(m),
            other => {
                let mut m = serde_json::Map::new();
                m.insert("value".into(), other);
                JsonObj(m)
            }
        }
    }
}

/// A [`DriverSession`] on a `codex app-server` process.
pub struct CodexDriverSession {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for CodexDriverSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "CodexDriverSession({}, {})",
            self.inner.bin,
            self.inner.st().id
        )
    }
}

impl DriverSession for CodexDriverSession {
    fn claude_session_id(&self) -> String {
        self.inner.st().id.clone()
    }

    fn pid(&self) -> Option<u32> {
        self.inner.tree.pid()
    }

    fn on(&self, listener: DriverListener) -> ListenerId {
        self.inner.shared.attach(listener)
    }

    fn off(&self, id: ListenerId) {
        self.inner.shared.listeners.remove(id);
    }

    fn send_input(&self, text: &str) -> Result<(), DriverError> {
        self.inner.input(text)?;
        self.inner.reg.answered();
        Ok(())
    }

    fn send_message(&self, text: &str) -> Result<(), DriverError> {
        self.inner.input(text)
    }

    fn interrupt(&self) -> Result<(), DriverError> {
        if self.inner.st().child_gone {
            return Err(DriverError::Exited);
        }
        self.inner.interrupt_turn();
        Ok(())
    }

    fn resolve_permission(
        &self,
        request_id: &str,
        decision: PermissionDecision,
    ) -> PermissionResolution {
        let Some(held) = self.inner.take_approval(request_id) else {
            return if self.inner.st().resolved.contains(request_id) {
                PermissionResolution::Duplicate
            } else {
                PermissionResolution::Unknown
            };
        };
        if let Some(t) = held.timer {
            t.abort();
        }
        let answer = match (decision.behavior, decision.scope) {
            (PermissionBehavior::Allow, PermissionScope::Always) => "acceptForSession",
            (PermissionBehavior::Allow, _) => "accept",
            _ => "decline",
        };
        self.inner
            .send(response_line(&held.rpc_id, json!({ "decision": answer })));
        PermissionResolution::Resolved
    }

    fn deny_permission(&self, request_id: &str, message: &str) -> bool {
        self.inner.deny(request_id, message)
    }

    fn end(&self) {
        let mut st = self.inner.st();
        if st.child_gone {
            return;
        }
        st.stdin = None; // the writer drains its queue and closes stdin: the server exits
        if st.end_timer.is_none() {
            let inner = self.inner.clone();
            let grace = self.inner.end_grace;
            st.end_timer = Some(tokio::spawn(async move {
                tokio::time::sleep(grace).await;
                inner.kill(None);
            }));
        }
    }

    fn kill(&self, grace: Option<Duration>) {
        self.inner.kill(grace);
    }
}

/// `CodexDriver`.
pub struct CodexDriver {
    bin: String,
    server: Arc<OutcomeServer>,
    kill_grace: Duration,
    end_grace: Duration,
    prefix_args: Vec<String>,
    extra_state_env: Option<StateEnvFilter>,
    permission_timeout: Duration,
    client_version: String,
}

pub fn create_codex_driver(opts: CodexDriverOptions) -> CodexDriver {
    CodexDriver {
        bin: opts
            .codex_bin
            .unwrap_or_else(crate::codex::default_codex_bin),
        server: opts.outcome_server,
        kill_grace: opts.kill_grace.unwrap_or(DEFAULT_KILL_GRACE),
        end_grace: opts.end_grace.unwrap_or(DEFAULT_END_GRACE),
        prefix_args: opts.prefix_args,
        extra_state_env: opts.extra_state_env,
        permission_timeout: opts
            .permission_timeout
            .unwrap_or(Duration::from_millis(DEFAULT_PERMISSION_TIMEOUT_MS)),
        client_version: opts.client_version,
    }
}

impl CodexDriver {
    /// The executable this driver runs.
    pub fn bin(&self) -> &str {
        &self.bin
    }

    /// `start`, with the concrete session type. Needs a tokio runtime.
    pub fn start_codex(
        &self,
        opts: DriverStartOptions,
    ) -> Result<Arc<CodexDriverSession>, DriverError> {
        let shared = Arc::new(Shared {
            listeners: Listeners::default(),
            delivery: Mutex::new(()),
            st: Mutex::new(State {
                pending: Some(Vec::new()),
                id: opts.claude_session_id.clone(),
                ..State::default()
            }),
        });
        let reg = self.server.register(
            handlers(&shared, &opts),
            OutcomeRegisterOptions {
                transitions: opts.transitions.clone(),
                verdict_only: opts.review,
            },
        );
        let mode = session_mode(opts.review, opts.dont_ask, opts.skip_permissions);
        let (model, effort) = model_choice(opts.model.as_deref());
        let cfg = SessionCfg {
            review: opts.review,
            thread: ThreadConfig {
                cwd: opts.cwd.to_string_lossy().into_owned(),
                model,
                sandbox: mode.sandbox,
                approval_policy: mode.approval_policy,
                mcp_url: reg.url().to_string(),
                developer_instructions: opts.append_system_prompt.clone(),
            },
            resume: opts.resume.then(|| opts.claude_session_id.clone()),
            effort,
            prompt: opts.prompt.clone(),
            policy: opts.tools.clone(),
            mode,
            max_turns: opts.max_turns,
            max_budget_usd: opts.max_budget_usd,
            permission_timeout: self.permission_timeout,
            client_version: self.client_version.clone(),
        };
        let (env, dropped) = agent_env(&opts.env, self.extra_state_env.as_ref(), true);
        let mut args = self.prefix_args.clone();
        args.push("app-server".into());
        let spawned = spawn_cli(
            &self.bin,
            &args,
            CliOptions {
                cwd: Some(opts.cwd.clone()),
                env: Some(env),
                detached: true,
                stdin: Some(StdioKind::Piped),
                stdout: Some(StdioKind::Piped),
                stderr: Some(StdioKind::Piped),
                timeout: None,
            },
        );
        let mut notes = vec![format!(
            "codex: sandbox {}, approvals {}{}",
            mode.sandbox,
            mode.approval_policy,
            if mode.auto_accept {
                " (skip permissions: accepted unless a deny rule matches)"
            } else {
                ""
            }
        )];
        if !dropped.is_empty() {
            notes.push(format!(
                "state env not passed to the agent: {}",
                dropped.join(", ")
            ));
        }
        let make = |tree: TreeHandle, cfg: SessionCfg| {
            Arc::new(Inner {
                shared: shared.clone(),
                reg: reg.clone(),
                tree,
                bin: self.bin.clone(),
                kill_grace: self.kill_grace,
                end_grace: self.end_grace,
                cfg,
            })
        };
        let inner = match spawned {
            Err(e) => {
                let inner = make(TreeHandle::never_spawned(), cfg);
                let task = inner.clone();
                let msg = e.to_string();
                tokio::spawn(async move {
                    task.shared.output(
                        OutputStream::Stderr,
                        format!("conductor: codex process error: {msg}\n"),
                    );
                    task.on_child_gone(None);
                    task.finish();
                });
                inner
            }
            Ok(mut child) => {
                let inner = make(child.tree.clone(), cfg);
                let stdin = child.child.stdin.take();
                let stdout: Stream = match child.child.stdout.take() {
                    Some(s) => Box::new(s),
                    None => Box::new(tokio::io::empty()),
                };
                let stderr: Stream = match child.child.stderr.take() {
                    Some(s) => Box::new(s),
                    None => Box::new(tokio::io::empty()),
                };
                let (tx, rx) = mpsc::unbounded_channel();
                shared.lock().stdin = Some(tx);
                if let Some(stdin) = stdin {
                    tokio::spawn(write_stdin(stdin, rx, shared.clone()));
                }
                let version = inner.cfg.client_version.clone();
                inner.request(
                    "initialize",
                    initialize_params(&version),
                    Purpose::Initialize,
                );
                tokio::spawn(run(inner.clone(), child, stdout, stderr, notes));
                inner
            }
        };
        Ok(Arc::new(CodexDriverSession { inner }))
    }
}

impl ClaudeDriver for CodexDriver {
    fn start(&self, opts: DriverStartOptions) -> Result<Arc<dyn DriverSession>, DriverError> {
        Ok(self.start_codex(opts)?)
    }
}

/// The outcome server's handlers: like the CLI driver's, without the permission prompt tool
/// (Codex asks through its own approval requests).
fn handlers(shared: &Arc<Shared>, opts: &DriverStartOptions) -> OutcomeHandlers {
    let (a, c) = (shared.clone(), shared.clone());
    OutcomeHandlers {
        on_ask_user: Arc::new(move |question, options, proposed_checks| {
            a.emit(DriverEvent::AskUser {
                question,
                options,
                proposed_checks,
            })
        }),
        on_complete_state: Arc::new(move |result, meta| {
            c.emit(DriverEvent::CompleteState {
                result,
                transition: meta.transition,
                reason: meta.reason,
            });
        }),
        on_permission_request: None,
        on_attach_file: attach_target(opts).map(attach_handler),
        on_publish_page: publish_target(opts).map(publish_handler),
        on_save_memory: memory_target(opts).map(memory_handler),
        on_run_gate: run_gate_handler(opts),
        on_set_branch: set_branch_handler(opts),
    }
}

fn submission_error(item: &Value) -> Option<&str> {
    if item["type"] != "mcpToolCall"
        || item["server"] != "conductor"
        || item["tool"] != "complete_state"
    {
        return None;
    }
    let text = item
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let message = item["error"]["message"]
        .as_str()
        .or(item["error"].as_str())
        .filter(|s| !s.trim().is_empty());
    if message.is_some() {
        return message;
    }
    if item["status"] == "failed"
        || item["result"]["isError"] == true
        || text.starts_with("Not recorded:")
        || text.starts_with("Input validation error:")
    {
        return Some(if text.trim().is_empty() {
            "Codex reported a failed tool call"
        } else {
            text
        });
    }
    None
}

async fn write_stdin(
    mut stdin: ChildStdin,
    mut rx: mpsc::UnboundedReceiver<String>,
    shared: Arc<Shared>,
) {
    while let Some(line) = rx.recv().await {
        let r = async {
            stdin.write_all(line.as_bytes()).await?;
            stdin.flush().await
        }
        .await;
        if let Err(e) = r {
            shared.output(OutputStream::Debug, format!("conductor: stdin error: {e}"));
            return;
        }
    }
}

type Stream = Box<dyn AsyncRead + Send + Unpin>;

async fn run(
    inner: Arc<Inner>,
    mut child: CliChild,
    stdout: Stream,
    stderr: Stream,
    notes: Vec<String>,
) {
    for note in notes {
        inner
            .shared
            .output(OutputStream::Debug, format!("conductor: {note}"));
    }
    let mut stdout = BufReader::new(stdout);
    let mut stderr = stderr;
    let mut line: Vec<u8> = Vec::new();
    let mut err_buf = vec![0u8; 8192];
    let mut carry: Vec<u8> = Vec::new();
    let (mut out_open, mut err_open) = (true, true);
    let mut drain_until: Option<tokio::time::Instant> = None;
    loop {
        if drain_until.is_some() && !out_open && !err_open {
            break;
        }
        tokio::select! {
            r = stdout.read_until(b'\n', &mut line), if out_open => {
                match r {
                    Ok(0) | Err(_) => {
                        out_open = false;
                        if !line.is_empty() {
                            inner.on_line(trim_eol(&String::from_utf8_lossy(&line)));
                            line.clear();
                        }
                    }
                    Ok(_) => {
                        if line.ends_with(b"\n") {
                            inner.on_line(trim_eol(&String::from_utf8_lossy(&line)));
                            line.clear();
                        }
                    }
                }
            }
            r = stderr.read(&mut err_buf), if err_open => {
                match r {
                    Ok(0) | Err(_) => {
                        err_open = false;
                        if !carry.is_empty() {
                            let text = take_utf8(&mut carry, true);
                            inner.shared.output(OutputStream::Stderr, text);
                        }
                    }
                    Ok(n) => {
                        carry.extend_from_slice(&err_buf[..n]);
                        let text = take_utf8(&mut carry, false);
                        if !text.is_empty() {
                            inner.shared.output(OutputStream::Stderr, text);
                        }
                    }
                }
            }
            status = child.wait(), if drain_until.is_none() => {
                inner.on_child_gone(status.as_ref().ok());
                drain_until = Some(tokio::time::Instant::now() + DRAIN);
            }
            () = tokio::time::sleep_until(drain_until.unwrap_or_else(tokio::time::Instant::now)), if drain_until.is_some() => {
                break;
            }
        }
    }
    inner.finish();
}

#[cfg(test)]
mod tests;
