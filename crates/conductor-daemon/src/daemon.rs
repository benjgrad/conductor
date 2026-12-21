//! Port of `packages/daemon/src/daemon.ts` (MR-T12): the daemon core (M1-T05; 03 §Daemon ↔
//! orchestrator, 07, 10-contracts, ADR-0005).
//!
//! One outbound WS. On every (re)connect: `register` → wait for `registered` → replay buffered
//! durable messages after `registered.last_seq` → heartbeat, inventory (M2-T10), repo_inventory,
//! request_work. Commands (`start_session`, `run_cmd`, `run_action`, `send_input`,
//! `send_message`, `kill`, `permission_decision`) are deduped on command_id (persisted with the
//! ack they got, so a re-sent command is re-acked, never re-run). The Claude driver (ADR-0005)
//! and the command runner are injected.
//!
//! **Concurrency.** The TS class relies on the event loop for mutual exclusion; here one
//! `std::sync::Mutex<State>` plays that part. Every entry point (a WS frame, a driver event, a
//! timer, the end of an async step) locks it for one synchronous section, exactly where the TS
//! code runs without an `await`. The lock is never held across an `.await`. Lock order: state,
//! then the store (the workspace locks the store alone, from async tasks only). Driver listeners
//! never lock it: they queue each process's events for one task that handles them in order.
//!
//! **ADR-0033 P2 (FR-4, Rust only).** `register.features` advertises `assistant_job`. An
//! `assistant_job` is deduped like a command, admitted to the light slot (or refused
//! `light_slot_busy`), run by [`AssistantJobRunner`], and its `assistant_result` is a durable
//! machine-level message (buffered, sequenced and replayed like a session_event). A job never
//! counts toward `max_sessions` or `free_slots`.
//!
//! No OS `cfg` here (tests/seam.rs).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::attachments;
use crate::cleanup::{PassCtx, ServerStatus, StatusSource, run_pass};
use conductor_protocol::CleanupTrigger;
use conductor_protocol::StartSessionPayloadAttachmentsItem as AttachmentRef;
use conductor_protocol::tool_policy::{forces_dont_ask, resolve_tool_policy};
use conductor_protocol::{
    AssistantJobPayload, DAEMON_AUTH_HEADER, DAEMON_FEATURE_AGENT_ATTACHMENTS,
    DAEMON_FEATURE_ASSISTANT_JOB, DAEMON_FEATURE_CODEX, DAEMON_FEATURE_MEMORY,
    DAEMON_FEATURE_MESSAGE_ATTACHMENTS, DAEMON_FEATURE_PAGES, DAEMON_FEATURE_PERMISSION_MODE,
    DAEMON_FEATURE_RUN_GATE, DAEMON_FEATURE_TICKET_ATTACHMENTS, DAEMON_FEATURE_TRIAGE,
    DaemonToOrchestrator, EvaluateConditionsArgs, KillPayload, NO_CONVERSATION_REASON,
    NO_OUTCOME_OUTPUT_CHARS, OrchestratorToDaemon, PROTOCOL_VERSION, PermissionDecisionPayload,
    RunActionPayload, RunActionPayloadAction, RunCmdPayload, STDERR_TAIL_CHARS, STDERR_TAIL_LINES,
    SendInputPayload, SendMessagePayload, SessionEventPayload, StartSessionPayload,
    TranscriptPayload, WorktreeStatusPayloadSessionsItem, auth::daemon_auth_header_value,
};

/// 06 §Attachments (chat): a message's attachment refs as the ones a start carries (the same
/// shape, a different generated type); one that doesn't convert is dropped.
fn message_refs<T: serde::Serialize>(items: &[T]) -> Vec<AttachmentRef> {
    items
        .iter()
        .filter_map(|a| serde_json::to_value(a).ok())
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect()
}
use futures_util::FutureExt;
use serde_json::{Value, json};
use tokio::task::AbortHandle;
use uuid::Uuid;

use crate::actions::checkout::{
    BaseCheckoutInput, BaseProbeNext, FreshCheckout, FreshCheckoutInput, ProbeSetupInput,
    SetupOnBase, changed_since_base, detect_setup, fetch_budget, fresh_checkout, managed_command,
    missing_manager, no_commits_ahead, prepare_base_probe, remove_checkout, skip_reason,
    sweep_private,
};
use crate::actions::condition_cmd::{CmdContext, CmdExec, CmdExecResult};
use crate::actions::conditions::{EvaluateConditionsInput, evaluate_conditions};
use crate::actions::open_pr::{
    GhCommand, OpenPrInput, OpenPrResult, check_clean, open_pr, resolve_head,
};
use crate::actions::worktree_setup::{
    self as wsetup, COREPACK_ENV, Plan as SetupPlan, WORKTREE_SETUP_TIMEOUT,
};
use crate::claude::driver::{
    AgentRuntime, ClaudeDriver, DriverEvent, DriverSession, DriverStartOptions, ListenerId,
    OutputStream, PermissionDecision, PermissionResolution, SKIP_PERMISSION_MODE,
};
use crate::claude::oneshot::{
    AssistantJobRunner, AssistantJobRunnerOptions, read_session_transcript,
};
use crate::claude::outcome_server::{PERMISSION_SHUTDOWN, PERMISSION_UNSUPPORTED_SERVER};
use crate::claude::transcript::{
    find_transcript, has_transcript_in_cwd, read_transcript_tail, transcript_chunks,
};
use crate::commands::runner::{
    CancelToken, CommandOutputChunk, CommandResult, CommandRunner, RunCommandOptions, RunError,
};
use crate::config::{DaemonConfig, machine_facts};
use crate::inventory::cache::{self as inventory_cache, PersistedInventory, ScanCache};
use crate::inventory::report::{
    InventoryReporter, InventoryScan, ONCE_LOG_CAP, RESCAN_POLL, ScanExtras, ScanFn,
    inventory_payload, once_log, scan_inventory_with, watch_rescan_trigger,
};
use crate::orphan::{
    ProcFacts, ProcInfo, StoredAgent, check_ours, check_ours_codex_for, read_proc_info,
};
use crate::phase::Phase;
use crate::platform::{self, Liveness, Platform, Signal, machine, mkdir_private, pid_liveness};
use crate::ports::{PortPool, port_env};
use crate::store::{
    AckRecord, AgentRecord, DaemonStore, DurableMessage, PersistedSession, PortRange, SessionBase,
};
use crate::sysinfo::{SysInfo, live_sysinfo};
use crate::system_prompt::build_append_system_prompt;
use crate::usage::UsageTracker;
use crate::workspace::{EnsureWorktree, Workspace, WorkspaceOptions, inventory_digest};
use crate::ws_client::{ReconnectingWs, WsClientOptions, WsHandlers};

/// The crate version (without CONDUCTOR_BUILD_NUMBER or CONDUCTOR_BUILD_SHA); `register` sends
/// `config.daemon_version` (`config::daemon_version`).
pub const DAEMON_VERSION: &str = env!("CARGO_PKG_VERSION");

/// U-028 (ADR-0005 addendum): the one user message sent when a turn ends with neither
/// complete_state nor ask_user. A second outcome-less turn in a row emits `no_outcome`.
/// The web Messages thread recognises it by its text (packages/web/src/components/
/// conductor-message.ts `NUDGE_TEXT`) to label it "Conductor": change both together.
pub const NO_OUTCOME_NUDGE: &str =
    "You must finish by calling complete_state with your result, or ask_user if you need a human";

/// 07 §Worktree cleanup: the first pass runs this long after the first `registered`, so the server
/// can answer its `worktree_status_request` and startup isn't slowed by it.
pub const CLEANUP_FIRST_DELAY_MS: u64 = 2 * 60_000;
/// A low-disk pass runs at most this often.
pub const CLEANUP_DISK_LOW_MIN_GAP: Duration = Duration::from_secs(60 * 60);
/// How long a pass waits for one `worktree_status` reply before it keeps everything.
pub const WORKTREE_STATUS_TIMEOUT: Duration = Duration::from_secs(30);

/// Give up waiting for a reply to request_work after this long.
pub const REQUEST_WORK_TIMEOUT_MS: u64 = 30_000;

/// A log sink.
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;
/// A pid's start time and command line (default: `orphan::read_proc_info`).
pub type ProcInfoFn = Arc<dyn Fn(u32) -> Option<ProcInfo> + Send + Sync>;
/// Is the Claude conversation `claude_session_id` (to be resumed in `cwd`) on this machine?
pub type HasConversation = Arc<dyn Fn(&Path, &str) -> bool + Send + Sync>;
/// The link can't recover (4001, 4003, 4005, HTTP 401/403): reconnecting has stopped.
pub type OnFatal = Arc<dyn Fn(u16, &str) + Send + Sync>;
/// Builds the command runner once (lazily, on the first run_cmd) with max_concurrent_builds.
pub type RunnerFactory = Arc<dyn Fn(usize) -> Arc<dyn CommandRunner> + Send + Sync>;
/// ADR-0021 §2.1: stage an announced build into `<root>/daemon/<version>`.
pub type StageUpdateFn = Arc<
    dyn Fn(
            crate::update::DaemonBuild,
        )
            -> futures_util::future::BoxFuture<'static, Result<PathBuf, crate::update::UpdateError>>
        + Send
        + Sync,
>;
/// ADR-0021 §2.4: `current` was switched (or a trial start failed): exit with
/// `EXIT_RESTART_FOR_UPDATE` so the service manager restarts the launcher.
pub type OnRestartForUpdate = Arc<dyn Fn() + Send + Sync>;

/// `DaemonOptions`.
pub struct DaemonOptions {
    pub config: DaemonConfig,
    pub driver: Arc<dyn ClaudeDriver>,
    /// Default: `commands::create_command_runner`.
    pub create_command_runner: Option<RunnerFactory>,
    pub sysinfo: Option<SysInfo>,
    /// Reported in `register` (U-015).
    pub claude_code_version: Option<String>,
    /// Test only: how open_pr / evaluate_conditions run gh (default `gh` from PATH).
    pub gh_command: Option<GhCommand>,
    /// Default: stderr, `[conductor-daemon] <msg>`.
    pub log: Option<Log>,
    /// Test seam: the inventory scan (default: `inventory::report::scan_inventory`).
    pub scan_inventory: Option<ScanFn>,
    /// BUG-1b: the Claude executable the driver runs; the startup orphan sweep only kills a
    /// process whose argv is this binary. Default $CONDUCTOR_CLAUDE_BIN, else `claude`. The
    /// assistant-job runner runs it too.
    pub claude_bin: Option<String>,
    pub proc_info: Option<ProcInfoFn>,
    /// Default: log `link failed (<code>); stopped`. `main` stops and exits non-zero.
    pub on_fatal: Option<OnFatal>,
    /// Default: the transcript is in the cwd's own project dir (`has_transcript_in_cwd`).
    pub has_conversation: Option<HasConversation>,
    /// The environment the inventory scan and assistant jobs run with (default: this process's).
    pub env: Option<Vec<(String, String)>>,
    /// ADR-0021: `CONDUCTOR_SUPERVISED` (launchd, systemd, schtasks), set by the service unit.
    /// None: run by hand, so an update is staged but never switched to.
    pub supervised: Option<String>,
    /// Default: `update::stage` from the orchestrator's HTTP origin.
    pub stage_update: Option<StageUpdateFn>,
    /// Default: log it. `run` exits 75.
    pub on_restart_for_update: Option<OnRestartForUpdate>,
    /// Test seams: `UPDATE_MAX_DRAIN_MS` and `UPDATE_TRIAL_REGISTER_MS` (the defaults).
    pub update_max_drain_ms: Option<u64>,
    pub update_trial_register_ms: Option<u64>,
    /// Test seam: the delay from the first `registered` to the first cleanup pass (default
    /// [`CLEANUP_FIRST_DELAY_MS`]).
    pub cleanup_first_delay_ms: Option<u64>,
    /// ADR-0051: the Codex driver, when Codex is installed (macOS / Linux). None: this daemon
    /// runs Claude only and doesn't advertise DAEMON_FEATURE_CODEX.
    pub codex_driver: Option<Arc<dyn ClaudeDriver>>,
    /// ADR-0051: the Codex executable (the orphan sweep's Codex rule). Default
    /// $CONDUCTOR_CODEX_BIN, else `codex`.
    pub codex_bin: Option<String>,
    /// ADR-0051: is Codex thread `id` resumable here? Default: its rollout file is in
    /// `$CODEX_HOME/sessions` (`codex::has_thread`).
    pub codex_has_thread: Option<HasConversation>,
}

impl DaemonOptions {
    /// Every seam at its default.
    pub fn new(config: DaemonConfig, driver: Arc<dyn ClaudeDriver>) -> Self {
        DaemonOptions {
            config,
            driver,
            create_command_runner: None,
            sysinfo: None,
            claude_code_version: None,
            gh_command: None,
            log: None,
            scan_inventory: None,
            claude_bin: None,
            proc_info: None,
            on_fatal: None,
            has_conversation: None,
            env: None,
            supervised: None,
            stage_update: None,
            on_restart_for_update: None,
            update_max_drain_ms: None,
            update_trial_register_ms: None,
            cleanup_first_delay_ms: None,
            codex_driver: None,
            codex_bin: None,
            codex_has_thread: None,
        }
    }
}

/// Why the daemon could not be built.
#[derive(Debug, thiserror::Error)]
pub enum DaemonError {
    #[error("cannot make the daemon root private: {0}")]
    Root(String),
    #[error(transparent)]
    Store(#[from] crate::store::StoreError),
    #[error("assistant jobs: {0}")]
    Assistant(String),
}

// ---------------------------------------------------------------- state

/// A pending timer: its id (a stale fire is ignored) and its task.
struct Timer {
    id: u64,
    handle: AbortHandle,
}

impl Timer {
    fn cancel(self) {
        self.handle.abort();
    }
}

/// A Claude process this daemon started (the TS `AgentProc`), by its generation id.
struct AgentProc {
    sid: Uuid,
    /// command_id of the start_session that spawned it (`started` / `exit` correlation).
    command_id: Uuid,
    fencing_token: i64,
    claude_session_id: String,
    /// ADR-0051: the runtime it runs on.
    runtime: AgentRuntime,
    /// ADR-0009: a requirements reviewer (its conversation is not the session's).
    review: bool,
    session: Arc<dyn DriverSession>,
    listener: Option<ListenerId>,
    completed: bool,
    /// Parked for a human: after ask_user, or after no_outcome. Cleared by send_input.
    ask_pending: bool,
    /// U-028: the nudge was sent for the current outcome-less streak. Cleared by send_input.
    nudged: bool,
    /// ADR-0035: background jobs the CLI last reported running (`background_tasks_changed`).
    background_tasks: u32,
    /// ADR-0050: the Claude account hit a usage limit; `usage_limited` was sent and no turn of
    /// this process is nudged or reported as outcome-less (the engine pauses and kills it).
    usage_limited: bool,
    /// ADR-0021: its last turn ended (`turn_end`) and no new one was started since. With
    /// `ask_pending` it is parked, which doesn't hold up an update.
    turn_over: bool,
    /// Tail of the assistant text (NO_OUTCOME_OUTPUT_CHARS), attached to `no_outcome`.
    last_output: String,
    /// Last STDERR_TAIL_LINES lines of stderr (STDERR_TAIL_CHARS), sent on `exit`.
    stderr_tail: String,
    exited: bool,
    /// BUG-1: a kill was sent (stop_agent): later kills of the same process are no-ops.
    kill_requested: bool,
    end_timer: Option<Timer>,
    /// ADR-0049: an "Interrupt & send" whose interrupted turn hasn't ended yet. Its text is
    /// written when that turn ends (or after `interrupt_grace_ms`).
    interrupt: Option<PendingInterrupt>,
}

/// ADR-0049: a human's message held until the turn it interrupted ends.
struct PendingInterrupt {
    text: String,
    timer: Timer,
}

/// ADR-0049: what the agent reads after a human interrupted it, ahead of the human's text.
pub const INTERRUPTED_NOTE: &str = "[conductor: a human interrupted the step you were running to \
     send this. That tool call was stopped; if its command is still needed, rerun it with \
     run_in_background so you stay reachable.]";

/// ADR-0049: the text written to the agent after an interrupt.
pub fn interrupted_text(text: &str) -> String {
    format!("{INTERRUPTED_NOTE}\n\n{text}")
}

/// A start_session preparing its worktree.
#[derive(Clone)]
struct Starting {
    command_id: Uuid,
    fencing_token: i64,
    /// A kill arrived while the worktree was being prepared: kill the process once it exists.
    cancelled: bool,
    /// BUG-1: a newer start_session for the session arrived while this one was preparing.
    superseded: bool,
    /// R2: acked before its worktree setup ran, so it ends with an `exit`, never a refusal.
    acked: bool,
    /// R2: cancelled with `cancelled` / `superseded`: stops a running worktree setup.
    cancel: CancelToken,
}

/// R2: what the worktree setup leaves for the start.
enum SetupStep {
    /// Go on and spawn, with the `## Setup failed` block for the prompt when it failed.
    Ready(Option<String>),
    /// The start was refused (or ended) before its setup ran: don't spawn.
    Ended,
}

struct RunningCmd {
    fencing_token: i64,
    cancel: CancelToken,
}

/// ADR-0010: an entry step's fresh checkout (the commit, its dir, the fencing token it runs
/// under). `id` stands in for the TS object identity.
#[derive(Clone, Debug)]
struct Checkout {
    id: u64,
    sha: String,
    dir: PathBuf,
    token: i64,
    /// The gate's setup ran in it. R3: a check skipped for its `paths` runs no setup, so the
    /// next check that runs does it first.
    setup_done: bool,
}

#[derive(Default)]
struct LiveSession {
    agent: Option<u64>,
    starting: Option<u64>,
    cmds: HashMap<Uuid, RunningCmd>,
}

/// ADR-0023: a `permission_request` this daemon sent, by its msg_id (for `protocol_error`).
struct SentPermission {
    msg_id: Uuid,
    agent: u64,
    request_id: String,
}

struct State {
    registered: bool,
    stopped: bool,
    heartbeat_ms: u64,
    heartbeat_timer: Option<Timer>,
    work_timer: Option<Timer>,
    awaiting_work: Option<Timer>,
    /// The last `no_work` reason logged (M2-T36: log only on a change).
    last_no_work: Option<String>,
    last_inventory_digest: String,
    live: HashMap<Uuid, LiveSession>,
    agents: HashMap<u64, AgentProc>,
    startings: HashMap<u64, Starting>,
    /// session_id → the timer that releases the slot a `work_assignment` holds.
    assignments: HashMap<Uuid, Timer>,
    in_flight: HashSet<Uuid>,
    checkouts: HashMap<Uuid, Checkout>,
    /// In the order they were sent.
    sent_permissions: Vec<SentPermission>,
    runner: Option<Arc<dyn CommandRunner>>,
    ports: PortPool,
    next_id: u64,
    rescan_watch: Option<AbortHandle>,
    /// ADR-0021 (MR-T14a): staging, draining, the trial timer.
    update: updating::UpdateState,
    /// 07 §Worktree cleanup: see [`CleanupState`].
    cleanup: CleanupState,
}

/// The cleanup pass's state (07 §Worktree cleanup).
#[derive(Default)]
struct CleanupState {
    /// The next scheduled pass; None until the first `registered`.
    timer: Option<Timer>,
    /// A pass is running (never two at once).
    running: bool,
    /// When the last pass started (the low-disk gap).
    last_started: Option<tokio::time::Instant>,
    /// The last finished pass, for `heartbeat.disk.last_cleanup`.
    last_report: Option<Value>,
    /// `worktree_status_request` replies awaited, by request_id.
    waiters: HashMap<Uuid, tokio::sync::oneshot::Sender<Vec<WorktreeStatusPayloadSessionsItem>>>,
}

impl State {
    fn next(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    /// The session's live (not exited) agent.
    fn live_agent(&self, sid: &Uuid) -> Option<u64> {
        let id = self.live.get(sid)?.agent?;
        self.agents.get(&id).filter(|a| !a.exited).map(|_| id)
    }

    fn is_busy(&self, sid: &Uuid) -> bool {
        self.live.get(sid).is_some_and(|l| {
            self.live_agent(sid).is_some() || l.starting.is_some() || !l.cmds.is_empty()
        })
    }

    /// Sessions holding a slot: live or starting processes, plus fresh work assignments.
    fn slots_in_use(&self) -> usize {
        let mut used: HashSet<Uuid> = self.assignments.keys().copied().collect();
        for (sid, l) in &self.live {
            if self.live_agent(sid).is_some() || l.starting.is_some() {
                used.insert(*sid);
            }
        }
        used.len()
    }
}

/// What a command's ack goes back on.
#[derive(Clone, Copy)]
struct Meta {
    kind: &'static str,
    cid: Option<Uuid>,
    sid: Uuid,
    token: i64,
}

struct Core {
    me: Weak<Core>,
    config: DaemonConfig,
    store: Arc<Mutex<DaemonStore>>,
    workspace: Arc<Workspace>,
    driver: Arc<dyn ClaudeDriver>,
    /// ADR-0051: the Codex driver (None: Codex not installed).
    codex_driver: Option<Arc<dyn ClaudeDriver>>,
    codex_bin: String,
    codex_has_thread: HasConversation,
    /// ADR-0051: the runtimes' usage, from their sessions (heartbeat `agent_usage`).
    usage: UsageTracker,
    create_runner: RunnerFactory,
    sysinfo: SysInfo,
    claude_code_version: Option<String>,
    gh: Option<GhCommand>,
    log: Log,
    on_fatal: OnFatal,
    claude_bin: String,
    proc_info: ProcInfoFn,
    has_conversation: HasConversation,
    ws: ReconnectingWs,
    inventory: InventoryReporter,
    assistant: AssistantJobRunner,
    /// ADR-0021 (MR-T14a): see `updating`.
    supervised: Option<String>,
    stage_update: StageUpdateFn,
    on_restart_for_update: OnRestartForUpdate,
    update_max_drain_ms: u64,
    update_trial_register_ms: u64,
    cleanup_first_delay_ms: u64,
    /// The update policy's clock (tokio time, so paused-clock tests can drive it).
    clock_start: tokio::time::Instant,
    state: Mutex<State>,
}

/// The WS handlers: a weak link back to the core.
struct Link(Weak<Core>);

/// 07 §Worktree cleanup: server statuses through `worktree_status_request`. Unregistered, a
/// timeout or a dropped link answer nothing (every worktree is kept).
struct DaemonStatus(Weak<Core>);

impl StatusSource for DaemonStatus {
    fn statuses(
        &self,
        ids: Vec<Uuid>,
    ) -> futures_util::future::BoxFuture<'_, HashMap<Uuid, ServerStatus>> {
        Box::pin(async move {
            let Some(core) = self.0.upgrade() else {
                return HashMap::new();
            };
            let request_id = Uuid::new_v4();
            let rx = {
                let mut st = core.lock();
                if !st.registered || st.stopped {
                    return HashMap::new();
                }
                let (tx, rx) = tokio::sync::oneshot::channel();
                st.cleanup.waiters.insert(request_id, tx);
                core.send_machine(
                    "worktree_status_request",
                    json!({ "request_id": request_id, "session_ids": ids }),
                );
                rx
            };
            drop(core);
            let got = tokio::time::timeout(WORKTREE_STATUS_TIMEOUT, rx).await;
            if let Some(core) = self.0.upgrade() {
                core.lock().cleanup.waiters.remove(&request_id);
            }
            match got {
                Ok(Ok(items)) => items
                    .into_iter()
                    .map(|i| {
                        (
                            i.session_id,
                            ServerStatus {
                                ticket_status: i.ticket_status,
                                active: i.active,
                            },
                        )
                    })
                    .collect(),
                _ => HashMap::new(),
            }
        })
    }
}

impl WsHandlers for Link {
    fn on_open(&self) {
        if let Some(c) = self.0.upgrade() {
            c.on_open();
        }
    }
    fn on_message(&self, text: String) {
        if let Some(c) = self.0.upgrade() {
            c.on_message(&text);
        }
    }
    fn on_close(&self) {
        if let Some(c) = self.0.upgrade() {
            let mut st = c.lock();
            c.on_close(&mut st);
        }
    }
    fn on_fatal(&self, code: u16, reason: &str) {
        if let Some(c) = self.0.upgrade() {
            (c.on_fatal)(code, reason);
        }
    }
}

/// The daemon (the TS `Daemon` class). Cheap to clone: clones share one daemon. Needs a tokio
/// runtime from `new` on.
#[derive(Clone)]
pub struct Daemon {
    core: Arc<Core>,
}

fn send_frame(ws: &ReconnectingWs, msg: &DaemonToOrchestrator) {
    match serde_json::to_string(msg) {
        Ok(t) => {
            ws.send(&t);
        }
        Err(e) => tracing::error!("daemon frame does not serialise: {e}"),
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Node's `os.platform()` / `os.arch()` names for `register`.
fn node_os() -> String {
    match std::env::consts::OS {
        "macos" => "darwin".into(),
        "windows" => "win32".into(),
        other => other.into(),
    }
}

fn node_arch() -> String {
    match std::env::consts::ARCH {
        "x86_64" => "x64".into(),
        "aarch64" => "arm64".into(),
        "x86" => "ia32".into(),
        other => other.into(),
    }
}

/// JS `s.slice(-max)`: the last `max` UTF-16 code units (a surrogate pair cut in half is
/// dropped).
fn js_tail_utf16(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices().rev() {
        units += c.len_utf16();
        if units > max {
            return &s[i + c.len_utf8()..];
        }
    }
    s
}

/// JS `s.slice(0, max)` in UTF-16 code units.
fn js_head_utf16(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

/// The TS `errText`: an error message, at most 300 characters.
fn err_text(e: impl std::fmt::Display) -> String {
    js_head_utf16(&e.to_string(), 300).to_string()
}

/// The last STDERR_TAIL_LINES lines (at most STDERR_TAIL_CHARS) of `prev` + `chunk`. Chunks are
/// raw stderr reads, so a line may span two of them; the tail keeps the text as it arrived.
pub fn append_tail(prev: &str, chunk: &str) -> String {
    let all = format!("{prev}{chunk}");
    let lines: Vec<&str> = all.split('\n').collect();
    // A trailing newline leaves an empty last element: it doesn't count as a line.
    let keep = if lines.last() == Some(&"") {
        STDERR_TAIL_LINES + 1
    } else {
        STDERR_TAIL_LINES
    };
    let kept = lines[lines.len().saturating_sub(keep)..].join("\n");
    js_tail_utf16(&kept, STDERR_TAIL_CHARS).to_string()
}

/// ADR-0051: the runtime a start_session runs on (absent = Claude).
fn runtime_of(p: &StartSessionPayload) -> AgentRuntime {
    match p.agent_runtime.map(|r| r.to_string()).as_deref() {
        Some("codex") => AgentRuntime::Codex,
        _ => AgentRuntime::Claude,
    }
}

fn same_worktree(a: &Path, b: &Path) -> bool {
    a == b || platform::same_path(a, b)
}

/// `path.resolve(base, rel)` and whether it stays inside `base` (`path.relative` not `..` or
/// absolute).
fn resolve_inside(base: &Path, rel: Option<&str>) -> (PathBuf, bool) {
    let b = base.to_string_lossy();
    let at = platform::fs::resolve_for(Platform::current(), &b, rel.unwrap_or("."));
    let at = PathBuf::from(at);
    let base_norm = PathBuf::from(platform::fs::resolve_for(Platform::current(), &b, "."));
    let inside = at.strip_prefix(&base_norm).is_ok();
    (at, inside)
}

fn wire<T: serde::de::DeserializeOwned>(v: Value) -> Result<T, String> {
    serde_json::from_value(v).map_err(|e| e.to_string())
}

impl Core {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn store(&self) -> MutexGuard<'_, DaemonStore> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn log(&self, msg: &str) {
        (self.log)(msg);
    }

    fn arc(&self) -> Option<Arc<Core>> {
        self.me.upgrade()
    }

    /// Run `f` with the state locked after `ms`, with the timer's id (to ignore a stale fire).
    fn after(
        &self,
        st: &mut State,
        ms: u64,
        f: impl FnOnce(&Core, &mut State, u64) + Send + 'static,
    ) -> Timer {
        let id = st.next();
        let weak = self.me.clone();
        let handle = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            if let Some(core) = weak.upgrade() {
                let mut st = core.lock();
                f(&core, &mut st, id);
            }
        })
        .abort_handle();
        Timer { id, handle }
    }

    // ============================================================ frames

    /// Validate a frame against the protocol types, then send it.
    fn send_json(&self, v: Value) {
        match wire::<DaemonToOrchestrator>(v) {
            Ok(m) => send_frame(&self.ws, &m),
            Err(e) => self.log(&format!("bug: an invalid daemon frame was not sent: {e}")),
        }
    }

    fn send_machine(&self, ty: &str, payload: Value) {
        self.send_json(json!({
            "type": ty,
            "msg_id": Uuid::new_v4(),
            "seq": null,
            "session_id": null,
            "fencing_token": null,
            "payload": payload,
        }));
    }

    /// Terminal output: not persisted, not replayed; dropped while disconnected.
    fn send_output(&self, st: &State, sid: Uuid, token: i64, stream: &str, text: &str) {
        if !st.registered {
            return;
        }
        self.send_json(json!({
            "type": "output",
            "msg_id": Uuid::new_v4(),
            "seq": null,
            "session_id": sid,
            "fencing_token": token,
            "payload": {
                "stream": stream,
                "text": text,
                "ts": crate::claude::outcome_server::iso_string(SystemTime::now()),
            },
        }));
    }

    /// A durable message: buffered on disk, sequenced when registered, replayed on reconnect.
    fn push_durable(&self, st: &State, msg: DurableMessage) {
        let ev = match self.store().push_event(msg, st.registered) {
            Ok(ev) => ev,
            Err(e) => {
                self.log(&format!("store: {e}"));
                return;
            }
        };
        if st.registered
            && let Some(seq) = ev.seq
        {
            send_frame(&self.ws, &ev.msg.with_seq(seq));
        }
    }

    /// A durable session_event (`{kind, data}`, checked against `SessionEventPayload`).
    fn emit(&self, st: &State, sid: Uuid, token: i64, payload: Value) {
        let payload: SessionEventPayload = match wire(payload) {
            Ok(p) => p,
            Err(e) => {
                self.log(&format!("bug: an invalid session_event was not sent: {e}"));
                return;
            }
        };
        self.push_durable(
            st,
            DurableMessage::SessionEvent {
                msg_id: Uuid::new_v4(),
                session_id: sid,
                fencing_token: token,
                payload,
            },
        );
    }

    fn send_ack(&self, m: Meta, ack: &AckRecord) {
        let Some(cid) = m.cid else {
            return;
        };
        let mut payload = json!({ "command_id": cid, "accepted": ack.accepted });
        if let Some(r) = ack.reason.as_ref().filter(|r| !r.is_empty()) {
            payload["reason"] = json!(r);
        }
        let (sid, token) = if m.kind == "assistant_job" {
            (Value::Null, Value::Null)
        } else {
            (json!(m.sid), json!(m.token))
        };
        self.send_json(json!({
            "type": "command_ack",
            "msg_id": Uuid::new_v4(),
            "seq": null,
            "session_id": sid,
            "fencing_token": token,
            "payload": payload,
        }));
    }

    /// Persist the command's ack (dedupe) and send it.
    fn finish(&self, m: Meta, accepted: bool, reason: Option<&str>) {
        let Some(cid) = m.cid else {
            return;
        };
        let ack = AckRecord {
            accepted,
            reason: reason.map(String::from),
        };
        if let Err(e) = self.store().record_ack(&cid.to_string(), ack.clone()) {
            self.log(&format!("store: {e}"));
        }
        self.send_ack(m, &ack);
    }

    fn has_ack(&self, cid: Option<Uuid>) -> bool {
        cid.is_some_and(|c| self.store().ack_for(&c.to_string()).is_some())
    }

    // ============================================================ link

    fn on_open(&self) {
        let facts = machine_facts();
        let res = (self.sysinfo)(&self.config.root_dir);
        let c = &self.config;
        let mut payload = json!({
            "machine_id": c.machine_id,
            "protocol_version": PROTOCOL_VERSION,
            "hostname": machine::hostname(),
            "os": node_os(),
            "arch": node_arch(),
            "tags": c.tags,
            "cpu_total": facts.cpu_total,
            "mem_total_mb": facts.mem_total_mb,
            "disk_free_mb": res.disk_free_mb,
            "budget_cpu": c.budget_cpu,
            "budget_mem_mb": c.budget_mem_mb,
            "max_sessions": c.max_sessions,
            "max_concurrent_builds": c.max_concurrent_builds,
            "daemon_version": c.daemon_version,
            "claude_code_version": self.claude_code_version,
            // ADR-0033 P2 (MR-T12 FR-4): this daemon runs assistant jobs. 06 §Attachments: it
            // downloads `start_session.attachments`, and its agents can `attach_file`.
            "features": [
                DAEMON_FEATURE_ASSISTANT_JOB,
                DAEMON_FEATURE_TICKET_ATTACHMENTS,
                DAEMON_FEATURE_AGENT_ATTACHMENTS,
                // 06 §Attachments (chat): it downloads `send_message` / `send_input` attachments.
                DAEMON_FEATURE_MESSAGE_ATTACHMENTS,
                // ADR-0038: its outcome server has `publish_page`.
                DAEMON_FEATURE_PAGES,
                // ADR-0039: it honours `start_session.permission_mode` (skip permissions).
                DAEMON_FEATURE_PERMISSION_MODE,
                // R4: its outcome server has `run_gate`.
                DAEMON_FEATURE_RUN_GATE,
                // ADR-0043: its tool policy knows the `triage` alias.
                DAEMON_FEATURE_TRIAGE,
                // ADR-0047: its outcome server has `save_memory`.
                DAEMON_FEATURE_MEMORY,
            ],
        });
        // ADR-0051: Codex is installed, so it runs `agent_runtime: codex` sessions.
        if self.codex_driver.is_some()
            && let Some(f) = payload["features"].as_array_mut()
        {
            f.push(json!(DAEMON_FEATURE_CODEX));
        }
        // Local mode keeps M1's `enrollment_token: null`; an enrolled daemon authenticates on the
        // upgrade instead (10-contracts §Machines protocol v2).
        if c.credential.is_none() {
            payload["enrollment_token"] = Value::Null;
        }
        self.send_machine("register", payload);
        let mut st = self.lock();
        self.update_on_open(&mut st);
    }

    fn on_close(&self, st: &mut State) {
        if st.registered && !st.stopped {
            crate::phase::write_phase(&self.config.root_dir, Phase::Connecting);
        }
        st.registered = false;
        // Pending worktree_status replies won't come: their passes keep everything.
        st.cleanup.waiters.clear();
        self.inventory.on_disconnected();
        for t in [
            st.heartbeat_timer.take(),
            st.work_timer.take(),
            st.awaiting_work.take(),
        ]
        .into_iter()
        .flatten()
        {
            t.cancel();
        }
    }

    fn on_message(&self, text: &str) {
        let msg: OrchestratorToDaemon = match serde_json::from_str(text) {
            Ok(m) => m,
            Err(e) => {
                self.log(&format!(
                    "ignoring invalid orchestrator message: {}",
                    js_head_utf16(&e.to_string(), 200)
                ));
                return;
            }
        };
        let mut st = self.lock();
        match msg {
            OrchestratorToDaemon::Registered { payload, .. } => {
                if let Some(core) = self.arc() {
                    let hb = payload.heartbeat_interval_ms.get();
                    let last = payload.last_seq;
                    drop(st);
                    tokio::spawn(async move { core.on_registered(last, hb).await });
                }
            }
            OrchestratorToDaemon::WorkAssignment { payload, .. } => {
                st.last_no_work = None;
                self.hold_assignment(&mut st, payload.session_id);
                self.work_replied(&mut st, 0);
            }
            OrchestratorToDaemon::NoWork { payload, .. } => {
                // An older orchestrator sends no reason; log nothing then.
                let reason = payload.reason.map(|r| r.to_string());
                if let Some(r) = &reason
                    && st.last_no_work.as_ref() != Some(r)
                {
                    self.log(&format!("no work: {r}"));
                }
                st.last_no_work = reason;
                let poll = self.config.work_poll_ms;
                self.work_replied(&mut st, poll);
            }
            OrchestratorToDaemon::RetryAfter { payload, .. } => {
                self.work_replied(&mut st, payload.ms.get());
            }
            OrchestratorToDaemon::ProtocolError { payload, .. } => {
                self.log(&format!(
                    "protocol_error {}: {}",
                    payload.code, payload.message
                ));
                // ADR-0023 / 10-contracts §Versioning: a server that can't take a
                // permission_request answers it with protocol_error; deny the held call now
                // instead of after 30 min.
                if let Some(r) = payload.ref_msg_id
                    && let Some(i) = st.sent_permissions.iter().position(|p| p.msg_id == r)
                {
                    let sent = st.sent_permissions.remove(i);
                    if let Some(a) = st.agents.get(&sent.agent)
                        && a.session
                            .deny_permission(&sent.request_id, PERMISSION_UNSUPPORTED_SERVER)
                    {
                        let text = format!(
                            "conductor: the server refused permission request {}; denied",
                            sent.request_id
                        );
                        self.send_output(&st, a.sid, a.fencing_token, "debug", &text);
                    }
                }
            }
            OrchestratorToDaemon::AssistantJob { payload, .. } => {
                self.assistant_job(&mut st, payload);
            }
            OrchestratorToDaemon::UpdateAvailable { payload, .. } => {
                self.on_update_available(&mut st, payload);
            }
            OrchestratorToDaemon::WorktreeStatus { payload, .. } => {
                if let Some(tx) = st.cleanup.waiters.remove(&payload.request_id) {
                    let _ = tx.send(payload.sessions);
                }
            }
            OrchestratorToDaemon::FetchTranscript { payload, .. } => {
                drop(st);
                let t = self.transcript(payload.request_id, payload.session_id);
                self.send_machine("transcript", serde_json::to_value(t).unwrap_or_default());
            }
            OrchestratorToDaemon::StartSession {
                session_id,
                fencing_token,
                payload,
                ..
            } => {
                let m = Meta {
                    kind: "start_session",
                    cid: Some(payload.command_id),
                    sid: session_id,
                    token: fencing_token,
                };
                if !self.dedupe(&mut st, m) {
                    return;
                }
                // The refusals, supersede and `starting` run now, in arrival order (the TS
                // `startSession` up to its first `await`); the worktree and spawn follow.
                let Some(starting) = self.start_prepare(&mut st, m, &payload) else {
                    st.in_flight.remove(&payload.command_id);
                    return;
                };
                drop(st);
                if let Some(core) = self.arc() {
                    tokio::spawn(async move { core.start_session(m, payload, starting).await });
                }
            }
            OrchestratorToDaemon::RunCmd {
                session_id,
                fencing_token,
                payload,
                ..
            } => {
                let m = Meta {
                    kind: "run_cmd",
                    cid: Some(payload.command_id),
                    sid: session_id,
                    token: fencing_token,
                };
                self.sync_command(&mut st, m, |c, st| c.run_cmd(st, m, payload));
            }
            OrchestratorToDaemon::RunAction {
                session_id,
                fencing_token,
                payload,
                ..
            } => {
                let m = Meta {
                    kind: "run_action",
                    cid: Some(payload.command_id),
                    sid: session_id,
                    token: fencing_token,
                };
                self.sync_command(&mut st, m, |c, st| c.run_action(st, m, payload));
            }
            OrchestratorToDaemon::SendInput {
                session_id,
                fencing_token,
                payload,
                ..
            } => {
                let m = Meta {
                    kind: "send_input",
                    cid: Some(payload.command_id),
                    sid: session_id,
                    token: fencing_token,
                };
                if payload.attachments.is_empty() {
                    self.sync_command(&mut st, m, |c, st| c.send_input(st, m, payload));
                } else if self.dedupe(&mut st, m) {
                    // 06 §Attachments (chat): download first (never under the state lock).
                    drop(st);
                    if let Some(core) = self.arc() {
                        let refs = message_refs(&payload.attachments);
                        tokio::spawn(async move {
                            core.with_message_files(
                                m,
                                refs,
                                payload.text.clone(),
                                |c, st, text| {
                                    c.send_input(st, m, SendInputPayload { text, ..payload })
                                },
                            )
                            .await;
                        });
                    }
                }
            }
            OrchestratorToDaemon::SendMessage {
                session_id,
                fencing_token,
                payload,
                ..
            } => {
                let m = Meta {
                    kind: "send_message",
                    cid: Some(payload.command_id),
                    sid: session_id,
                    token: fencing_token,
                };
                if payload.attachments.is_empty() {
                    self.sync_command(&mut st, m, |c, st| c.send_message(st, m, payload));
                } else if self.dedupe(&mut st, m) {
                    drop(st);
                    if let Some(core) = self.arc() {
                        let refs = message_refs(&payload.attachments);
                        tokio::spawn(async move {
                            core.with_message_files(
                                m,
                                refs,
                                payload.text.clone(),
                                |c, st, text| {
                                    c.send_message(st, m, SendMessagePayload { text, ..payload })
                                },
                            )
                            .await;
                        });
                    }
                }
            }
            OrchestratorToDaemon::Kill {
                session_id,
                fencing_token,
                payload,
                ..
            } => {
                let m = Meta {
                    kind: "kill",
                    cid: payload.command_id,
                    sid: session_id,
                    token: fencing_token,
                };
                self.sync_command(&mut st, m, |c, st| c.kill(st, m, payload));
            }
            OrchestratorToDaemon::PermissionDecision {
                session_id,
                fencing_token,
                payload,
                ..
            } => {
                let m = Meta {
                    kind: "permission_decision",
                    cid: Some(payload.command_id),
                    sid: session_id,
                    token: fencing_token,
                };
                self.sync_command(&mut st, m, |c, st| c.permission_decision(st, m, payload));
            }
        }
    }

    async fn on_registered(self: Arc<Self>, last_seq: Option<i64>, heartbeat_ms: u64) {
        {
            let mut st = self.lock();
            if st.stopped {
                return;
            }
            st.registered = true;
            self.ws.reset_backoff();
            st.heartbeat_ms = heartbeat_ms;
            let replay = self.store().on_registered(last_seq);
            match replay {
                Ok(events) => {
                    for ev in events {
                        if let Some(seq) = ev.seq {
                            send_frame(&self.ws, &ev.msg.with_seq(seq));
                        }
                    }
                }
                Err(e) => self.log(&format!("after registered: {e}")),
            }
            self.send_heartbeat(&mut st);
            self.update_on_registered(&mut st);
            if st.cleanup.timer.is_none() && !st.cleanup.running {
                let ms = self.cleanup_first_delay_ms;
                self.schedule_cleanup(&mut st, ms);
            }
        }
        let phase = if self.inventory.has_scanned() {
            Phase::Ready
        } else {
            Phase::Scanning
        };
        crate::phase::write_phase(&self.config.root_dir, phase);
        self.inventory.on_registered().await;
        self.send_repo_inventory(true).await;
        let mut st = self.lock();
        self.maybe_request_work(&mut st);
    }

    fn send_heartbeat(&self, st: &mut State) {
        if let Some(t) = st.heartbeat_timer.take() {
            t.cancel();
        }
        if !st.registered {
            return;
        }
        let res = (self.sysinfo)(&self.config.root_dir);
        let mut seen = HashSet::new();
        let mut sessions = Vec::new();
        let mut add = |sid: Uuid, token: i64| {
            if seen.insert((sid, token)) {
                sessions.push(json!({ "session_id": sid, "fencing_token": token }));
            }
        };
        for (sid, l) in &st.live {
            if let Some(a) = st.live_agent(sid).and_then(|id| st.agents.get(&id)) {
                add(*sid, a.fencing_token);
            }
            if let Some(s) = l.starting.and_then(|id| st.startings.get(&id)) {
                add(*sid, s.fencing_token);
            }
            for c in l.cmds.values() {
                add(*sid, c.fencing_token);
            }
        }
        let mut payload = json!({
            "cpu_free": res.cpu_free,
            "mem_free_mb": res.mem_free_mb,
            "disk_free_mb": res.disk_free_mb,
            "sessions": sessions,
        });
        // ADR-0021 §2.2: the orchestrator shows the machine as draining (updating).
        if let Some(d) = self.draining_payload(st) {
            payload["draining"] = d;
        }
        // 07 §Worktree cleanup: low disk runs a pass early, and shows on the Machines page.
        let low = self.disk_low(res.disk_free_mb, res.disk_total_mb);
        let mut disk = json!({ "total_mb": res.disk_total_mb, "low": low });
        if let Some(r) = &st.cleanup.last_report {
            disk["last_cleanup"] = r.clone();
        }
        payload["disk"] = disk;
        // ADR-0051: what the runtimes last reported about their usage.
        if let Some(u) = self.usage.heartbeat_json() {
            payload["agent_usage"] = u;
        }
        if low
            && !st.cleanup.running
            && st
                .cleanup
                .last_started
                .is_none_or(|t| t.elapsed() >= CLEANUP_DISK_LOW_MIN_GAP)
        {
            self.log(&format!(
                "cleanup: free disk is {} MB of {} MB, under the threshold: cleaning up now",
                res.disk_free_mb, res.disk_total_mb
            ));
            self.start_cleanup(st, CleanupTrigger::DiskLow);
        }
        self.send_machine("heartbeat", payload);
        let ms = st.heartbeat_ms;
        st.heartbeat_timer = Some(self.after(st, ms, |c, st, id| {
            if st.heartbeat_timer.as_ref().is_some_and(|t| t.id == id) {
                st.heartbeat_timer = None;
                c.send_heartbeat(st);
            }
        }));
    }

    // TD-110: the legacy repo_inventory (the shared clones), sent alongside `inventory` until T16
    // switches the gateway; removed in M2-T21.
    async fn send_repo_inventory(&self, force: bool) {
        let repos = self.workspace.inventory().await;
        let digest = inventory_digest(&repos);
        let mut st = self.lock();
        if st.stopped || (!force && digest == st.last_inventory_digest) {
            return;
        }
        st.last_inventory_digest = digest;
        self.send_machine("repo_inventory", json!({ "repos": repos }));
    }

    // ============================================================ pull scheduling

    /// Hold a slot for an assigned session until its start_session arrives (or the hold expires).
    fn hold_assignment(&self, st: &mut State, sid: Uuid) {
        if let Some(prev) = st.assignments.remove(&sid) {
            prev.cancel();
        }
        let ms = self.config.assignment_hold_ms;
        let t = self.after(st, ms, move |c, st, id| {
            if !st.assignments.get(&sid).is_some_and(|t| t.id == id) {
                return;
            }
            st.assignments.remove(&sid);
            // The start_session never came: the slot is free again.
            c.maybe_request_work(st);
        });
        st.assignments.insert(sid, t);
    }

    /// Drop an assignment's hold. Returns whether one existed.
    fn release_assignment(&self, st: &mut State, sid: &Uuid) -> bool {
        match st.assignments.remove(sid) {
            Some(t) => {
                t.cancel();
                true
            }
            None => false,
        }
    }

    /// A start_session was refused: release its hold and re-arm the pull loop. With no live
    /// process left, nothing else would ever send request_work again. `delay_ms` > 0
    /// (memory_pressure) waits before asking, so claim/refuse doesn't spin.
    fn start_refused(&self, st: &mut State, sid: &Uuid, delay_ms: u64) {
        self.release_assignment(st, sid);
        if delay_ms == 0 || st.awaiting_work.is_some() || st.work_timer.is_some() {
            self.maybe_request_work(st);
            return;
        }
        st.work_timer = Some(self.after(st, delay_ms, |c, st, id| {
            if st.work_timer.as_ref().is_some_and(|t| t.id == id) {
                st.work_timer = None;
                c.maybe_request_work(st);
            }
        }));
    }

    // TD-027: request_work is sent even under memory pressure (07 only defines the start_session
    // veto); each claim is then refused and requeued, at most once per work_poll_ms.
    fn maybe_request_work(&self, st: &mut State) {
        if st.update.holds_work() {
            // ADR-0021 §2.2: draining asks for no new work; whatever just ended may make it idle.
            self.check_drained(st);
            return;
        }
        if !st.registered || st.stopped || st.awaiting_work.is_some() || st.work_timer.is_some() {
            return;
        }
        let free = self.config.max_sessions as i64 - st.slots_in_use() as i64;
        if free <= 0 {
            return;
        }
        let res = (self.sysinfo)(&self.config.root_dir);
        self.send_machine(
            "request_work",
            json!({
                "free_slots": free,
                // 10-contracts §Inventory: the hash of the last `inventory` sent.
                "repos_digest": self.inventory.hash(),
                "cpu_free": res.cpu_free,
                "mem_free_mb": res.mem_free_mb,
            }),
        );
        st.awaiting_work = Some(self.after(st, REQUEST_WORK_TIMEOUT_MS, |c, st, id| {
            if st.awaiting_work.as_ref().is_some_and(|t| t.id == id) {
                st.awaiting_work = None;
                c.maybe_request_work(st);
            }
        }));
    }

    fn work_replied(&self, st: &mut State, delay_ms: u64) {
        if let Some(t) = st.awaiting_work.take() {
            t.cancel();
        }
        if delay_ms == 0 {
            self.maybe_request_work(st);
            return;
        }
        if let Some(t) = st.work_timer.take() {
            t.cancel();
        }
        st.work_timer = Some(self.after(st, delay_ms, |c, st, id| {
            if st.work_timer.as_ref().is_some_and(|t| t.id == id) {
                st.work_timer = None;
                c.maybe_request_work(st);
            }
        }));
    }

    // ============================================================ commands

    /// The command_id dedupe: true when the command should run (and is now in flight).
    fn dedupe(&self, st: &mut State, m: Meta) -> bool {
        let Some(cid) = m.cid else {
            return true;
        };
        let prev = self.store().ack_for(&cid.to_string()).cloned();
        if let Some(prev) = prev {
            self.send_ack(m, &prev);
            return false;
        }
        // Still being executed (e.g. a start_session preparing its worktree): its ack follows.
        if st.in_flight.contains(&cid) {
            return false;
        }
        st.in_flight.insert(cid);
        true
    }

    /// The TS `.catch`: a command that failed before it was acked is refused `error: …`.
    fn failed(&self, st: &mut State, m: Meta, e: &str) {
        self.log(&format!("{} failed: {e}", m.kind));
        if m.cid.is_some() && !self.has_ack(m.cid) {
            self.finish(m, false, Some(&format!("error: {}", err_text(e))));
            if m.kind == "start_session" {
                self.start_refused(st, &m.sid, 0);
            }
        }
    }

    /// A command that runs (or starts its async part) without an `await` before its ack.
    fn sync_command(
        &self,
        st: &mut State,
        m: Meta,
        f: impl FnOnce(&Core, &mut State) -> Result<(), String>,
    ) {
        if !self.dedupe(st, m) {
            return;
        }
        if let Err(e) = f(self, st) {
            self.failed(st, m, &e);
        }
        if let Some(cid) = m.cid {
            st.in_flight.remove(&cid);
        }
    }

    fn under_memory_pressure(&self) -> bool {
        (self.sysinfo)(&self.config.root_dir).mem_free_mb < self.config.min_free_mem_mb
    }

    /// Remove a session's fresh checkout. With `only`, remove just that one: the map entry is
    /// cleared only if it is still that checkout (an old visit can't drop a newer one).
    fn drop_checkout(&self, st: &mut State, sid: &Uuid, only: Option<&Checkout>) {
        let held = st.checkouts.get(sid).cloned();
        let Some(target) = only.cloned().or_else(|| held.clone()) else {
            return;
        };
        remove_checkout(&target.dir);
        if held.is_some_and(|h| h.id == target.id) {
            st.checkouts.remove(sid);
        }
    }

    /// The rest of start_session after [`Core::start_prepare`]: the worktree, then the spawn.
    async fn start_session(self: Arc<Self>, m: Meta, mut p: StartSessionPayload, starting: u64) {
        {
            // TD-181: working_copy has no default_branch yet, so the base is the clone's
            // origin/HEAD. TD-200: the ack waits for this (a first clone can outlast the
            // orchestrator's ack window).
            // R3 (TD-221): a new branch also gives the commit it starts at.
            let (wt, created_base) = match self
                .workspace
                .ensure_worktree_based(&EnsureWorktree {
                    repo: p.repo.clone(),
                    session_id: m.sid.to_string(),
                    branch: p.branch.clone(),
                    base_ref: p.base_ref.clone(),
                    default_branch: None,
                })
                .await
            {
                Ok((dir, base)) => (Ok(dir), base),
                Err(e) => (Err(e.to_string()), None),
            };
            // 06 §Attachments: download the ticket's files before the spawn (never under the
            // state lock); the prompt lists them and Claude may read their directory.
            let mut add_dirs = Vec::new();
            if wt.is_ok() && !p.attachments.is_empty() {
                let (dir, block) = self.deliver_attachments(&m, &p).await;
                if let Some(block) = block {
                    p.prompt = format!("{}\n\n{block}", p.prompt);
                }
                add_dirs.push(dir);
            } else if wt.is_ok() && p.review != Some(true) {
                // 06 §Attachments (chat): files sent with a later message land here; Claude may
                // read the directory from the start, so it needs no permission prompt for them.
                let dir = attachments::attachments_dir(&self.config.root_dir, &m.sid.to_string());
                if std::fs::create_dir_all(&dir).is_ok() {
                    add_dirs.push(dir);
                }
            }
            // R2 (07 §Worktree setup): a working agent's worktree gets the repo's setup first.
            let mut step = SetupStep::Ready(None);
            if let Ok(dir) = &wt
                && p.review != Some(true)
                && p.checkout.is_none()
            {
                step = self.worktree_setup(m, &p, starting, dir).await;
            }
            let started = match step {
                SetupStep::Ended => false,
                SetupStep::Ready(block) => {
                    if let Some(block) = block {
                        p.prompt = format!("{}\n\n{block}", p.prompt);
                    }
                    let mut st = self.lock();
                    self.start_spawn(&mut st, m, &p, starting, wt, created_base, add_dirs)
                }
            };
            if started {
                // TD-110: legacy repo_inventory refresh, removed in M2-T21.
                self.send_repo_inventory(false).await;
            }
        }
        let mut st = self.lock();
        if let Some(cid) = m.cid {
            st.in_flight.remove(&cid);
        }
    }

    /// 06 §Attachments: fetch `p.attachments` into the session's attachments dir. The block for
    /// the prompt: every file on a fresh conversation, only the newly fetched ones on a resume.
    async fn deliver_attachments(
        &self,
        m: &Meta,
        p: &StartSessionPayload,
    ) -> (PathBuf, Option<String>) {
        let (dir, delivered) = self.fetch_refs(m, &p.attachments).await;
        let resume = p.resume_claude_session_id.is_some();
        (dir, attachments::prompt_block(&delivered, resume))
    }

    /// 06 §Attachments: fetch `refs` into the session's attachments dir (within
    /// FETCH_TIMEOUT), logging what failed; each says what became of it.
    async fn fetch_refs(
        &self,
        m: &Meta,
        refs: &[AttachmentRef],
    ) -> (PathBuf, Vec<attachments::Delivered>) {
        // TD-214: nothing removes `<root>/artifacts/<session>/` yet.
        let dir = attachments::attachments_dir(&self.config.root_dir, &m.sid.to_string());
        let failed_all = |why: &str| -> Vec<attachments::Delivered> {
            refs.iter()
                .map(|a| attachments::Delivered {
                    name: attachments::safe_name(a.name.as_str()),
                    mime: a.mime.as_str().to_string(),
                    size: a.size.get(),
                    fetched: attachments::Fetched::Failed(why.into()),
                })
                .collect()
        };
        let delivered = match attachments::http_base(&self.config.orchestrator_url) {
            None => failed_all("no orchestrator URL"),
            Some(base) => {
                let client = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .unwrap_or_default();
                let fetch = attachments::fetch_all(
                    &client,
                    &base,
                    self.config.credential.as_deref(),
                    refs,
                    &dir,
                );
                match tokio::time::timeout(attachments::FETCH_TIMEOUT, fetch).await {
                    Ok(d) => d,
                    Err(_) => failed_all("the download timed out"),
                }
            }
        };
        for d in &delivered {
            if let attachments::Fetched::Failed(why) = &d.fetched {
                self.log(&format!("session {}: attachment {}: {why}", m.sid, d.name));
            }
        }
        (dir, delivered)
    }

    /// 06 §Attachments (chat): a `send_input` / `send_message` with files, already deduped and
    /// in flight: fetch them (off the state lock), append their block to `text`, then run `send`
    /// under the lock with it, acking as `sync_command` does. The live-process checks run then,
    /// so a process that exited during the download is refused as usual.
    async fn with_message_files(
        self: Arc<Self>,
        m: Meta,
        refs: Vec<AttachmentRef>,
        text: String,
        send: impl FnOnce(&Core, &mut State, String) -> Result<(), String>,
    ) {
        let (_, delivered) = self.fetch_refs(&m, &refs).await;
        let text = match attachments::message_block(&delivered) {
            Some(block) if text.is_empty() => block,
            Some(block) => format!("{text}\n\n{block}"),
            None => text,
        };
        let mut st = self.lock();
        if let Err(e) = send(&self, &mut st, text) {
            self.failed(&mut st, m, &e);
        }
        if let Some(cid) = m.cid {
            st.in_flight.remove(&cid);
        }
    }

    /// The part of start_session before the worktree: refusals, supersede, `starting`.
    fn start_prepare(&self, st: &mut State, m: Meta, p: &StartSessionPayload) -> Option<u64> {
        let sid = m.sid;
        let token = m.token;
        let live = st.live.entry(sid).or_default();
        let starting_id = live.starting;
        let current = st.live_agent(&sid);
        let current_token = current
            .and_then(|id| st.agents.get(&id))
            .map(|a| a.fencing_token);
        let starting_token = starting_id
            .and_then(|id| st.startings.get(&id))
            .map(|s| s.fencing_token);
        if current_token.is_some_and(|t| t > token) || starting_token.is_some_and(|t| t > token) {
            self.finish(m, false, Some("stale_fencing_token"));
            self.start_refused(st, &sid, 0);
            return None;
        }
        let holds_slot =
            current.is_some() || starting_id.is_some() || st.assignments.contains_key(&sid);
        if !holds_slot && st.slots_in_use() as u64 >= self.config.max_sessions {
            self.finish(m, false, Some("max_sessions"));
            self.start_refused(st, &sid, 0);
            return None;
        }
        if self.under_memory_pressure() {
            self.log(&format!(
                "session {sid}: refusing start (memory_pressure: {} MB available < CONDUCTOR_MIN_FREE_MEM_MB={})",
                (self.sysinfo)(&self.config.root_dir).mem_free_mb,
                self.config.min_free_mem_mb
            ));
            self.finish(m, false, Some("memory_pressure"));
            let poll = self.config.work_poll_ms;
            self.start_refused(st, &sid, poll);
            return None;
        }
        self.release_assignment(st, &sid);
        // A new agent start means any entry step's checks are over: drop a checkout an older
        // visit left behind.
        if let Some(stale) = st.checkouts.get(&sid).cloned()
            && stale.token <= token
        {
            self.drop_checkout(st, &sid, Some(&stale));
        }
        if let Some(cur) = current {
            let old = st.agents.get(&cur).map(|a| a.command_id);
            if let Some(old) = old {
                // A newer start for the same session supersedes the running process.
                self.log(&format!(
                    "session {sid}: start {} supersedes {old}",
                    p.command_id
                ));
                self.stop_agent(st, cur, &format!("superseded by start {}", p.command_id));
            }
        }
        if let Some(sid_starting) = starting_id
            && let Some(s) = st.startings.get_mut(&sid_starting)
        {
            // BUG-1: an older start is still preparing its worktree. It must not spawn: it sees
            // `superseded` before spawning and is refused.
            let old = s.command_id;
            s.superseded = true;
            s.cancel.cancel();
            self.log(&format!(
                "session {sid}: start {} supersedes {old}",
                p.command_id
            ));
        }
        let id = st.next();
        st.startings.insert(
            id,
            Starting {
                command_id: p.command_id,
                fencing_token: token,
                cancelled: false,
                superseded: false,
                acked: false,
                cancel: CancelToken::new(),
            },
        );
        st.live.entry(sid).or_default().starting = Some(id);
        Some(id)
    }

    /// Clear `starting` (if it is still this one) and forget it.
    fn end_starting(&self, st: &mut State, sid: &Uuid, id: u64) -> Option<Starting> {
        if let Some(l) = st.live.get_mut(sid)
            && l.starting == Some(id)
        {
            l.starting = None;
        }
        st.startings.remove(&id)
    }

    /// The part of start_session after the worktree. True when a process was started.
    #[allow(clippy::too_many_arguments)]
    fn start_spawn(
        &self,
        st: &mut State,
        m: Meta,
        p: &StartSessionPayload,
        starting: u64,
        wt: Result<PathBuf, String>,
        created_base: Option<SessionBase>,
        add_dirs: Vec<PathBuf>,
    ) -> bool {
        match self.start_spawn_inner(st, m, p, starting, wt, created_base, add_dirs) {
            Ok(started) => started,
            Err(e) => {
                let acked = self.start_acked(st, starting);
                self.end_starting(st, &m.sid, starting);
                let reason = format!("start_failed: {}", err_text(&e));
                self.start_ended(st, m, acked, &reason);
                self.start_refused(st, &m.sid, 0);
                false
            }
        }
    }

    /// The checks before a spawn (and, R2, before an early-acked worktree setup): the worktree is
    /// not another session's, the start was not superseded or killed, and a resumed conversation
    /// is on this machine. False: the start has been ended (refused, or `exit` once acked).
    fn start_validate(
        &self,
        st: &mut State,
        m: Meta,
        p: &StartSessionPayload,
        starting_id: u64,
        worktree: &Path,
    ) -> Result<bool, String> {
        let sid = m.sid;
        // ADR-0008: a reopened session reuses the earlier session's worktree. Never while a
        // process of another session still runs in it.
        if worktree != self.workspace.worktree_path(&sid.to_string()) {
            let others: Vec<(String, String)> = self
                .store()
                .sessions()
                .iter()
                .map(|(id, s)| (id.clone(), s.worktree_path.clone()))
                .collect();
            let busy = others.into_iter().find(|(id, path)| {
                *id != sid.to_string()
                    && same_worktree(Path::new(path), worktree)
                    && Uuid::parse_str(id).is_ok_and(|u| st.is_busy(&u))
            });
            if let Some((id, _)) = busy {
                return Err(format!(
                    "worktree {} is in use by session {id}",
                    worktree.display()
                ));
            }
            self.log(&format!(
                "session {sid}: reusing worktree {} (branch {})",
                worktree.display(),
                p.branch
            ));
        }
        let starting = st
            .startings
            .get(&starting_id)
            .cloned()
            .ok_or("lost start")?;
        // BUG-1: superseded or killed while the worktree was prepared: never spawn.
        if starting.superseded || starting.cancelled {
            self.end_starting(st, &sid, starting_id);
            let why = if starting.superseded {
                "superseded"
            } else {
                "killed"
            };
            self.start_ended(st, m, starting.acked, why);
            self.release_assignment(st, &sid);
            return Ok(false);
        }
        // A resume whose conversation isn't here (it ran on another machine): `claude --resume`
        // would exit 1. Refuse; apply forgets the id and the re-claim starts a fresh one.
        let has = if runtime_of(p) == AgentRuntime::Codex {
            &self.codex_has_thread
        } else {
            &self.has_conversation
        };
        if let Some(resume_id) = &p.resume_claude_session_id
            && !has(worktree, resume_id)
        {
            self.log(&format!(
                "session {sid}: refusing start {} ({NO_CONVERSATION_REASON}: Claude conversation {resume_id} is not on this machine)",
                p.command_id
            ));
            self.end_starting(st, &sid, starting_id);
            self.start_ended(st, m, starting.acked, NO_CONVERSATION_REASON);
            self.start_refused(st, &sid, 0);
            return Ok(false);
        }
        Ok(true)
    }

    /// R2: an early-acked start, recorded as an agent without a pid while its worktree setup
    /// runs, so a daemon restart before the spawn reports its `exit {signal: daemon_restart}`
    /// (the startup sweep) instead of leaving the orchestrator waiting. The spawn overwrites it.
    fn record_preparing(&self, m: Meta, p: &StartSessionPayload, wt: &Path) {
        let mut store = self.store();
        let prior = store.session(&m.sid.to_string()).cloned();
        let rec = AgentRecord {
            command_id: p.command_id.to_string(),
            fencing_token: m.token,
            pid: None,
            claude_session_id: None,
            started_at: None,
            runtime: None,
        };
        let s = PersistedSession {
            ticket_id: p.ticket_id.to_string(),
            repo: p.repo.clone(),
            worktree_path: wt.to_string_lossy().into_owned(),
            branch: p.branch.clone(),
            port_range: prior.as_ref().and_then(|x| x.port_range),
            claude_session_id: prior.as_ref().and_then(|x| x.claude_session_id.clone()),
            last_used_at: now_ms(),
            agent: Some(Some(rec)),
            base: prior.and_then(|x| x.base),
        };
        if let Err(e) = store.put_session(&m.sid.to_string(), s) {
            self.log(&format!("store: {e}"));
        }
    }

    /// R2: this start was acked before its worktree setup.
    fn start_acked(&self, st: &State, starting_id: u64) -> bool {
        st.startings.get(&starting_id).is_some_and(|s| s.acked)
    }

    /// A start ended without a process: a refusal ack, or (R2: once acked early for a worktree
    /// setup) an `exit` for its command with `reason` as the stderr tail.
    fn start_ended(&self, st: &State, m: Meta, acked: bool, reason: &str) {
        if !acked {
            self.finish(m, false, Some(reason));
            return;
        }
        let Some(cid) = m.cid else {
            return;
        };
        // The restart record of `record_preparing` is no longer needed.
        {
            let mut store = self.store();
            if let Some(s) = store.session(&m.sid.to_string()).cloned()
                && matches!(&s.agent, Some(Some(a)) if a.command_id == cid.to_string() && a.pid.is_none())
            {
                let _ = store.put_session(
                    &m.sid.to_string(),
                    PersistedSession {
                        agent: Some(None),
                        ..s
                    },
                );
            }
        }
        let tail: String = js_head_utf16(reason, STDERR_TAIL_CHARS).to_string();
        self.emit(
            st,
            m.sid,
            m.token,
            json!({
                "kind": "exit",
                "data": { "command_id": cid, "code": null, "signal": null, "stderr_tail": tail },
            }),
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn start_spawn_inner(
        &self,
        st: &mut State,
        m: Meta,
        p: &StartSessionPayload,
        starting_id: u64,
        wt: Result<PathBuf, String>,
        created_base: Option<SessionBase>,
        add_dirs: Vec<PathBuf>,
    ) -> Result<bool, String> {
        let sid = m.sid;
        let token = m.token;
        let worktree = wt?;
        if !self.start_validate(st, m, p, starting_id, &worktree)? {
            return Ok(false);
        }
        let starting = st
            .startings
            .get(&starting_id)
            .cloned()
            .ok_or("lost start")?;
        let range = self.allocate_ports(st, &sid)?;
        let tools = resolve_tool_policy(&p.tools).map_err(|e| e.to_string())?;
        let append =
            build_append_system_prompt(self.workspace.read_claude_md(&worktree).as_deref());
        let resume = p.resume_claude_session_id.is_some();
        // ADR-0051: the runtime the orchestrator routed this conversation to.
        let runtime = runtime_of(p);
        let driver = match runtime {
            AgentRuntime::Claude => self.driver.clone(),
            AgentRuntime::Codex => self
                .codex_driver
                .clone()
                .ok_or("codex is not installed on this machine")?,
        };
        let claude_session_id = p
            .resume_claude_session_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let review = p.review == Some(true);
        // Persist the (pre-assigned) Claude session id before spawning (ADR-0005 §Spawn).
        // ADR-0009: a requirements reviewer's conversation is not the session's.
        {
            let mut store = self.store();
            let prior = store.session(&sid.to_string()).cloned();
            let stored_id = if review {
                prior.as_ref().and_then(|x| x.claude_session_id.clone())
            } else {
                Some(claude_session_id.clone())
            };
            // R3 (TD-221): the base recorded when this daemon created the branch: this
            // session's, else the one it just created, else (ADR-0008 reopen) an earlier
            // session's on the same repo and branch.
            let base = prior
                .as_ref()
                .and_then(|x| x.base.clone())
                .or(created_base)
                .or_else(|| {
                    store
                        .sessions()
                        .values()
                        .find(|x| x.repo == p.repo && x.branch == p.branch && x.base.is_some())
                        .and_then(|x| x.base.clone())
                });
            store
                .put_session(
                    &sid.to_string(),
                    PersistedSession {
                        ticket_id: p.ticket_id.to_string(),
                        repo: p.repo.clone(),
                        worktree_path: worktree.to_string_lossy().into_owned(),
                        branch: p.branch.clone(),
                        port_range: Some(range),
                        claude_session_id: stored_id,
                        last_used_at: now_ms(),
                        agent: None,
                        base,
                    },
                )
                .map_err(|e| e.to_string())?;
        }
        let mut env: BTreeMap<String, String> = p.env.clone();
        env.extend(port_env(range));
        env.extend(self.git_env());
        let mut opts = DriverStartOptions::new(
            worktree.clone(),
            p.prompt.clone(),
            tools,
            claude_session_id.clone(),
            resume,
        );
        opts.runtime = runtime;
        opts.env = env;
        opts.append_system_prompt = Some(append);
        opts.model = p.model.clone();
        opts.max_turns = p
            .max_turns
            .map(|n| u32::try_from(n.get()).unwrap_or(u32::MAX));
        // 09 §Budgets: the session's remaining budget, the CLI's own hard stop. U-018: the CLI
        // caps what this process spends (not the cumulative total a resume reports), so the
        // remaining budget is right for a resume too. 0 would stop at once: the engine routes an
        // over-budget session to a human before starting it, so omit it rather than pass 0.
        opts.max_budget_usd = p.max_budget_usd.filter(|v| *v > 0.0);
        // ADR-0009: a reviewer runs in dontAsk (the driver forces the mode).
        opts.review = review;
        // R7: a read-only-shell state (bash_readonly, no write alias) also runs in dontAsk.
        opts.dont_ask = forces_dont_ask(&p.tools);
        // ADR-0029: the user's MCP servers the agent gets (absent = only conductor's).
        opts.mcp = p.mcp.clone();
        // ADR-0011: the names complete_state accepts.
        opts.transitions = (!p.transitions.is_empty()).then(|| p.transitions.clone());
        // 06 §Attachments: the dir the ticket's files were downloaded to, and where the agent's
        // `attach_file` uploads go (the driver gives a reviewer none).
        let mut roots = vec![worktree.clone(), std::env::temp_dir()];
        roots.extend(add_dirs.iter().cloned());
        opts.add_dirs = add_dirs;
        opts.attach = attachments::http_base(&self.config.orchestrator_url).map(|base| {
            attachments::upload::AttachTarget {
                base,
                credential: self.config.credential.clone(),
                session_id: sid.to_string(),
                roots,
            }
        });
        // ADR-0038: a state with the `pages` tool gets `publish_page` (posting to the same server).
        opts.publish_pages = p.tools.iter().any(|t| t == "pages");
        // ADR-0047: a state with the `memory` tool gets `save_memory` (posting to the same server).
        opts.save_memories = p.tools.iter().any(|t| t == "memory");
        // R4: a working agent gets `run_gate` (the driver lists it when a transition runs checks).
        opts.run_gate = opts
            .attach
            .clone()
            .filter(|_| !review)
            .map(|t| self.run_gate_hook(sid, token, t));
        // 10-contracts §Set branch: a working agent may rename its branch when asked to.
        opts.set_branch = opts
            .attach
            .clone()
            .filter(|_| !review)
            .map(|t| self.set_branch_hook(sid, t));
        // ADR-0039: skip permissions, for a working agent only (the driver ignores it for a
        // reviewer, which keeps dontAsk).
        opts.skip_permissions =
            !review && p.permission_mode.as_deref() == Some(SKIP_PERMISSION_MODE);
        let session = driver.start(opts).map_err(|e| e.to_string())?;
        let aid = st.next();
        // The listener only queues: a driver may call it inside `on` (the CLI driver hands the
        // first listener its backlog there), and this section holds the state lock. One task per
        // process handles its events in order; `exit` is the last.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<DriverEvent>();
        let listener = session.on(Arc::new(move |ev: &DriverEvent| {
            let _ = tx.send(ev.clone());
        }));
        let weak = self.me.clone();
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                let Some(c) = weak.upgrade() else {
                    return;
                };
                let mut st = c.lock();
                let exit = matches!(ev, DriverEvent::Exit { .. });
                c.on_driver_event(&mut st, sid, aid, &ev);
                if matches!(ev, DriverEvent::TurnEnd { .. }) {
                    // ADR-0021: a turn that parked may be the last work a drain waits for.
                    c.check_drained(&mut st);
                }
                if exit {
                    return;
                }
            }
        });
        st.agents.insert(
            aid,
            AgentProc {
                sid,
                command_id: p.command_id,
                fencing_token: token,
                claude_session_id: claude_session_id.clone(),
                runtime,
                review,
                session: session.clone(),
                listener: Some(listener),
                completed: false,
                ask_pending: false,
                nudged: false,
                turn_over: false,
                background_tasks: 0,
                usage_limited: false,
                last_output: String::new(),
                stderr_tail: String::new(),
                exited: false,
                kill_requested: false,
                end_timer: None,
                interrupt: None,
            },
        );
        let starting = self.end_starting(st, &sid, starting_id).unwrap_or(starting);
        let prev = st.live.get(&sid).and_then(|l| l.agent);
        if let Some(prev) = prev
            && prev != aid
            && st
                .agents
                .get(&prev)
                .is_some_and(|a| !a.exited && a.fencing_token <= token)
        {
            // Defensive (BUG-1): never drop a live process from `live` without killing it.
            self.stop_agent(st, prev, &format!("superseded by start {}", p.command_id));
        }
        st.live.entry(sid).or_default().agent = Some(aid);
        {
            // BUG-1b: the startup sweep needs the pid, the Claude session id and the start time
            // to recognise this process; without a readable start time it is never a target.
            let pid = session.pid();
            let info = pid.and_then(|p| (self.proc_info)(p));
            if let (Some(pid), None) = (pid, &info) {
                self.log(&format!(
                    "session {sid}: cannot read start time of process {pid}; not tracked for the orphan sweep"
                ));
            }
            let mut store = self.store();
            if let Some(persisted) = store.session(&sid.to_string()).cloned() {
                let mut rec = AgentRecord {
                    command_id: p.command_id.to_string(),
                    fencing_token: token,
                    pid: None,
                    claude_session_id: None,
                    started_at: None,
                    runtime: None,
                };
                if let (Some(pid), Some(info)) = (pid, info) {
                    rec.pid = Some(pid);
                    rec.claude_session_id = Some(claude_session_id.clone());
                    rec.started_at = Some(info.started_at_ms);
                    // ADR-0051: the sweep's Codex rule (no session id in its argv).
                    rec.runtime =
                        (runtime == AgentRuntime::Codex).then(|| runtime.as_str().to_string());
                }
                let _ = store.put_session(
                    &sid.to_string(),
                    PersistedSession {
                        agent: Some(Some(rec)),
                        ..persisted
                    },
                );
            }
        }
        if !starting.acked {
            self.finish(m, true, None);
        }
        self.emit(
            st,
            sid,
            token,
            json!({
                "kind": "started",
                "data": {
                    "command_id": p.command_id,
                    "worktree_path": worktree.to_string_lossy(),
                    "branch": p.branch,
                    "port_range": { "base": range.base, "count": range.count },
                },
            }),
        );
        if starting.cancelled {
            self.stop_agent(st, aid, "killed while starting");
        }
        Ok(true)
    }

    /// ADR-0023 / 10-contracts §Permission prompts: resolve the held call `request_id` of the
    /// session's live process, at most once. Already resolved by a decision → accepted, ignored.
    /// Not held → `unknown_permission_request`.
    fn permission_decision(
        &self,
        st: &mut State,
        m: Meta,
        p: PermissionDecisionPayload,
    ) -> Result<(), String> {
        let request_id = p.request_id.to_string();
        let agent = st.live_agent(&m.sid);
        let result = match agent.and_then(|id| st.agents.get(&id)) {
            Some(a) => a.session.resolve_permission(
                &request_id,
                PermissionDecision {
                    behavior: p.behavior,
                    scope: p.scope,
                    message: p.message.as_ref().map(|x| x.to_string()),
                    rule: p.rule.as_ref().map(|x| x.to_string()),
                },
            ),
            None => PermissionResolution::Unknown,
        };
        if result == PermissionResolution::Unknown {
            self.finish(m, false, Some("unknown_permission_request"));
            return Ok(());
        }
        if result == PermissionResolution::Resolved
            && let Some(id) = agent
        {
            st.sent_permissions
                .retain(|s| !(s.agent == id && s.request_id == request_id));
            let behavior = serde_json::to_value(p.behavior)
                .ok()
                .and_then(|v| v.as_str().map(String::from))
                .unwrap_or_default();
            let scope = serde_json::to_value(p.scope)
                .ok()
                .and_then(|v| v.as_str().map(String::from))
                .unwrap_or_default();
            let what = if behavior == "allow" {
                format!("allowed ({scope})")
            } else {
                "denied".into()
            };
            if let Some(a) = st.agents.get(&id) {
                let text =
                    format!("conductor: permission request {request_id}: {what} on the board");
                self.send_output(st, m.sid, a.fencing_token, "debug", &text);
            }
        }
        self.finish(m, true, None);
        Ok(())
    }

    fn on_driver_event(&self, st: &mut State, sid: Uuid, aid: u64, ev: &DriverEvent) {
        let Some(a) = st.agents.get_mut(&aid) else {
            return;
        };
        let token = a.fencing_token;
        match ev {
            DriverEvent::ClaudeSessionId { id } => {
                // ADR-0051: a Codex thread id is the server's, not the one pre-assigned at spawn:
                // keep it (spend, the store's resume id) when it differs.
                let runtime = a.runtime;
                if *id != a.claude_session_id {
                    a.claude_session_id = id.clone();
                    let review = a.review;
                    let command_id = a.command_id.to_string();
                    let mut store = self.store();
                    if let Some(mut s) = store.session(&sid.to_string()).cloned() {
                        if !review {
                            s.claude_session_id = Some(id.clone());
                        }
                        if let Some(Some(rec)) = s.agent.as_mut()
                            && rec.command_id == command_id
                            && rec.claude_session_id.is_some()
                        {
                            rec.claude_session_id = Some(id.clone());
                        }
                        let _ = store.put_session(&sid.to_string(), s);
                    }
                }
                self.emit(
                    st,
                    sid,
                    token,
                    json!({
                        "kind": "claude_session_id",
                        "data": { "id": id, "runtime": runtime.as_str() },
                    }),
                );
            }
            DriverEvent::RateLimit {
                windows,
                rejected,
                resets_at,
            } => {
                self.usage.observe(
                    a.runtime,
                    windows,
                    *rejected,
                    resets_at.as_deref(),
                    SystemTime::now(),
                );
            }
            DriverEvent::Output { stream, text } => {
                // ADR-0049: the agent is working, so a turn is running (also one the CLI started
                // by itself, e.g. when a background job finished).
                if matches!(
                    stream,
                    OutputStream::Assistant | OutputStream::ToolUse | OutputStream::ToolResult
                ) {
                    a.turn_over = false;
                }
                match stream {
                    OutputStream::Assistant => {
                        let joined = if a.last_output.is_empty() {
                            text.clone()
                        } else {
                            format!("{}\n{text}", a.last_output)
                        };
                        a.last_output = js_tail_utf16(&joined, NO_OUTCOME_OUTPUT_CHARS).to_string();
                    }
                    OutputStream::Stderr => a.stderr_tail = append_tail(&a.stderr_tail, text),
                    _ => {}
                }
                self.send_output(st, sid, token, stream.as_str(), text);
            }
            DriverEvent::AskUser {
                question,
                options,
                proposed_checks,
            } => {
                a.ask_pending = true;
                // Questions UX: the options travel as given (absent when none).
                let mut data = json!({ "question": question });
                if let Some(o) = options {
                    data["options"] = json!(o);
                }
                if let Some(c) = proposed_checks {
                    data["proposed_checks"] = c.clone();
                }
                self.emit(st, sid, token, json!({ "kind": "ask_user", "data": data }));
            }
            DriverEvent::PermissionRequest {
                request_id,
                tool,
                input,
                suggestions,
                tool_use_id,
                expires_at,
            } => {
                // ADR-0023: durable like a session_event (buffered, replayed, deduped on seq);
                // the request_id is the idempotency key end to end.
                let msg_id = Uuid::new_v4();
                st.sent_permissions.push(SentPermission {
                    msg_id,
                    agent: aid,
                    request_id: request_id.clone(),
                });
                let mut payload = json!({
                    "request_id": request_id,
                    "session_id": sid,
                    "tool": tool,
                    "input": input,
                    "expires_at": expires_at,
                });
                if let Some(s) = suggestions {
                    payload["suggestions"] = json!(s);
                }
                if let Some(t) = tool_use_id {
                    payload["tool_use_id"] = json!(t);
                }
                match wire(payload) {
                    Ok(payload) => self.push_durable(
                        st,
                        DurableMessage::PermissionRequest {
                            msg_id,
                            session_id: sid,
                            fencing_token: token,
                            payload,
                        },
                    ),
                    Err(e) => self.log(&format!("bug: an invalid permission_request: {e}")),
                }
                let text = format!(
                    "conductor: {tool} needs permission; asked on the board (request {request_id}, expires {expires_at})"
                );
                self.send_output(st, sid, token, "debug", &text);
            }
            DriverEvent::CompleteState {
                result,
                transition,
                reason,
            } => {
                if a.review && a.completed {
                    return;
                }
                a.completed = true;
                let mut data = json!({ "result": result });
                if let Some(t) = transition {
                    data["transition"] = json!(t);
                }
                if let Some(r) = reason {
                    data["reason"] = json!(r);
                }
                self.emit(
                    st,
                    sid,
                    token,
                    json!({ "kind": "complete_state", "data": data }),
                );
            }
            DriverEvent::Spend { total_usd, usage } => {
                let data = json!({
                    "claude_session_id": a.claude_session_id,
                    "total_usd": total_usd,
                    "usage": {
                        "input_tokens": usage.input_tokens,
                        "output_tokens": usage.output_tokens,
                        "cache_read_tokens": usage.cache_read_tokens,
                        "cache_creation_tokens": usage.cache_creation_tokens,
                    },
                });
                self.emit(st, sid, token, json!({ "kind": "spend", "data": data }));
            }
            DriverEvent::ReviewFailure { kind, reason } => {
                if !a.review || a.completed || a.exited {
                    return;
                }
                a.completed = true;
                let failure = json!({"kind": kind, "reason": reason});
                let data = json!({"last_output": "", "review_failure": failure});
                self.emit(st, sid, token, json!({"kind": "no_outcome", "data": data}));
            }
            DriverEvent::TurnEnd { subtype, .. } => {
                a.turn_over = true;
                // ADR-0049: the turn a human interrupted has ended: deliver their message now. Its
                // turn owes the outcome, so this one is neither nudged nor parked.
                if let Some(pending) = a.interrupt.take() {
                    pending.timer.cancel();
                    if a.completed || a.ask_pending {
                        let text = "conductor: message not delivered: the agent reported an outcome as it was interrupted";
                        self.send_output(st, sid, token, "debug", text);
                    } else {
                        self.deliver_interrupted(
                            st,
                            sid,
                            aid,
                            &pending.text,
                            "the interrupted step ended",
                        );
                        return;
                    }
                }
                let Some(a) = st.agents.get_mut(&aid) else {
                    return;
                };
                // ADR-0005: turn_end stays in the daemon. After complete_state → end() (kill
                // after a grace period); after ask_user → parked, alive and idle.
                if a.completed {
                    if a.end_timer.is_none() {
                        a.session.end();
                        let grace = self.config.kill_grace_ms;
                        let t = self.after(st, self.config.end_grace_ms, move |_, st, _| {
                            if let Some(a) = st.agents.get(&aid)
                                && !a.exited
                            {
                                a.session.kill(Some(Duration::from_millis(grace)));
                            }
                        });
                        if let Some(a) = st.agents.get_mut(&aid) {
                            a.end_timer = Some(t);
                        }
                    }
                } else if a.ask_pending {
                    // Parked: nothing to do.
                } else if a.usage_limited {
                    // ADR-0050: the turn failed on the usage limit. A nudge would fail the same
                    // way; the engine pauses the session (and kills this process) instead.
                    let text = "conductor: turn ended on the usage limit; not nudging";
                    self.send_output(st, sid, token, "debug", text);
                } else if a.background_tasks > 0 {
                    // ADR-0035: the agent left jobs running and ended its turn to wait for them.
                    // Not an outcome-less turn: the CLI starts a turn of its own when a job
                    // finishes, and a message written now runs as a turn at once. The nudge
                    // state is left as it is; the state's timeout bounds a job that never ends.
                    let text = format!(
                        "conductor: turn ended with {} background job(s) running; waiting for them (messages reach the agent now)",
                        a.background_tasks
                    );
                    self.send_output(st, sid, token, "debug", &text);
                } else {
                    let subtype = subtype.clone();
                    self.no_outcome(st, sid, aid, &subtype);
                }
            }
            DriverEvent::BackgroundTasks { running } => a.background_tasks = *running,
            DriverEvent::UsageLimited {
                resets_at_s,
                limit_type,
                message,
            } => {
                // Once per process: the rate_limit_event and the error result both report it.
                if a.usage_limited {
                    return;
                }
                a.usage_limited = true;
                let resets_at = resets_at_s.and_then(|s| u64::try_from(s).ok()).map(|s| {
                    crate::claude::outcome_server::iso_string(UNIX_EPOCH + Duration::from_secs(s))
                });
                // ADR-0051: which runtime hit it, and the others this daemon can run (the
                // engine restarts the state on one instead of pausing).
                let runtime = a.runtime;
                let installed =
                    |r: AgentRuntime| r == AgentRuntime::Claude || self.codex_driver.is_some();
                let alternatives: Vec<&str> = self
                    .usage
                    .alternatives(runtime, installed, SystemTime::now())
                    .into_iter()
                    .map(AgentRuntime::as_str)
                    .collect();
                let label = match runtime {
                    AgentRuntime::Claude => "Claude",
                    AgentRuntime::Codex => "Codex",
                };
                let text = match &resets_at {
                    Some(t) => format!("conductor: {label} usage limit reached; it resets at {t}"),
                    None => format!("conductor: {label} usage limit reached; reset time unknown"),
                };
                self.send_output(st, sid, token, "debug", &text);
                self.emit(
                    st,
                    sid,
                    token,
                    json!({ "kind": "usage_limited", "data": {
                        "resets_at": resets_at,
                        "limit_type": limit_type,
                        "message": message,
                        "runtime": runtime.as_str(),
                        "alternatives": alternatives,
                    } }),
                );
            }
            DriverEvent::Exit { code, signal } => {
                a.exited = true;
                if let Some(t) = a.end_timer.take() {
                    t.cancel();
                }
                if let Some(l) = a.listener.take() {
                    a.session.off(l);
                }
                let command_id = a.command_id;
                let stderr_tail = a.stderr_tail.clone();
                st.sent_permissions.retain(|s| s.agent != aid);
                let mut data = json!({ "command_id": command_id, "code": code, "signal": signal });
                if !stderr_tail.trim().is_empty() {
                    data["stderr_tail"] = json!(stderr_tail);
                }
                self.emit(st, sid, token, json!({ "kind": "exit", "data": data }));
                if let Some(l) = st.live.get_mut(&sid)
                    && l.agent == Some(aid)
                {
                    l.agent = None;
                }
                st.agents.remove(&aid);
                {
                    let mut store = self.store();
                    if let Some(s) = store.session(&sid.to_string()).cloned() {
                        let owned = s
                            .agent
                            .as_ref()
                            .and_then(|a| a.as_ref())
                            .is_some_and(|a| a.command_id == command_id.to_string());
                        let agent = if owned { Some(None) } else { s.agent.clone() };
                        let _ = store.put_session(
                            &sid.to_string(),
                            PersistedSession {
                                last_used_at: now_ms(),
                                agent,
                                ..s
                            },
                        );
                    }
                }
                self.maybe_request_work(st);
            }
        }
    }

    /// U-028 (ADR-0005 addendum): a turn ended with neither complete_state nor ask_user. The
    /// first time, nudge with one user message; if the next turn also ends without an outcome,
    /// park the session and emit `no_outcome`. A human answer (send_input) re-arms the nudge.
    fn no_outcome(&self, st: &mut State, sid: Uuid, aid: u64, subtype: &str) {
        let Some(a) = st.agents.get_mut(&aid) else {
            return;
        };
        let token = a.fencing_token;
        if !a.nudged {
            a.nudged = true;
            let session = a.session.clone();
            self.send_output(
                st,
                sid,
                token,
                "debug",
                &format!(
                    "conductor: turn ended ({subtype}) without complete_state or ask_user; nudging"
                ),
            );
            if let Err(e) = session.send_input(NO_OUTCOME_NUDGE) {
                // The process is gone; its `exit` event follows and the engine handles that.
                self.log(&format!("session {sid}: nudge not sent: {}", err_text(e)));
            }
            return;
        }
        a.ask_pending = true;
        let last_output = a.last_output.clone();
        self.send_output(
            st,
            sid,
            token,
            "debug",
            &format!(
                "conductor: turn ended ({subtype}) without an outcome after the nudge; asking a human"
            ),
        );
        self.emit(
            st,
            sid,
            token,
            json!({ "kind": "no_outcome", "data": { "last_output": last_output } }),
        );
    }

    fn send_input(&self, st: &mut State, m: Meta, p: SendInputPayload) -> Result<(), String> {
        let a = st.live_agent(&m.sid).and_then(|id| st.agents.get_mut(&id));
        let Some(a) = a.filter(|a| !a.completed) else {
            self.finish(m, false, Some("no_live_process"));
            return Ok(());
        };
        if a.session.send_input(&p.text).is_err() {
            self.finish(m, false, Some("no_live_process"));
            return Ok(());
        }
        a.ask_pending = false;
        a.nudged = false;
        a.turn_over = false;
        self.finish(m, true, None);
        Ok(())
    }

    /// ADR-0007: a human's message to the running agent, written to stdin as a user message.
    /// Only the process it was meant for (`target_command_id`, at or below the envelope token),
    /// and only while it is working. It leaves `ask_pending` and `nudged` alone (U-028).
    fn send_message(&self, st: &mut State, m: Meta, p: SendMessagePayload) -> Result<(), String> {
        let a = st.live_agent(&m.sid).and_then(|id| st.agents.get(&id));
        let Some(a) = a.filter(|a| {
            !a.completed && a.command_id == p.target_command_id && a.fencing_token <= m.token
        }) else {
            self.finish(m, false, Some("no_live_process"));
            return Ok(());
        };
        if a.ask_pending {
            self.finish(m, false, Some("agent_parked"));
            return Ok(());
        }
        let aid = st.live_agent(&m.sid).unwrap_or_default();
        if p.interrupt == Some(true) {
            return self.interrupt_and_send(st, m, aid, p.text);
        }
        let Some(a) = st.agents.get_mut(&aid) else {
            self.finish(m, false, Some("no_live_process"));
            return Ok(());
        };
        if a.session.send_message(&p.text).is_err() {
            self.finish(m, false, Some("no_live_process"));
            return Ok(());
        }
        // A message to an idle process starts a turn (ADR-0035); mid-turn this changes nothing.
        a.turn_over = false;
        self.finish(m, true, None);
        Ok(())
    }

    /// ADR-0049 ("Interrupt & send"): stop the tool the agent is running, then write the text once
    /// the interrupted turn ends (`TurnEnd`), with a note saying it was stopped. An idle agent
    /// (its turn over, e.g. waiting on background jobs) has nothing to stop: the text is written
    /// at once, as a plain message. If the turn hasn't ended after `interrupt_grace_ms` (an old CLI
    /// ignoring the request), the text is written anyway. A second interrupt while one is held
    /// joins its text.
    fn interrupt_and_send(
        &self,
        st: &mut State,
        m: Meta,
        aid: u64,
        text: String,
    ) -> Result<(), String> {
        let sid = m.sid;
        let Some(a) = st.agents.get_mut(&aid) else {
            self.finish(m, false, Some("no_live_process"));
            return Ok(());
        };
        let token = a.fencing_token;
        if let Some(pending) = a.interrupt.as_mut() {
            pending.text = format!("{}\n\n{text}", pending.text);
            self.finish(m, true, None);
            return Ok(());
        }
        if a.turn_over {
            if a.session.send_message(&text).is_err() {
                self.finish(m, false, Some("no_live_process"));
                return Ok(());
            }
            a.turn_over = false;
            self.finish(m, true, None);
            return Ok(());
        }
        if a.session.interrupt().is_err() {
            self.finish(m, false, Some("no_live_process"));
            return Ok(());
        }
        let grace = self.config.interrupt_grace_ms;
        let timer = self.after(st, grace, move |core, st, id| {
            let Some(a) = st.agents.get_mut(&aid) else {
                return;
            };
            if a.interrupt.as_ref().is_none_or(|p| p.timer.id != id) {
                return;
            }
            let Some(pending) = a.interrupt.take() else {
                return;
            };
            core.deliver_interrupted(
                st,
                sid,
                aid,
                &pending.text,
                "the interrupted step did not end in time",
            );
        });
        if let Some(a) = st.agents.get_mut(&aid) {
            a.interrupt = Some(PendingInterrupt { text, timer });
        }
        self.send_output(
            st,
            sid,
            token,
            "debug",
            "conductor: interrupting the agent's running step for a human message",
        );
        self.finish(m, true, None);
        Ok(())
    }

    /// ADR-0049: write a held message after its interrupt, with the note. `why` goes in the debug
    /// line. Leaves `nudged` and `ask_pending` alone, like any message (ADR-0007).
    fn deliver_interrupted(&self, st: &mut State, sid: Uuid, aid: u64, text: &str, why: &str) {
        let Some(a) = st.agents.get_mut(&aid) else {
            return;
        };
        let token = a.fencing_token;
        let delivered = a.session.send_message(&interrupted_text(text)).is_ok();
        if delivered {
            a.turn_over = false;
        }
        let line = if delivered {
            format!("conductor: {why}; message sent to the agent")
        } else {
            format!("conductor: {why}; message not delivered (the process has exited)")
        };
        self.send_output(st, sid, token, "debug", &line);
    }

    fn command_runner(&self, st: &mut State) -> Arc<dyn CommandRunner> {
        st.runner
            .get_or_insert_with(|| (self.create_runner)(self.config.max_concurrent_builds as usize))
            .clone()
    }

    fn run_cmd(&self, st: &mut State, m: Meta, p: RunCmdPayload) -> Result<(), String> {
        let sid = m.sid;
        let token = m.token;
        let s = self.store().session(&sid.to_string()).cloned();
        let Some(s) = s.filter(|s| Path::new(&s.worktree_path).exists()) else {
            self.finish(m, false, Some("unknown_session"));
            return Ok(());
        };
        let wt = PathBuf::from(&s.worktree_path);
        let (cwd, inside) = resolve_inside(&wt, p.cwd.as_deref());
        if !inside {
            self.finish(m, false, Some("invalid_cwd"));
            return Ok(());
        }
        if self.under_memory_pressure() {
            self.finish(m, false, Some("memory_pressure"));
            return Ok(());
        }
        let runner = self.command_runner(st);
        let range = match self.allocate_ports(st, &sid) {
            Ok(r) => r,
            Err(e) => {
                self.finish(m, false, Some(&format!("error: {}", err_text(e))));
                return Ok(());
            }
        };
        let cancel = CancelToken::new();
        st.live.entry(sid).or_default().cmds.insert(
            p.command_id,
            RunningCmd {
                fencing_token: token,
                cancel: cancel.clone(),
            },
        );
        self.finish(m, true, None);
        self.touch(&sid);
        let Some(core) = self.arc() else {
            return Ok(());
        };
        tokio::spawn(async move {
            let started = Instant::now();
            let mut out = RunOutcome::default();
            let r = core
                .run_cmd_work(&mut out, sid, token, &p, &s, &cwd, range, runner, cancel)
                .await;
            let mut data = match r {
                Ok(r) => json!({
                    "exit_code": r.exit_code,
                    "signal": r.signal,
                    "timed_out": r.timed_out,
                    "duration_ms": r.duration_ms,
                    "output_tail": r.output_tail,
                }),
                Err(e) => json!({
                    "exit_code": null,
                    "signal": null,
                    "timed_out": false,
                    "duration_ms": started.elapsed().as_millis() as u64,
                    "output_tail": format!("conductor: command could not be spawned: {}", err_text(e)),
                }),
            };
            data["command_id"] = json!(p.command_id);
            data["head_sha"] = json!(out.head_sha);
            if let Some(d) = out.dirty {
                data["dirty"] = json!(d);
            }
            if out.setup_failed {
                data["setup_failed"] = json!(true);
            }
            if let Some(c) = &out.setup_cmd {
                data["setup_cmd"] = json!(c);
            }
            if let Some(v) = out.setup_on_base {
                data["setup_on_base"] = json!(v.as_str());
            }
            if let Some(b) = &out.base_ref {
                data["base_ref"] = json!(b);
            }
            if let Some(why) = &out.not_run {
                data["not_run"] = json!(why);
            }
            if out.no_commits {
                data["no_commits"] = json!(true);
            }
            if let Some(why) = &out.skipped {
                data["skipped"] = json!(why);
            }
            let mut st = core.lock();
            if let Some(l) = st.live.get_mut(&sid) {
                l.cmds.remove(&p.command_id);
            }
            core.emit(&st, sid, token, json!({ "kind": "cmd_exit", "data": data }));
        });
        Ok(())
    }

    /// The command as the runner gets it.
    #[allow(clippy::too_many_arguments)]
    fn exec_opts(
        &self,
        sid: Uuid,
        token: i64,
        p: &RunCmdPayload,
        s: &PersistedSession,
        range: PortRange,
        cancel: &CancelToken,
        cmd: &str,
        at: &Path,
    ) -> RunCommandOptions {
        let mut env = BTreeMap::new();
        env.insert("CONDUCTOR_SESSION_ID".into(), sid.to_string());
        env.insert("CONDUCTOR_TICKET_ID".into(), s.ticket_id.clone());
        env.extend(port_env(range));
        env.extend(self.git_env());
        let mut o = self.cmd_opts(p.command_id, sid, token, cmd, at, cancel, env);
        o.timeout = p.timeout_ms.map(|ms| Duration::from_millis(ms.get()));
        o
    }

    /// A command through the runner (and so the build semaphore), its output and `build_slot`
    /// waits reported on the session.
    #[allow(clippy::too_many_arguments)]
    fn cmd_opts(
        &self,
        command_id: Uuid,
        sid: Uuid,
        token: i64,
        cmd: &str,
        at: &Path,
        cancel: &CancelToken,
        env: BTreeMap<String, String>,
    ) -> RunCommandOptions {
        let mut o = RunCommandOptions::new(command_id, sid, cmd, at);
        o.env = env;
        o.cancel = Some(cancel.clone());
        let weak = self.me.clone();
        o.on_output = Some(Arc::new(move |c: CommandOutputChunk| {
            if let Some(core) = weak.upgrade() {
                let st = core.lock();
                core.send_output(&st, sid, token, c.stream.as_str(), &c.text);
            }
        }));
        let weak = self.me.clone();
        o.on_waiting_for_slot = Some(Arc::new(move |waiting: bool| {
            if let Some(core) = weak.upgrade() {
                let st = core.lock();
                core.emit(
                    &st,
                    sid,
                    token,
                    json!({ "kind": "build_slot", "data": { "waiting": waiting } }),
                );
            }
        }));
        o
    }

    /// A failed setup, run once more on the base branch's tip (05 §Requirements to enter a
    /// column, "Setup failures"): whose problem it is, and the base branch. `exec` runs a command
    /// through the runner; a cancel makes the verdict `Unknown`.
    #[allow(clippy::too_many_arguments)]
    async fn base_probe<F, Fut>(
        &self,
        sid: Uuid,
        token: i64,
        wt: &Path,
        sha: &str,
        configured: Option<String>,
        exec: &F,
        cancel: &CancelToken,
    ) -> (SetupOnBase, Option<String>)
    where
        F: Fn(String, PathBuf) -> Fut,
        Fut: std::future::Future<Output = Result<CommandResult, RunError>>,
    {
        let probe = prepare_base_probe(&ProbeSetupInput {
            base: BaseCheckoutInput {
                root: self.config.root_dir.clone(),
                worktree: wt.to_path_buf(),
                env: None,
            },
            sha: sha.to_string(),
            configured,
        })
        .await;
        for line in &probe.log {
            self.debug_line(sid, token, &format!("conductor: base probe: {line}"));
        }
        let verdict = match probe.next {
            BaseProbeNext::Verdict(v) => v,
            BaseProbeNext::Run { setup, dir } => {
                let ok = matches!(
                    exec(setup, dir.clone()).await,
                    Ok(x) if x.exit_code == Some(0) && !x.timed_out
                );
                remove_checkout(&dir);
                let branch = probe.branch.clone().unwrap_or_default();
                self.debug_line(
                    sid,
                    token,
                    &if ok {
                        format!("conductor: base probe: it passes on origin/{branch}")
                    } else {
                        format!("conductor: base probe: it fails on origin/{branch} too")
                    },
                );
                if ok {
                    SetupOnBase::Pass
                } else {
                    SetupOnBase::Fail
                }
            }
        };
        let verdict = if cancel.is_cancelled() {
            SetupOnBase::Unknown
        } else {
            verdict
        };
        (verdict, probe.branch)
    }

    /// R2 (07 §Worktree setup): the repo's setup in a working agent's worktree, before Claude
    /// starts. Skipped while the marker matches. When it runs, the start is acked first (the
    /// setup can outlast the orchestrator's ack window), after the same checks as a spawn. A
    /// failure is triaged like the check checkout's and returned as the prompt's block.
    async fn worktree_setup(
        &self,
        m: Meta,
        p: &StartSessionPayload,
        starting: u64,
        wt: &Path,
    ) -> SetupStep {
        let (sid, token) = (m.sid, m.token);
        let configured: Option<String> = p.worktree_setup.clone().flatten().map(String::from);
        let (cmd, key, git_dir) = match wsetup::plan(wt, configured.as_deref()).await {
            SetupPlan::Skip(why) => {
                if why == "up to date" {
                    self.debug_line(sid, token, "conductor: worktree setup is up to date");
                }
                return SetupStep::Ready(None);
            }
            SetupPlan::Run { cmd, key, git_dir } => (cmd, key, git_dir),
        };
        let (runner, cancel) = {
            let mut st = self.lock();
            match self.start_validate(&mut st, m, p, starting, wt) {
                Ok(true) => {}
                Ok(false) => return SetupStep::Ended,
                // The spawn reports it (worktree in use): the same refusal as without a setup.
                Err(_) => return SetupStep::Ready(None),
            }
            let Some(s) = st.startings.get_mut(&starting) else {
                return SetupStep::Ready(None);
            };
            s.acked = true;
            let cancel = s.cancel.clone();
            self.finish(m, true, None);
            self.record_preparing(m, p, wt);
            (self.command_runner(&mut st), cancel)
        };
        let mut env = BTreeMap::new();
        env.insert("CONDUCTOR_SESSION_ID".to_string(), sid.to_string());
        env.insert("CONDUCTOR_TICKET_ID".to_string(), p.ticket_id.to_string());
        env.extend(self.git_env());
        env.insert(COREPACK_ENV.0.into(), COREPACK_ENV.1.into());
        let exec = |c: String, at: PathBuf| {
            let mut o = self.cmd_opts(p.command_id, sid, token, &c, &at, &cancel, env.clone());
            o.timeout = Some(WORKTREE_SETUP_TIMEOUT);
            let runner = runner.clone();
            async move { runner.run(o).await }
        };
        let (result, how) = if let Some(missing) = missing_manager(&cmd, None) {
            let r = self.not_run(sid, token, &missing);
            (r, "a package manager is missing".to_string())
        } else {
            self.debug_line(
                sid,
                token,
                &format!("conductor: worktree setup `{cmd}` before starting the agent"),
            );
            match exec(cmd.clone(), wt.to_path_buf()).await {
                Ok(r) => {
                    let how = wsetup::failure_how(&r);
                    (r, how)
                }
                Err(e) => {
                    let text = format!("the setup could not be spawned: {}", err_text(e));
                    (
                        self.not_run(sid, token, &text),
                        "it could not be spawned".into(),
                    )
                }
            }
        };
        if cancel.is_cancelled() {
            // Killed or superseded: the spawn step ends the start.
            return SetupStep::Ready(None);
        }
        if result.exit_code == Some(0) && !result.timed_out {
            if let Some(g) = &git_dir {
                wsetup::mark_done(g, &key);
            }
            self.debug_line(sid, token, "conductor: worktree setup done");
            return SetupStep::Ready(None);
        }
        if let Some(g) = &git_dir {
            wsetup::clear(g);
        }
        self.debug_line(
            sid,
            token,
            &format!("conductor: worktree setup failed ({how}); starting the agent anyway"),
        );
        let head = resolve_head(wt, None).await.unwrap_or_default();
        let (verdict, base) = self
            .base_probe(sid, token, wt, &head, configured.clone(), &exec, &cancel)
            .await;
        SetupStep::Ready(Some(wsetup::failure_block(
            &cmd,
            configured.is_some(),
            &how,
            &crate::exec::tail(&result.output_tail, 4000),
            verdict,
            base.as_deref(),
        )))
    }

    /// `notRun`: a result for a check that was not run, with the reason on stderr.
    fn not_run(&self, sid: Uuid, token: i64, text: &str) -> CommandResult {
        let st = self.lock();
        self.send_output(&st, sid, token, "stderr", &format!("conductor: {text}\n"));
        CommandResult {
            exit_code: None,
            signal: None,
            timed_out: false,
            duration_ms: 0,
            output_tail: text.to_string(),
        }
    }

    fn debug_line(&self, sid: Uuid, token: i64, text: &str) {
        let st = self.lock();
        self.send_output(&st, sid, token, "debug", text);
    }

    /// The TS `work()` of run_cmd: ADR-0010 require_clean / fresh checkout / setup, then the
    /// command.
    #[allow(clippy::too_many_arguments)]
    async fn run_cmd_work(
        &self,
        out: &mut RunOutcome,
        sid: Uuid,
        token: i64,
        p: &RunCmdPayload,
        s: &PersistedSession,
        cwd: &Path,
        range: PortRange,
        runner: Arc<dyn CommandRunner>,
        cancel: CancelToken,
    ) -> Result<CommandResult, RunError> {
        let wt = PathBuf::from(&s.worktree_path);
        let exec = |cmd: String, at: PathBuf| {
            let o = self.exec_opts(sid, token, p, s, range, &cancel, &cmd, &at);
            let runner = runner.clone();
            async move { runner.run(o).await }
        };
        if p.require_clean == Some(true) {
            let c = check_clean(&wt, None).await;
            out.head_sha = c.head.clone();
            out.dirty = c.dirty.clone();
            if let Some(d) = &c.dirty {
                return Ok(self.not_run(
                    sid,
                    token,
                    &format!(
                        "uncommitted changes, not running `{}`:\n{}",
                        p.cmd,
                        d.join("\n")
                    ),
                ));
            }
        } else {
            out.head_sha = resolve_head(&wt, None).await;
        }
        let Some(co) = &p.checkout else {
            return exec(p.cmd.clone(), cwd.to_path_buf()).await;
        };
        let Some(want) = co.sha.clone().or_else(|| out.head_sha.clone()) else {
            let why = "could not resolve the commit to check";
            out.not_run = Some(why.into());
            return Ok(self.not_run(sid, token, why));
        };
        if let Some(head) = &out.head_sha
            && *head != want
        {
            let why =
                format!("the branch moved: the checks are for {want}, the worktree is at {head}");
            out.not_run = Some(why.clone());
            return Ok(self.not_run(sid, token, &why));
        }
        out.head_sha = Some(want.clone());
        // Nothing to check when the branch adds no commits to origin's default branch (a no-code
        // spike): say so up front, before a fresh checkout and setup. Once per gate: a held
        // checkout means an earlier check of this gate already got past it.
        let holding = self
            .lock()
            .checkouts
            .get(&sid)
            .is_some_and(|h| h.sha == want);
        if !holding && let Some(base) = no_commits_ahead(&wt, &want, None).await {
            let why = format!(
                "the session branch `{}` has no commits ahead of {base} (it is at {want})",
                s.branch
            );
            out.no_commits = true;
            out.not_run = Some(why.clone());
            return Ok(self.not_run(sid, token, &format!("{why}, so there is nothing to check")));
        }
        let mut ok = false;
        // The checkout this run uses: its cleanup only ever removes this one.
        let mut mine: Option<Checkout> = None;
        let r: Result<CommandResult, RunError> = async {
            let mut held = {
                let mut st = self.lock();
                let held = st.checkouts.get(&sid).cloned();
                if held.as_ref().is_some_and(|h| h.sha != want) {
                    self.drop_checkout(&mut st, &sid, None);
                    None
                } else {
                    held
                }
            };
            if held.is_none() {
                let fresh = fresh_checkout(&FreshCheckoutInput {
                    root: self.config.root_dir.clone(),
                    worktree: wt.clone(),
                    branch: s.branch.clone(),
                    sha: want.clone(),
                    env: None,
                    // The fetch of a large repo takes minutes: the check's own budget.
                    timeout: Some(fetch_budget(
                        p.timeout_ms.map(|ms| Duration::from_millis(ms.get())),
                    )),
                })
                .await;
                let dir = match fresh {
                    FreshCheckout::Err { error, head } => {
                        if head.is_some() {
                            out.head_sha = head;
                        }
                        out.not_run = Some(error.clone());
                        return Ok(self.not_run(sid, token, &error));
                    }
                    FreshCheckout::Ok { dir, .. } => dir,
                };
                let c = {
                    let mut st = self.lock();
                    let c = Checkout {
                        id: st.next(),
                        sha: want.clone(),
                        dir,
                        token,
                        setup_done: false,
                    };
                    st.checkouts.insert(sid, c.clone());
                    c
                };
                held = Some(c);
            }
            let held = held.expect("set above");
            mine = Some(held.clone());
            // R3: a check with `paths` runs only when the commit's diff from the commit this
            // daemon created the branch at (TD-221: recorded in its own store) touches one. The
            // diff is read in this conductor-owned checkout, whose objects came in through the
            // hardened fetch (every object's hash verified), never through the agent's object
            // store. No recorded base, a base the fetch didn't bring (a rebased branch) or any
            // error runs the check. A skip runs no setup and no command.
            if !co.paths.is_empty() {
                let changed = match &s.base {
                    Some(b) => changed_since_base(&held.dir, &b.sha, &want, None).await,
                    None => None,
                };
                let label = s
                    .base
                    .as_ref()
                    .map(|b| format!("{} at {}", b.branch, b.sha.get(..12).unwrap_or(&b.sha)));
                if let Some(why) = skip_reason(changed.as_deref(), &co.paths, label.as_deref()) {
                    self.debug_line(
                        sid,
                        token,
                        &format!("conductor: skipped `{}`: {why}", p.cmd),
                    );
                    out.skipped = Some(why.clone());
                    ok = true;
                    return Ok(CommandResult {
                        exit_code: Some(0),
                        signal: None,
                        timed_out: false,
                        duration_ms: 0,
                        output_tail: why,
                    });
                }
            }
            if !held.setup_done {
                // TD-177: the missing-manager guards here are unit-tested only.
                if let Some(setup) = detect_setup(&held.dir, co.setup.as_deref()) {
                    let failed = if let Some(missing) = missing_manager(&setup, None) {
                        Some(self.not_run(sid, token, &missing))
                    } else {
                        self.debug_line(
                            sid,
                            token,
                            &format!("conductor: setup `{setup}` in a fresh checkout of {want}"),
                        );
                        let sr = exec(setup.clone(), held.dir.clone()).await?;
                        (sr.exit_code != Some(0) || sr.timed_out).then_some(sr)
                    };
                    if let Some(r) = failed {
                        // A failed setup: the same setup once on the base branch's tip says
                        // whose problem it is (05 §Requirements to enter a column).
                        out.setup_failed = true;
                        out.setup_cmd = Some(setup);
                        let (verdict, base) = self
                            .base_probe(sid, token, &wt, &want, co.setup.clone(), &exec, &cancel)
                            .await;
                        out.setup_on_base = Some(verdict);
                        out.base_ref = base;
                        return Ok(r);
                    }
                }
                let mut st = self.lock();
                if let Some(c) = st.checkouts.get_mut(&sid).filter(|c| c.id == held.id) {
                    c.setup_done = true;
                }
            }
            let (at, inside) = resolve_inside(&held.dir, p.cwd.as_deref());
            if !inside {
                out.not_run = Some("invalid cwd".into());
                return Ok(self.not_run(sid, token, "invalid cwd"));
            }
            // M2-T30: `npm run build` runs as `pnpm run build` in a pnpm repo.
            let cmd = managed_command(&held.dir, &p.cmd);
            if let Some(missing) = missing_manager(&cmd, None) {
                out.not_run = Some(missing.clone());
                return Ok(self.not_run(sid, token, &missing));
            }
            self.debug_line(
                sid,
                token,
                &format!("conductor: `{cmd}` in a fresh checkout of {want}"),
            );
            let r = exec(cmd, at).await?;
            ok = r.exit_code == Some(0) && !r.timed_out;
            Ok(r)
        }
        .await;
        // Any failure, or the last check: this run's checkout goes (and nothing newer).
        if (!ok || co.last)
            && let Some(mine) = &mine
        {
            let mut st = self.lock();
            self.drop_checkout(&mut st, &sid, Some(mine));
        }
        r
    }

    /// ADR-0010: an entry action, performed by this daemon in the session's worktree with the
    /// machine's own git / gh credentials. Acked at once; the outcome follows as `action_result`.
    fn run_action(&self, st: &mut State, m: Meta, p: RunActionPayload) -> Result<(), String> {
        if p.action == RunActionPayloadAction::EvaluateConditions {
            return self.evaluate_conditions(st, m, p);
        }
        let sid = m.sid;
        let token = m.token;
        let s = self.store().session(&sid.to_string()).cloned();
        let Some(s) = s.filter(|s| Path::new(&s.worktree_path).exists()) else {
            self.finish(m, false, Some("unknown_session"));
            return Ok(());
        };
        let cancel = CancelToken::new();
        st.live.entry(sid).or_default().cmds.insert(
            p.command_id,
            RunningCmd {
                fencing_token: token,
                cancel: cancel.clone(),
            },
        );
        self.finish(m, true, None);
        self.touch(&sid);
        let action = p.action.to_string();
        self.send_output(
            st,
            sid,
            token,
            "debug",
            &format!("conductor: {action} for {}", p.target_state),
        );
        let Some(core) = self.arc() else {
            return Ok(());
        };
        tokio::spawn(async move {
            let r = if p.action == RunActionPayloadAction::OpenPr {
                let str_arg = |k: &str, fallback: &str| {
                    p.args
                        .get(k)
                        .and_then(|v| v.as_str())
                        .unwrap_or(fallback)
                        .to_string()
                };
                let input = OpenPrInput {
                    worktree: PathBuf::from(&s.worktree_path),
                    // The daemon's own records (not the message): the branch it created the
                    // worktree on and the repo it cloned.
                    branch: s.branch.clone(),
                    repo: s.repo.clone(),
                    policy: core.workspace.policy().clone(),
                    title: str_arg("title", &s.branch),
                    body: str_arg("body", "Opened by conductor."),
                    root: core.config.root_dir.clone(),
                    expected_sha: p.expected_sha.clone(),
                    gh: core.gh.clone(),
                    after_fetch: None,
                    env: None,
                };
                // TD-205: a kill drops the future (its git / gh child runs to its own timeout).
                tokio::select! {
                    r = open_pr(input) => r,
                    () = cancel.cancelled() => OpenPrResult::Err { error: "aborted".into() },
                }
            } else {
                // TD-209: inspect_pr / merge_pr / close_pr are MR-T17b (M2-T28d).
                OpenPrResult::Err {
                    error: format!("{action} is not supported by this daemon"),
                }
            };
            let st = &mut core.lock();
            if let Some(l) = st.live.get_mut(&sid) {
                l.cmds.remove(&p.command_id);
            }
            let (result, error, line) = match r {
                OpenPrResult::Ok { url, reused } => (
                    json!({ "pr_url": url }),
                    Value::Null,
                    format!(
                        "conductor: pull request {url}{}",
                        if reused { " (existing)" } else { "" }
                    ),
                ),
                OpenPrResult::Err { error } => (
                    Value::Null,
                    json!(error),
                    format!("conductor: {action} failed: {error}"),
                ),
            };
            core.send_output(st, sid, token, "debug", &line);
            core.emit(
                st,
                sid,
                token,
                json!({
                    "kind": "action_result",
                    "data": {
                        "command_id": p.command_id,
                        "action": action,
                        "result": result,
                        "error": error,
                    },
                }),
            );
        });
        Ok(())
    }

    /// ADR-0011 `evaluate_conditions`: read-only, needs no worktree, so it is accepted for a
    /// session this daemon doesn't hold (ADR-0016). gh runs in the daemon root with the open_pr
    /// hardening. A kill aborts it like a command.
    fn evaluate_conditions(
        &self,
        st: &mut State,
        m: Meta,
        p: RunActionPayload,
    ) -> Result<(), String> {
        let sid = m.sid;
        let token = m.token;
        let args = wire::<EvaluateConditionsArgs>(Value::Object(p.args.0.clone())).and_then(|a| {
            // zod's `.min(1)` (TD-196: the generated type doesn't check it).
            if a.conditions.is_empty() {
                Err("conditions: Too small: expected array to have >=1 items".into())
            } else {
                Ok(a)
            }
        });
        let had_live = st.live.contains_key(&sid);
        let cancel = CancelToken::new();
        st.live.entry(sid).or_default().cmds.insert(
            p.command_id,
            RunningCmd {
                fencing_token: token,
                cancel: cancel.clone(),
            },
        );
        self.finish(m, true, None);
        self.touch(&sid);
        let cmd_id = p.command_id;
        let report = move |c: &Core, st: &mut State, result: Value, error: Value| {
            let remove = match st.live.get_mut(&sid) {
                Some(l) => {
                    l.cmds.remove(&cmd_id);
                    // Don't keep an empty entry for a session that only came here to be
                    // evaluated.
                    !had_live && l.agent.is_none() && l.starting.is_none() && l.cmds.is_empty()
                }
                None => false,
            };
            if remove {
                st.live.remove(&sid);
            }
            c.emit(
                st,
                sid,
                token,
                json!({
                    "kind": "action_result",
                    "data": {
                        "command_id": cmd_id,
                        "action": "evaluate_conditions",
                        "result": result,
                        "error": error,
                    },
                }),
            );
        };
        let args = match args {
            Ok(a) => a,
            Err(e) => {
                let first = e.lines().next().unwrap_or("").to_string();
                report(
                    self,
                    st,
                    Value::Null,
                    json!(format!("evaluate_conditions: invalid args: {first}")),
                );
                return Ok(());
            }
        };
        self.send_output(
            st,
            sid,
            token,
            "debug",
            &format!("conductor: evaluating conditions for {}", p.target_state),
        );
        let Some(core) = self.arc() else {
            return Ok(());
        };
        // ADR-0037 P2: a `cmd` condition runs in a fresh checkout fetched from the session's
        // worktree (this daemon's own record of it and its branch, never the message's), through
        // the command runner; a session this daemon doesn't hold leaves it pending.
        let session = self
            .store()
            .session(&sid.to_string())
            .cloned()
            .filter(|s| Path::new(&s.worktree_path).exists());
        let runner = self.command_runner(st);
        let ticket = session.as_ref().map(|s| s.ticket_id.clone());
        let exec_cancel = cancel.clone();
        let exec: CmdExec = Arc::new(move |cmd: String, cwd: PathBuf, limit: Duration| {
            let mut o = RunCommandOptions::new(cmd_id, sid, cmd, cwd);
            o.timeout = Some(limit);
            let mut env = BTreeMap::new();
            env.insert("CONDUCTOR_SESSION_ID".into(), sid.to_string());
            if let Some(t) = &ticket {
                env.insert("CONDUCTOR_TICKET_ID".into(), t.clone());
            }
            o.env = env;
            o.cancel = Some(exec_cancel.clone());
            let runner = runner.clone();
            Box::pin(async move {
                match runner.run(o).await {
                    Ok(r) => CmdExecResult {
                        exit_code: r.exit_code,
                        timed_out: r.timed_out,
                        output_tail: r.output_tail,
                    },
                    Err(e) => CmdExecResult {
                        exit_code: None,
                        timed_out: false,
                        output_tail: format!("conductor: command could not be spawned: {e}"),
                    },
                }
            })
        });
        let input = EvaluateConditionsInput {
            conditions: args.conditions,
            pr_url: args.pr_url,
            head_sha: args.head_sha.map(|h| h.to_string()),
            root: self.config.root_dir.clone(),
            gh: self.gh.clone(),
            env: None,
            timeout_ms: None,
            short_circuit: args.short_circuit == Some(true),
            cmd: Some(CmdContext {
                root: self.config.root_dir.clone(),
                worktree: session.map(|s| (PathBuf::from(&s.worktree_path), s.branch.clone())),
                setup: args.setup.flatten().map(String::from),
                exec,
                env: None,
                checkout: None,
                resolve_head: None,
                path: None,
            }),
        };
        tokio::spawn(async move {
            // TD-205: a kill drops the future.
            let r = tokio::select! {
                r = evaluate_conditions(input) => Ok(r),
                () = cancel.cancelled() => Err("aborted".to_string()),
            };
            let mut st = core.lock();
            match r {
                Ok(r) => {
                    let v = serde_json::to_value(r).unwrap_or_default();
                    report(&core, &mut st, v, Value::Null);
                }
                Err(e) => report(
                    &core,
                    &mut st,
                    Value::Null,
                    json!(format!("evaluate_conditions failed: {e}")),
                ),
            }
        });
        Ok(())
    }

    /// 10-contracts §Orphaned processes, rule 5.
    fn kill(&self, st: &mut State, m: Meta, p: KillPayload) -> Result<(), String> {
        let sid = m.sid;
        let agent = st.live_agent(&sid);
        let agent_info = agent
            .and_then(|id| st.agents.get(&id))
            .map(|a| (a.command_id, a.fencing_token));
        if let Some(starting) = st.live.get(&sid).map(|l| l.starting) {
            match p.target_command_id {
                Some(target) => {
                    if let (Some(id), Some((cid, _))) = (agent, agent_info)
                        && cid == target
                    {
                        self.stop_agent(st, id, &p.reason);
                    }
                    if let Some(s) = starting.and_then(|id| st.startings.get_mut(&id))
                        && s.command_id == target
                    {
                        s.cancelled = true;
                        s.cancel.cancel();
                    }
                }
                None => {
                    if let (Some(id), Some((_, tok))) = (agent, agent_info)
                        && tok <= m.token
                    {
                        self.stop_agent(st, id, &p.reason);
                    }
                    if let Some(s) = starting.and_then(|id| st.startings.get_mut(&id))
                        && s.fencing_token <= m.token
                    {
                        s.cancelled = true;
                        s.cancel.cancel();
                    }
                    if let Some(l) = st.live.get(&sid) {
                        for c in l.cmds.values() {
                            if c.fencing_token <= m.token {
                                c.cancel.cancel();
                            }
                        }
                    }
                }
            }
        }
        // A session kill ends any entry step: its checkout goes too.
        if p.target_command_id.is_none()
            && let Some(held) = st.checkouts.get(&sid).cloned()
            && held.token <= m.token
        {
            self.drop_checkout(st, &sid, Some(&held));
        }
        self.finish(m, true, None);
        Ok(())
    }

    /// BUG-1: the one way an agent process is killed (kill command, supersede, daemon stop).
    /// Signals once and logs once, however often the same kill arrives.
    fn stop_agent(&self, st: &mut State, id: u64, reason: &str) {
        let Some(a) = st.agents.get_mut(&id) else {
            return;
        };
        if a.exited || a.kill_requested {
            return;
        }
        a.kill_requested = true;
        let msg = format!(
            "session {}: kill ({reason}) stops process {}",
            a.sid, a.command_id
        );
        let session = a.session.clone();
        self.log(&msg);
        session.kill(Some(Duration::from_millis(self.config.kill_grace_ms)));
    }

    /// BUG-1/BUG-1b: kill a Claude process a previous daemon left running, only if it is
    /// provably ours (orphan `check_ours`). Anything else is logged and left alone. SIGTERM to
    /// the group; the check is repeated before the SIGKILL after the grace period.
    fn kill_orphan(&self, sid: &str, agent: &AgentRecord) {
        let Some(pid) = agent.pid else {
            return;
        };
        if agent.started_at.is_none() {
            // FR-4: written by BUG-1's build; the caller clears the entry.
            self.log(&format!(
                "orphan sweep: pid {pid} of session {sid} has no recorded start time (old entry); left alone"
            ));
            return;
        }
        let log = self.log.clone();
        let not_ours = move |reason: &str, extra: &str| {
            log(&format!(
                "orphan sweep: pid {pid} alive but not ours ({reason}); left alone{extra}"
            ));
        };
        let check = {
            let proc_info = self.proc_info.clone();
            let bin = self.claude_bin.clone();
            let codex_bin = self.codex_bin.clone();
            let agent = agent.clone();
            move || -> Result<(), &'static str> {
                let info = proc_info(pid);
                let facts = info.as_ref().map(ProcFacts::from);
                // ADR-0051: a `codex app-server`: pid, start time and argv (no id in its argv).
                if agent.runtime.as_deref() == Some("codex") {
                    return check_ours_codex_for(
                        facts.as_ref(),
                        agent.started_at,
                        &codex_bin,
                        Platform::current(),
                    );
                }
                check_ours(
                    facts.as_ref(),
                    &StoredAgent {
                        started_at_ms: agent.started_at,
                        claude_session_id: agent.claude_session_id.as_deref(),
                    },
                    &bin,
                )
            }
        };
        match pid_liveness(pid) {
            Liveness::Gone => return,
            Liveness::NotSignalable => return not_ours("not signalable", ""),
            Liveness::Alive => {}
        }
        if let Err(reason) = check() {
            return not_ours(reason, "");
        }
        // POSIX the process group (ESRCH: gone); win32 taskkill /T (TD-189).
        if !platform::signal_tree(pid, Signal::Term) {
            return;
        }
        self.log(&format!(
            "startup: killed orphaned claude process {pid} of session {sid}"
        ));
        let grace = Duration::from_millis(self.config.kill_grace_ms);
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            if pid_liveness(pid) != Liveness::Alive {
                return;
            }
            if let Err(reason) = check() {
                return not_ours(reason, " (no SIGKILL)");
            }
            platform::signal_tree(pid, Signal::Kill);
        });
    }

    // ============================================================ ADR-0033 P2: assistant jobs

    fn assistant_job(&self, st: &mut State, job: AssistantJobPayload) {
        let m = Meta {
            kind: "assistant_job",
            cid: Some(job.command_id),
            sid: Uuid::nil(),
            token: 0,
        };
        if !self.dedupe(st, m) {
            return;
        }
        st.in_flight.remove(&job.command_id);
        let Some(admission) = self.assistant.admit() else {
            self.finish(m, false, Some("light_slot_busy"));
            return;
        };
        self.finish(m, true, None);
        let Some(core) = self.arc() else {
            return;
        };
        // TD-210: a job still running when the daemon stops is not killed (its claude exits at
        // the job timeout, at most 120 s), and its result is lost with the process.
        tokio::spawn(async move {
            let payload = core.assistant.run(admission, &job).await;
            let st = core.lock();
            core.push_durable(
                &st,
                DurableMessage::AssistantResult {
                    msg_id: Uuid::new_v4(),
                    session_id: (),
                    fencing_token: (),
                    payload,
                },
            );
        });
    }

    // ============================================================ transcripts (ADR-0008)

    /// The reply to `fetch_transcript`, located only from this daemon's store (never from the
    /// request). Read-only: no ack, no dedupe, nothing persisted.
    fn transcript(&self, request_id: Uuid, session_id: Uuid) -> TranscriptPayload {
        let err = |e: &str| {
            wire::<TranscriptPayload>(json!({ "request_id": request_id, "error": e }))
                .expect("a transcript error payload")
        };
        let s = self.store().session(&session_id.to_string()).cloned();
        let Some(s) = s else {
            return err("unknown_session");
        };
        let Some(claude_id) = s.claude_session_id else {
            return err("no_transcript");
        };
        let Some(path) = find_transcript(
            &self.config.claude_config_dir,
            Path::new(&s.worktree_path),
            &claude_id,
        ) else {
            return err("no_transcript");
        };
        // TD-089: a synchronous read (at most TRANSCRIPT_READ_BYTES).
        match read_transcript_tail(&path) {
            Ok((text, cut)) => {
                let (chunks, truncated) = transcript_chunks(&text);
                wire(json!({
                    "request_id": request_id,
                    "chunks": chunks,
                    "truncated": truncated || cut,
                }))
                .unwrap_or_else(|e| {
                    self.log(&format!("transcript for session {session_id}: {e}"));
                    err("read_failed")
                })
            }
            Err(e) => {
                self.log(&format!(
                    "transcript for session {session_id}: {}",
                    err_text(e)
                ));
                err("read_failed")
            }
        }
    }

    // ============================================================ helpers

    /// The session's port range; on exhaustion, reclaim the least recently used idle session's.
    fn allocate_ports(&self, st: &mut State, sid: &Uuid) -> Result<PortRange, String> {
        let key = sid.to_string();
        if let Some(r) = st.ports.range_of(&key) {
            return Ok(r);
        }
        if st.ports.allocated() as u32 >= st.ports.capacity() {
            // TD-024: ranges are only freed by reclaiming the least recently used session that
            // has no live process or command.
            let mut store = self.store();
            let idle = store
                .sessions()
                .iter()
                .filter(|(id, s)| {
                    **id != key
                        && s.port_range.is_some()
                        && !Uuid::parse_str(id).is_ok_and(|u| st.is_busy(&u))
                })
                .min_by_key(|(_, s)| s.last_used_at)
                .map(|(id, s)| (id.clone(), s.clone()));
            if let Some((id, s)) = idle {
                st.ports.release(&id);
                let _ = store.put_session(
                    &id,
                    PersistedSession {
                        port_range: None,
                        ..s
                    },
                );
            }
        }
        st.ports
            .allocate(&key)
            .map_err(|_| "port pool exhausted".to_string())
    }

    fn touch(&self, sid: &Uuid) {
        let mut store = self.store();
        if let Some(s) = store.session(&sid.to_string()).cloned() {
            let _ = store.put_session(
                &sid.to_string(),
                PersistedSession {
                    last_used_at: now_ms(),
                    ..s
                },
            );
        }
    }

    fn git_env(&self) -> Vec<(String, String)> {
        let c = &self.config;
        vec![
            ("GIT_AUTHOR_NAME".into(), c.git_name.clone()),
            ("GIT_AUTHOR_EMAIL".into(), c.git_email.clone()),
            ("GIT_COMMITTER_NAME".into(), c.git_name.clone()),
            ("GIT_COMMITTER_EMAIL".into(), c.git_email.clone()),
        ]
    }

    // ============================================================ cleanup (07)

    /// The cleanup settings from `config.json` (re-read each pass, like the roots); defaults when
    /// it can't be read.
    fn cleanup_config(&self) -> crate::config::CleanupConfig {
        match crate::config::read_file_config(&self.config.root_dir) {
            Ok(c) => c.cleanup,
            Err(e) => {
                self.log(&format!("cleanup: {e}; using the default settings"));
                crate::config::CleanupConfig::default()
            }
        }
    }

    /// Free disk under `cleanup.disk_low_percent` of the total (never when the total is unknown).
    fn disk_low(&self, free_mb: u64, total_mb: u64) -> bool {
        // Every heartbeat: read quietly (a broken file is logged by the pass).
        let pct = crate::config::read_file_config(&self.config.root_dir)
            .map(|c| c.cleanup)
            .unwrap_or_default()
            .disk_low_percent;
        total_mb > 0 && pct > 0 && free_mb.saturating_mul(100) < total_mb.saturating_mul(pct)
    }

    fn schedule_cleanup(&self, st: &mut State, ms: u64) {
        if let Some(t) = st.cleanup.timer.take() {
            t.cancel();
        }
        st.cleanup.timer = Some(self.after(st, ms, |c, st, id| {
            if st.cleanup.timer.as_ref().is_some_and(|t| t.id == id) {
                st.cleanup.timer = None;
                c.start_cleanup(st, CleanupTrigger::Scheduled);
            }
        }));
    }

    /// Any of these sessions is running, starting or holds a work assignment here.
    fn sessions_busy(st: &State, owners: &[String]) -> bool {
        owners
            .iter()
            .filter_map(|s| Uuid::parse_str(s).ok())
            .any(|u| st.is_busy(&u) || st.assignments.contains_key(&u))
    }

    /// Start a pass in the background unless one runs; the next scheduled one follows it.
    fn start_cleanup(&self, st: &mut State, trigger: CleanupTrigger) {
        if st.cleanup.running || st.stopped {
            return;
        }
        let Some(core) = self.arc() else {
            return;
        };
        let cfg = self.cleanup_config();
        if !cfg.enabled {
            let ms = cfg.interval_hours * 3_600_000;
            self.schedule_cleanup(st, ms);
            return;
        }
        st.cleanup.running = true;
        st.cleanup.last_started = Some(tokio::time::Instant::now());
        tokio::spawn(async move {
            let weak = core.me.clone();
            let ctx = PassCtx {
                root: core.config.root_dir.clone(),
                workspace: core.workspace.clone(),
                store: core.store.clone(),
                config: cfg.clone(),
                trigger,
                now_ms: crate::cleanup::now_ms(),
                busy: Arc::new(move |owners: &[String]| {
                    weak.upgrade()
                        .is_some_and(|c| Core::sessions_busy(&c.lock(), owners))
                }),
                log: core.log.clone(),
                debug: crate::cleanup::debug_log(core.log.clone(), crate::cleanup::debug_enabled()),
            };
            let report = run_pass(&ctx, &DaemonStatus(core.me.clone())).await;
            let mut st = core.lock();
            st.cleanup.running = false;
            st.cleanup.last_report = Some(report.wire());
            if !st.stopped {
                core.schedule_cleanup(&mut st, cfg.interval_hours * 3_600_000);
                // Report it now, not on the next tick (send_heartbeat restarts the interval).
                core.send_heartbeat(&mut st);
            }
        });
    }

    fn stop(&self, kill_sessions: bool) {
        self.ws.stop();
        let mut st = self.lock();
        st.stopped = true;
        self.on_close(&mut st);
        self.inventory.stop();
        if let Some(w) = st.rescan_watch.take() {
            w.abort();
        }
        for (_, t) in st.assignments.drain() {
            t.cancel();
        }
        self.update_stop(&mut st);
        if let Some(t) = st.cleanup.timer.take() {
            t.cancel();
        }
        if kill_sessions {
            // ADR-0023: every held permission prompt is denied before its process is stopped.
            for p in &st.sent_permissions {
                if let Some(a) = st.agents.get(&p.agent) {
                    a.session
                        .deny_permission(&p.request_id, PERMISSION_SHUTDOWN);
                }
            }
            let ids: Vec<u64> = st
                .live
                .keys()
                .filter_map(|sid| st.live_agent(sid))
                .collect();
            for id in ids {
                self.stop_agent(&mut st, id, "daemon stopping");
            }
            for l in st.live.values() {
                for c in l.cmds.values() {
                    c.cancel.cancel();
                }
            }
            for s in st.startings.values() {
                s.cancel.cancel();
            }
        }
    }
}

/// What run_cmd's `work()` learnt on the way (`cmd_exit` fields).
#[derive(Default)]
struct RunOutcome {
    head_sha: Option<String>,
    dirty: Option<Vec<String>>,
    setup_failed: bool,
    /// With `setup_failed`: the setup that ran, its verdict on the base branch, and that branch.
    setup_cmd: Option<String>,
    setup_on_base: Option<SetupOnBase>,
    base_ref: Option<String>,
    /// The command did not run, and why (`cmd_exit.not_run`).
    not_run: Option<String>,
    /// No commits ahead of origin's default branch (`cmd_exit.no_commits`).
    no_commits: bool,
    /// R3: no change matched the check's `paths`, so it did not run: why (`cmd_exit.skipped`).
    skipped: Option<String>,
}

impl Daemon {
    /// Build the daemon (the TS constructor): make `<root>` private, open the store, sweep
    /// leftover checkouts, adopt port ranges, and settle processes a previous daemon left (BUG-1:
    /// kill the provable orphans, report `exit {signal: daemon_restart}`). Needs a tokio runtime.
    pub fn new(o: DaemonOptions) -> Result<Daemon, DaemonError> {
        let config = o.config;
        let log: Log = o
            .log
            .unwrap_or_else(|| Arc::new(|m: &str| eprintln!("[conductor-daemon] {m}")));
        // Private (0700 / owner-only DACL): <root>/private and machine.json live under it.
        mkdir_private(&config.root_dir).map_err(|e| DaemonError::Root(e.to_string()))?;
        crate::phase::write_phase(&config.root_dir, Phase::Starting);
        // The inventory a previous run scanned: sent right after `registered`, before this
        // start's scan finishes; its `scan` part makes that scan incremental.
        let persisted = match inventory_cache::load(&config.root_dir) {
            Ok(p) => p,
            Err(e) => {
                log(&format!("inventory cache: {e}"));
                None
            }
        };
        let (cached_payload, cached_at, scan_cache) = match persisted {
            Some(p) => (p.payload, p.scanned_at_ms, p.scan),
            None => (None, 0, ScanCache::default()),
        };
        let scan_cache = Arc::new(Mutex::new(scan_cache));
        let store = Arc::new(Mutex::new(DaemonStore::for_root(&config.root_dir)?));
        // Fresh checkouts / push repos a previous daemon left behind (ADR-0010).
        sweep_private(&config.root_dir);
        // ADR-0021: a download a previous daemon was staging when it stopped.
        crate::update::layout::sweep_staging(&config.root_dir);
        let workspace = Arc::new(Workspace::new(
            config.root_dir.clone(),
            store.clone(),
            WorkspaceOptions {
                policy: (&config).into(),
                log: Some({
                    let log = log.clone();
                    Box::new(move |m: &str| log(m))
                }),
                env: None,
            },
        ));
        let env = o.env.unwrap_or_else(platform::spawn::process_env);
        let claude_bin = o.claude_bin.unwrap_or_else(|| {
            std::env::var("CONDUCTOR_CLAUDE_BIN").unwrap_or_else(|_| "claude".into())
        });
        let sysinfo = o.sysinfo.unwrap_or_else(live_sysinfo);
        let claude_dir = config.claude_config_dir.clone();
        let transcripts = {
            let store = store.clone();
            let dir = claude_dir.clone();
            Arc::new(move |sid: Uuid| {
                let (wt, id) = {
                    let s = store.lock().unwrap_or_else(|e| e.into_inner());
                    let x = s.session(&sid.to_string())?;
                    (x.worktree_path.clone(), x.claude_session_id.clone()?)
                };
                read_session_transcript(&dir, Path::new(&wt), &id)
            })
        };
        let assistant = AssistantJobRunner::new(AssistantJobRunnerOptions {
            bin: claude_bin.clone(),
            base_env: env.clone(),
            light_slots: config.light_slots.max(1) as usize,
            tmp_parent: std::env::temp_dir(),
            transcripts,
        })
        .map_err(DaemonError::Assistant)?;
        let headers = match &config.credential {
            // M2-T04: the machine credential on every upgrade; local mode sends no header.
            Some(c) => vec![(DAEMON_AUTH_HEADER.to_string(), daemon_auth_header_value(c))],
            None => Vec::new(),
        };
        let scan: ScanFn = match o.scan_inventory {
            Some(s) => s,
            None => {
                let config = config.clone();
                let env = env.clone();
                // Scan warnings repeat on every rescan: print each one once per process.
                let progress = log.clone();
                let log = once_log(log.clone(), ONCE_LOG_CAP);
                // The start and end lines for the first scan of this process (later ones only
                // when slow).
                let first = Arc::new(AtomicBool::new(true));
                let cache = scan_cache.clone();
                Arc::new(move || {
                    let (config, env, log) = (config.clone(), env.clone(), log.clone());
                    let extras = ScanExtras {
                        progress: progress.clone(),
                        verbose: first.swap(false, Ordering::SeqCst),
                        cache: Some(cache.clone()),
                    };
                    let cache = cache.clone();
                    async move {
                        let scan = scan_inventory_with(&config, &env, log.clone(), extras).await;
                        let p = PersistedInventory {
                            version: inventory_cache::CACHE_VERSION,
                            scanned_at_ms: inventory_cache::now_ms(),
                            payload: Some(inventory_payload(&scan)),
                            scan: cache.lock().unwrap_or_else(|e| e.into_inner()).clone(),
                        };
                        let root = config.root_dir.clone();
                        let saved =
                            tokio::task::spawn_blocking(move || inventory_cache::save(&root, &p))
                                .await;
                        if let Ok(Err(e)) = saved {
                            log(&format!("inventory cache: not saved: {e}"));
                        }
                        Ok::<InventoryScan, String>(scan)
                    }
                    .boxed()
                })
            }
        };
        let codex_bin = o.codex_bin.unwrap_or_else(crate::codex::default_codex_bin);
        let codex_has_thread = o.codex_has_thread.unwrap_or_else(|| {
            let home = crate::codex::codex_home(&env);
            Arc::new(move |_: &Path, id: &str| crate::codex::has_thread(&home, id))
        });
        let has_conversation = o.has_conversation.unwrap_or_else(|| {
            let dir = claude_dir.clone();
            Arc::new(move |cwd: &Path, id: &str| has_transcript_in_cwd(&dir, cwd, id))
        });
        let on_fatal = o.on_fatal.unwrap_or_else(|| {
            let log = log.clone();
            Arc::new(move |code: u16, _: &str| log(&format!("link failed ({code}); stopped")))
        });
        let create_runner = o.create_command_runner.unwrap_or_else(|| {
            Arc::new(|n: usize| Arc::from(crate::commands::create_command_runner(n)))
        });
        let ports = PortPool::new(config.port_pool);
        let core = Arc::new_cyclic(|me: &Weak<Core>| {
            let ws = ReconnectingWs::new(
                config.orchestrator_url.clone(),
                config.reconnect,
                Arc::new(Link(me.clone())),
                WsClientOptions {
                    headers,
                    log: Some(log.clone()),
                    ..WsClientOptions::default()
                },
            );
            let inventory = {
                let ws = ws.clone();
                let log2 = log.clone();
                InventoryReporter::new(
                    scan,
                    Arc::new(move |payload| {
                        let v = json!({
                            "type": "inventory",
                            "msg_id": Uuid::new_v4(),
                            "seq": null,
                            "session_id": null,
                            "fencing_token": null,
                            "payload": payload,
                        });
                        match wire::<DaemonToOrchestrator>(v) {
                            Ok(m) => send_frame(&ws, &m),
                            Err(e) => log2(&format!("bug: an invalid inventory frame: {e}")),
                        }
                    }),
                    Duration::from_millis(config.inventory_interval_ms),
                    log.clone(),
                )
                .with_cached(cached_payload, cached_at)
            };
            Core {
                me: me.clone(),
                config: config.clone(),
                store: store.clone(),
                workspace,
                driver: o.driver,
                codex_driver: o.codex_driver,
                codex_bin,
                codex_has_thread,
                usage: UsageTracker::default(),
                create_runner,
                sysinfo,
                claude_code_version: o.claude_code_version,
                gh: o.gh_command,
                log: log.clone(),
                on_fatal,
                claude_bin,
                proc_info: o.proc_info.unwrap_or_else(|| Arc::new(read_proc_info)),
                has_conversation,
                ws,
                inventory,
                assistant,
                supervised: o.supervised,
                stage_update: o.stage_update.unwrap_or_else(|| {
                    updating::default_stage(
                        config.root_dir.clone(),
                        config.orchestrator_url.clone(),
                    )
                }),
                on_restart_for_update: o.on_restart_for_update.unwrap_or_else(|| {
                    let log = log.clone();
                    Arc::new(move || log("update: restart requested (exit 75)"))
                }),
                update_max_drain_ms: o
                    .update_max_drain_ms
                    .unwrap_or(conductor_protocol::UPDATE_MAX_DRAIN_MS),
                update_trial_register_ms: o
                    .update_trial_register_ms
                    .unwrap_or(conductor_protocol::UPDATE_TRIAL_REGISTER_MS),
                cleanup_first_delay_ms: o.cleanup_first_delay_ms.unwrap_or(CLEANUP_FIRST_DELAY_MS),
                clock_start: tokio::time::Instant::now(),
                state: Mutex::new(State {
                    registered: false,
                    stopped: false,
                    heartbeat_ms: config.heartbeat_interval_ms,
                    heartbeat_timer: None,
                    work_timer: None,
                    awaiting_work: None,
                    last_no_work: None,
                    last_inventory_digest: String::new(),
                    live: HashMap::new(),
                    agents: HashMap::new(),
                    startings: HashMap::new(),
                    assignments: HashMap::new(),
                    in_flight: HashSet::new(),
                    checkouts: HashMap::new(),
                    sent_permissions: Vec::new(),
                    runner: None,
                    ports,
                    next_id: 0,
                    rescan_watch: None,
                    update: updating::UpdateState::default(),
                    cleanup: CleanupState::default(),
                }),
            }
        });
        {
            let mut st = core.lock();
            let sessions: Vec<(String, PersistedSession)> = core
                .store()
                .sessions()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            for (sid, s) in sessions {
                if let Some(r) = s.port_range {
                    st.ports.adopt(&sid, r);
                }
                if let Some(Some(agent)) = &s.agent {
                    // BUG-1: the previous daemon stopped with this process running. It may still
                    // be alive: kill it, then report the exit, so the orchestrator resumes
                    // instead of waiting for the lease to expire.
                    core.kill_orphan(&sid, agent);
                    match (Uuid::parse_str(&sid), Uuid::parse_str(&agent.command_id)) {
                        (Ok(u), Ok(cid)) => core.emit(
                            &st,
                            u,
                            agent.fencing_token,
                            json!({
                                "kind": "exit",
                                "data": { "command_id": cid, "code": null, "signal": "daemon_restart" },
                            }),
                        ),
                        _ => core.log(&format!("store: session {sid} has an invalid id")),
                    }
                    let _ = core.store().put_session(
                        &sid,
                        PersistedSession {
                            agent: Some(None),
                            ..s.clone()
                        },
                    );
                }
            }
            drop(st);
        }
        Ok(Daemon { core })
    }

    /// Start the inventory reporter, the rescan trigger watcher and the link.
    pub fn start(&self) {
        let c = &self.core;
        // The link first: the scan never keeps the machine offline.
        c.ws.start();
        crate::phase::write_phase(&c.config.root_dir, Phase::Connecting);
        {
            let me = Arc::downgrade(c);
            c.inventory.on_scanned(Arc::new(move || {
                if let Some(c) = me.upgrade()
                    && c.lock().registered
                {
                    crate::phase::write_phase(&c.config.root_dir, Phase::Ready);
                }
            }));
        }
        c.inventory.start();
        {
            let mut st = c.lock();
            if st.rescan_watch.is_none() {
                st.rescan_watch = Some(watch_rescan_trigger(
                    &c.config.root_dir,
                    c.inventory.clone(),
                    RESCAN_POLL,
                ));
            }
        }
    }

    /// SIGHUP / the rescan trigger: rescan the inventory and send it if it changed.
    pub async fn rescan_inventory(&self) {
        self.core.inventory.rescan().await;
    }

    /// Stop the link and timers. `kill_sessions` also kills every live process (after denying
    /// every held permission prompt) and aborts every command.
    pub fn stop(&self, kill_sessions: bool) {
        self.core.stop(kill_sessions);
    }

    pub fn is_registered(&self) -> bool {
        self.core.lock().registered
    }

    pub fn config(&self) -> &DaemonConfig {
        &self.core.config
    }

    /// The daemon's store (locked: keep the guard short).
    pub fn store(&self) -> MutexGuard<'_, DaemonStore> {
        self.core.store()
    }

    pub fn workspace(&self) -> &Workspace {
        &self.core.workspace
    }

    /// M2-T10: the `inventory` message's reporter.
    pub fn inventory(&self) -> &InventoryReporter {
        &self.core.inventory
    }

    /// Claude Code's config dir (where its transcripts are), as the agents see it.
    pub fn claude_config_dir(&self) -> &Path {
        &self.core.config.claude_config_dir
    }

    /// The reply to `fetch_transcript` for `session_id`.
    pub fn transcript(&self, request_id: Uuid, session_id: Uuid) -> TranscriptPayload {
        self.core.transcript(request_id, session_id)
    }
}

mod run_gate;
mod set_branch;
mod updating;

#[cfg(test)]
mod tests;
