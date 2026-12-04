//! 07 §Worktree cleanup: the daemon removes its own stale data, so a machine's disk doesn't fill
//! up with finished sessions' worktrees.
//!
//! A pass looks at every `<root>/wt/<dir>`. A worktree is removed only when **all** of these hold
//! (any failed rule keeps it, and the log says which):
//! 1. no session using it is running, starting or assigned on this daemon;
//! 2. the server reports every session that owns it (the dir's own session, plus any ADR-0008
//!    reopen that reused it) with a `done` or `cancelled` ticket and no active session. A session
//!    the server has no status for (local mode, an older orchestrator, a timeout) keeps it;
//! 3. it has been idle longer than `cleanup.worktree_retention_days`;
//! 4. it has no tracked changes and no untracked, non-ignored files (the ADR-0010 clean check);
//! 5. its HEAD is contained in a remote branch of the clone, after `git fetch --all --prune`.
//!
//! Removal is `git worktree remove --force` + `git worktree prune` in the shared clone, under the
//! clone's lock. Branches (local and remote) are never deleted. The pass also removes
//! `<root>/artifacts/<sid>` of released sessions past the retention, and rotates
//! `<root>/logs/*.log` above `cleanup.log_max_mb`.
//!
//! The decision ([`gate`], [`decide`]) is pure; [`run_pass`] gathers the facts. No OS `cfg` here
//! (tests/seam.rs).

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use conductor_protocol::{CleanupTrigger, TicketStatus, WORKTREE_STATUS_MAX};
use futures_util::future::BoxFuture;
use uuid::Uuid;

use crate::actions::open_pr::check_clean;
use crate::config::CleanupConfig;
use crate::platform;
use crate::store::DaemonStore;
use crate::workspace::Workspace;

pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MIB: u64 = 1024 * 1024;

/// What the server said about one session (`worktree_status`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerStatus {
    pub ticket_status: TicketStatus,
    /// Some session of the ticket is not done / failed / lost.
    pub active: bool,
}

impl ServerStatus {
    /// The ticket is closed for good: done or cancelled, nothing of it running. `failed` is not:
    /// a failed ticket is open (it is commonly reopened in the same worktree).
    pub fn released(&self) -> bool {
        matches!(
            self.ticket_status,
            TicketStatus::Done | TicketStatus::Cancelled
        ) && !self.active
    }
}

/// Why a worktree was kept.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeepReason {
    /// A session using it is running, starting or assigned on this daemon.
    SessionRunning,
    /// The server has no status for this owning session.
    NoServerStatus(String),
    /// The ticket of this owning session is not done / cancelled.
    TicketOpen {
        session: String,
        status: String,
    },
    /// The ticket is closed but one of its sessions is still active on the server.
    TicketActive(String),
    TooNew {
        idle_days: i64,
        retention_days: i64,
    },
    TrackedChanges(String),
    UntrackedFiles(String),
    NotOnRemote,
    /// Not a git worktree of a clone under `<root>/repos`.
    NotAWorktree(String),
    Git(String),
}

impl fmt::Display for KeepReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            KeepReason::SessionRunning => f.write_str("a session using it is running"),
            KeepReason::NoServerStatus(s) => {
                write!(f, "the server has no status for session {s}")
            }
            KeepReason::TicketOpen { session, status } => {
                write!(
                    f,
                    "the ticket of session {session} is still open ({status})"
                )
            }
            KeepReason::TicketActive(s) => {
                write!(f, "the ticket of session {s} still has an active session")
            }
            KeepReason::TooNew {
                idle_days,
                retention_days,
            } => write!(
                f,
                "idle {idle_days} day{}, under the {retention_days}-day retention",
                if *idle_days == 1 { "" } else { "s" }
            ),
            KeepReason::TrackedChanges(first) => write!(f, "uncommitted changes ({first})"),
            KeepReason::UntrackedFiles(first) => write!(f, "untracked files ({first})"),
            KeepReason::NotOnRemote => f.write_str("HEAD is on no remote branch (unpushed work)"),
            KeepReason::NotAWorktree(why) => write!(f, "not a conductor worktree: {why}"),
            KeepReason::Git(e) => write!(f, "git failed: {e}"),
        }
    }
}

impl KeepReason {
    /// A short name for the pass's summary line ("kept 40 (31 too new, 9 ticket open)").
    pub fn kind(&self) -> &'static str {
        match self {
            KeepReason::SessionRunning => "running here",
            KeepReason::NoServerStatus(_) => "no server status",
            KeepReason::TicketOpen { .. } => "ticket open",
            KeepReason::TicketActive(_) => "ticket active",
            KeepReason::TooNew { .. } => "too new",
            KeepReason::TrackedChanges(_) => "uncommitted changes",
            KeepReason::UntrackedFiles(_) => "untracked files",
            KeepReason::NotOnRemote => "not on a remote",
            KeepReason::NotAWorktree(_) => "not a worktree",
            KeepReason::Git(_) => "git failed",
        }
    }
}

/// The pass's summary line: counts, the kept ones by reason, what was freed.
pub fn summary_line(report: &PassReport) -> String {
    let mut by: BTreeMap<&'static str, usize> = BTreeMap::new();
    for o in report.worktrees.values() {
        if let WorktreeOutcome::Kept(r) = o {
            *by.entry(r.kind()).or_default() += 1;
        }
    }
    let mut kinds: Vec<(&str, usize)> = by.into_iter().collect();
    kinds.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    let breakdown = if kinds.is_empty() {
        String::new()
    } else {
        let parts: Vec<String> = kinds.iter().map(|(k, n)| format!("{n} {k}")).collect();
        format!(" ({})", parts.join(", "))
    };
    format!(
        "removed {} worktrees and {} artifact dirs, kept {}{breakdown}, freed {} (trigger {})",
        report.removed(),
        report.artifacts_removed,
        report.kept(),
        human_bytes(report.freed_bytes),
        report.trigger
    )
}

/// The daemon's debug sink: `log` when `CONDUCTOR_DEBUG=1`, else nothing.
pub fn debug_log(log: CleanupLog, enabled: bool) -> CleanupLog {
    if enabled { log } else { Arc::new(|_: &str| {}) }
}

/// `CONDUCTOR_DEBUG=1` in this process's environment.
pub fn debug_enabled() -> bool {
    std::env::var("CONDUCTOR_DEBUG").is_ok_and(|v| v == "1")
}

/// The facts the rules before git need.
#[derive(Debug, Clone)]
pub struct GateFacts {
    /// Any owning session is running, starting or assigned here.
    pub busy_locally: bool,
    /// Every owning session, with the server's status for it (None = unknown).
    pub owners: Vec<(String, Option<ServerStatus>)>,
    /// ms epoch of the newest sign of activity.
    pub last_activity_ms: i64,
    pub now_ms: i64,
    pub retention_ms: i64,
}

/// What git says about the worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitFacts {
    /// The first status line of a tracked change, if any.
    pub tracked_change: Option<String>,
    /// The first untracked, non-ignored file, if any.
    pub untracked: Option<String>,
    pub head_on_remote: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Delete,
    Keep(KeepReason),
}

/// Rules 1–3 (cheap, no git): Err = keep. Ok = a candidate, git decides the rest.
pub fn gate(f: &GateFacts) -> Result<(), KeepReason> {
    if f.busy_locally {
        return Err(KeepReason::SessionRunning);
    }
    if f.owners.is_empty() {
        return Err(KeepReason::NotAWorktree("no owning session".into()));
    }
    for (sid, st) in &f.owners {
        match st {
            None => return Err(KeepReason::NoServerStatus(sid.clone())),
            Some(s)
                if !matches!(
                    s.ticket_status,
                    TicketStatus::Done | TicketStatus::Cancelled
                ) =>
            {
                return Err(KeepReason::TicketOpen {
                    session: sid.clone(),
                    status: s.ticket_status.to_string(),
                });
            }
            Some(s) if s.active => return Err(KeepReason::TicketActive(sid.clone())),
            Some(_) => {}
        }
    }
    let idle = f.now_ms - f.last_activity_ms;
    if idle < f.retention_ms {
        return Err(KeepReason::TooNew {
            idle_days: idle.max(0) / DAY_MS,
            retention_days: f.retention_ms / DAY_MS,
        });
    }
    Ok(())
}

/// Every rule: [`gate`], then a clean tree with no untracked files, then HEAD on a remote.
pub fn decide(f: &GateFacts, git: &GitFacts) -> Verdict {
    if let Err(r) = gate(f) {
        return Verdict::Keep(r);
    }
    if let Some(l) = &git.tracked_change {
        return Verdict::Keep(KeepReason::TrackedChanges(l.clone()));
    }
    if let Some(l) = &git.untracked {
        return Verdict::Keep(KeepReason::UntrackedFiles(l.clone()));
    }
    if !git.head_on_remote {
        return Verdict::Keep(KeepReason::NotOnRemote);
    }
    Verdict::Delete
}

/// `check_clean`'s dirty lines → (first tracked change, first untracked file). `??` lines are
/// untracked; everything else (status lines, hidden index bits, git errors) counts as tracked.
pub fn split_dirty(lines: &[String]) -> (Option<String>, Option<String>) {
    let tracked = lines.iter().find(|l| !l.starts_with("?? ")).cloned();
    let untracked = lines
        .iter()
        .find_map(|l| l.strip_prefix("?? ").map(str::to_string));
    (tracked, untracked)
}

// ------------------------------------------------------------------ the server's answers

/// Where the pass gets server statuses (the daemon: `worktree_status_request`). A session left
/// out of the map is unknown, and its worktree is kept.
pub trait StatusSource: Send + Sync {
    fn statuses(&self, ids: Vec<Uuid>) -> BoxFuture<'_, HashMap<Uuid, ServerStatus>>;
}

/// Ask in chunks of at most WORKTREE_STATUS_MAX.
async fn all_statuses(src: &dyn StatusSource, ids: Vec<Uuid>) -> HashMap<Uuid, ServerStatus> {
    let mut out = HashMap::new();
    for chunk in ids.chunks(WORKTREE_STATUS_MAX) {
        out.extend(src.statuses(chunk.to_vec()).await);
    }
    out
}

// ------------------------------------------------------------------ fs helpers

fn ms_of(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

pub fn now_ms() -> i64 {
    ms_of(SystemTime::now())
}

fn mtime_ms(p: &Path) -> Option<i64> {
    std::fs::symlink_metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .map(ms_of)
}

/// Bytes under `path`, never following symlinks; unreadable entries count 0.
pub fn dir_size(path: &Path) -> u64 {
    let Ok(m) = std::fs::symlink_metadata(path) else {
        return 0;
    };
    if !m.is_dir() {
        return m.len();
    }
    let mut total = 0;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let Ok(m) = std::fs::symlink_metadata(e.path()) else {
                continue;
            };
            if m.is_dir() {
                stack.push(e.path());
            } else {
                total += m.len();
            }
        }
    }
    total
}

/// `1.2 GB` / `340 MB`.
pub fn human_bytes(b: u64) -> String {
    let mb = b as f64 / MIB as f64;
    if mb >= 1024.0 {
        format!("{:.1} GB", mb / 1024.0)
    } else if b >= MIB {
        format!("{} MB", mb.round() as u64)
    } else {
        format!("{} KB", b.div_ceil(1024))
    }
}

/// Rotate every `<dir>/*.log` larger than `max_bytes`: copy it to `<name>.1` (replacing it), then
/// truncate it. Copy-truncate, because launchd and the Windows launcher keep the file open for
/// append. Returns each rotated file with the bytes moved out of it, or why it failed.
pub fn rotate_logs(dir: &Path, max_bytes: u64) -> Vec<(PathBuf, Result<u64, String>)> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "log"))
        .collect();
    files.sort();
    for p in files {
        let Ok(m) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if !m.is_file() || m.len() <= max_bytes {
            continue;
        }
        let mut rotated = p.clone().into_os_string();
        rotated.push(".1");
        let r = std::fs::copy(&p, PathBuf::from(rotated))
            .and_then(|_| std::fs::OpenOptions::new().write(true).open(&p))
            .and_then(|f| f.set_len(0))
            .map(|_| m.len())
            .map_err(|e| e.to_string());
        out.push((p, r));
    }
    out
}

/// The worktree's git dir from its `.git` file (`gitdir: <clone>/.git/worktrees/<name>`), read
/// without running git in the (agent-writable) worktree.
fn worktree_git_dir(wt: &Path) -> Result<PathBuf, String> {
    let dot = wt.join(".git");
    let m = std::fs::symlink_metadata(&dot).map_err(|_| "no .git".to_string())?;
    if !m.is_file() {
        return Err(".git is not a worktree link".into());
    }
    let text = std::fs::read_to_string(&dot).map_err(|e| e.to_string())?;
    let rel = text
        .trim()
        .strip_prefix("gitdir:")
        .map(str::trim)
        .ok_or("unreadable .git file")?;
    let p = PathBuf::from(rel);
    Ok(if p.is_absolute() { p } else { wt.join(p) })
}

/// The clone a worktree belongs to: `<clone>/.git/worktrees/<name>` → `<clone>`, which must be
/// under `<root>/repos`.
fn owning_clone(git_dir: &Path, repos_dir: &Path) -> Result<PathBuf, String> {
    let dot_git = git_dir
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == "worktrees"))
        .and_then(Path::parent)
        .ok_or("its git dir is not under .git/worktrees")?;
    let clone = dot_git.parent().ok_or("no clone")?.to_path_buf();
    let repos = std::fs::canonicalize(repos_dir).map_err(|e| e.to_string())?;
    let real = std::fs::canonicalize(&clone).map_err(|e| e.to_string())?;
    if real
        .parent()
        .is_some_and(|p| platform::same_path(p, &repos))
    {
        Ok(clone)
    } else {
        Err(format!(
            "{} is not a clone under {}",
            clone.display(),
            repos_dir.display()
        ))
    }
}

/// The worktree's HEAD commit, from its git dir's `HEAD` file resolved in the clone.
async fn worktree_head(ws: &Workspace, clone: &Path, git_dir: &Path) -> Result<String, String> {
    let head = std::fs::read_to_string(git_dir.join("HEAD")).map_err(|e| e.to_string())?;
    let head = head.trim();
    let rev = match head.strip_prefix("ref:") {
        Some(r) => format!("{}^{{commit}}", r.trim()),
        None => format!("{head}^{{commit}}"),
    };
    if rev.starts_with('-') {
        return Err("bad HEAD".into());
    }
    let out = ws
        .git_in(clone, &["rev-parse", "--verify", "--quiet", &rev])
        .await
        .map_err(|e| e.text())?;
    let sha = out.trim().to_string();
    if crate::exec::is_sha(&sha) {
        Ok(sha)
    } else {
        Err(format!("HEAD does not resolve ({head})"))
    }
}

// ------------------------------------------------------------------ the pass

/// Is any of these sessions running, starting or assigned here (the daemon's state)?
pub type BusyFn = Arc<dyn Fn(&[String]) -> bool + Send + Sync>;
pub type CleanupLog = Arc<dyn Fn(&str) + Send + Sync>;

pub struct PassCtx {
    pub root: PathBuf,
    pub workspace: Arc<Workspace>,
    pub store: Arc<Mutex<DaemonStore>>,
    pub config: CleanupConfig,
    pub trigger: CleanupTrigger,
    /// The pass's clock (tests set it ahead to make worktrees old).
    pub now_ms: i64,
    pub busy: BusyFn,
    pub log: CleanupLog,
    /// Per-worktree lines ("kept wt/…: …"): the debug sink, so a root with a hundred worktrees
    /// logs one summary line per pass.
    pub debug: CleanupLog,
}

/// One worktree's outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeOutcome {
    Removed { bytes: u64 },
    Kept(KeepReason),
}

#[derive(Debug, Clone)]
pub struct PassReport {
    pub at_ms: i64,
    pub trigger: CleanupTrigger,
    /// `wt/<name>` → outcome.
    pub worktrees: BTreeMap<String, WorktreeOutcome>,
    pub artifacts_removed: usize,
    pub logs_rotated: usize,
    pub freed_bytes: u64,
}

impl PassReport {
    pub fn removed(&self) -> usize {
        self.worktrees
            .values()
            .filter(|o| matches!(o, WorktreeOutcome::Removed { .. }))
            .count()
    }

    pub fn kept(&self) -> usize {
        self.worktrees.len() - self.removed()
    }

    /// `heartbeat.disk.last_cleanup`.
    pub fn wire(&self) -> serde_json::Value {
        let at = UNIX_EPOCH + Duration::from_millis(self.at_ms.max(0) as u64);
        serde_json::json!({
            "at": crate::claude::outcome_server::iso_string(at),
            "trigger": self.trigger,
            "removed": self.removed(),
            "kept": self.kept(),
            "freed_mb": self.freed_bytes / MIB,
        })
    }
}

struct Candidate {
    name: String,
    path: PathBuf,
    owners: Vec<String>,
    gate: GateFacts,
}

/// The sessions owning `wt`: its dir name (when a session id) and every stored session whose
/// worktree is that dir (an ADR-0008 reopen); with the newest `last_used_at` among them.
fn owners_of(wt: &Path, name: &str, store: &DaemonStore) -> (Vec<String>, i64) {
    let mut owners = Vec::new();
    if Uuid::parse_str(name).is_ok() {
        owners.push(name.to_string());
    }
    let mut last_used = 0;
    for (sid, s) in store.sessions() {
        let p = Path::new(&s.worktree_path);
        if p == wt || platform::same_path(p, wt) {
            if !owners.contains(sid) {
                owners.push(sid.clone());
            }
            last_used = last_used.max(s.last_used_at);
        }
    }
    (owners, last_used)
}

/// One cleanup pass (see the module doc). Never fails: every problem keeps what it touches and is
/// logged.
pub async fn run_pass(ctx: &PassCtx, status: &dyn StatusSource) -> PassReport {
    let log = |m: &str| (ctx.log)(&format!("cleanup: {m}"));
    let retention_ms = ctx.config.worktree_retention_days as i64 * DAY_MS;
    let wt_dir = ctx.root.join("wt");
    let repos_dir = ctx.root.join("repos");
    let artifacts_dir = ctx.root.join("artifacts");
    let mut report = PassReport {
        at_ms: ctx.now_ms,
        trigger: ctx.trigger,
        worktrees: BTreeMap::new(),
        artifacts_removed: 0,
        logs_rotated: 0,
        freed_bytes: 0,
    };

    // 1. The worktrees and their owners.
    let mut dirs: Vec<(String, PathBuf)> = std::fs::read_dir(&wt_dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
                .collect()
        })
        .unwrap_or_default();
    dirs.sort();
    let mut owned: Vec<(String, PathBuf, Vec<String>, i64)> = Vec::new();
    {
        let store = ctx.store.lock().unwrap_or_else(|e| e.into_inner());
        for (name, path) in dirs {
            let (owners, last_used) = owners_of(&path, &name, &store);
            owned.push((name, path, owners, last_used));
        }
    }
    let artifact_dirs: Vec<(String, PathBuf)> = std::fs::read_dir(&artifacts_dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
                .filter(|(n, _)| Uuid::parse_str(n).is_ok())
                .collect()
        })
        .unwrap_or_default();

    // 2. Ask the server once for every session involved.
    let mut ids: Vec<Uuid> = owned
        .iter()
        .flat_map(|(_, _, o, _)| o.iter())
        .chain(artifact_dirs.iter().map(|(n, _)| n))
        .filter_map(|s| Uuid::parse_str(s).ok())
        .collect();
    ids.sort();
    ids.dedup();
    let statuses = if ids.is_empty() {
        HashMap::new()
    } else {
        all_statuses(status, ids).await
    };
    let status_of = |sid: &str| {
        Uuid::parse_str(sid)
            .ok()
            .and_then(|u| statuses.get(&u).copied())
    };

    // 3. The cheap rules.
    let mut candidates = Vec::new();
    for (name, path, owners, last_used) in owned {
        let key = format!("wt/{name}");
        let git_dir = worktree_git_dir(&path);
        let mut last = last_used;
        for p in [path.clone(), path.join(".git")] {
            last = last.max(mtime_ms(&p).unwrap_or(0));
        }
        if let Ok(g) = &git_dir {
            for f in ["index", "HEAD", "logs/HEAD"] {
                last = last.max(mtime_ms(&g.join(f)).unwrap_or(0));
            }
        }
        let gate_facts = GateFacts {
            busy_locally: (ctx.busy)(&owners),
            owners: owners.iter().map(|s| (s.clone(), status_of(s))).collect(),
            last_activity_ms: last,
            now_ms: ctx.now_ms,
            retention_ms,
        };
        if let Err(r) = gate(&gate_facts) {
            report.worktrees.insert(key, WorktreeOutcome::Kept(r));
            continue;
        }
        candidates.push(Candidate {
            name,
            path,
            owners,
            gate: gate_facts,
        });
    }

    // 4. Group the candidates by clone; fetch each clone once.
    let mut by_clone: BTreeMap<PathBuf, Vec<(Candidate, PathBuf)>> = BTreeMap::new();
    for c in candidates {
        let key = format!("wt/{}", c.name);
        match worktree_git_dir(&c.path).and_then(|g| Ok((owning_clone(&g, &repos_dir)?, g))) {
            Ok((clone, g)) => by_clone.entry(clone).or_default().push((c, g)),
            Err(why) => {
                report
                    .worktrees
                    .insert(key, WorktreeOutcome::Kept(KeepReason::NotAWorktree(why)));
            }
        }
    }
    for (clone, cands) in by_clone {
        if let Err(e) = ctx.workspace.fetch_all_prune(&clone).await {
            let why = format!("fetch in {} failed: {}", clone.display(), e.text());
            for (c, _) in cands {
                report.worktrees.insert(
                    format!("wt/{}", c.name),
                    WorktreeOutcome::Kept(KeepReason::Git(why.clone())),
                );
            }
            continue;
        }
        for (c, git_dir) in cands {
            let key = format!("wt/{}", c.name);
            let outcome = one_worktree(ctx, &clone, &c, &git_dir).await;
            if let WorktreeOutcome::Removed { bytes } = outcome {
                report.freed_bytes += bytes;
            }
            report.worktrees.insert(key, outcome);
        }
    }

    // 5. Artifacts of released sessions.
    for (sid, dir) in artifact_dirs {
        let released = status_of(&sid).is_some_and(|s| s.released());
        let old = ctx.now_ms - mtime_ms(&dir).unwrap_or(ctx.now_ms) >= retention_ms;
        if !released || !old || (ctx.busy)(std::slice::from_ref(&sid)) {
            continue;
        }
        let bytes = dir_size(&dir);
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => {
                report.artifacts_removed += 1;
                report.freed_bytes += bytes;
                log(&format!("removed artifacts/{sid} ({})", human_bytes(bytes)));
            }
            Err(e) => log(&format!("could not remove artifacts/{sid}: {e}")),
        }
    }

    // 6. Logs.
    for (p, r) in rotate_logs(&ctx.root.join("logs"), ctx.config.log_max_mb * MIB) {
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned());
        let name = name.unwrap_or_default();
        match r {
            Ok(b) => {
                report.logs_rotated += 1;
                log(&format!(
                    "rotated logs/{name} ({}) to {name}.1",
                    human_bytes(b)
                ));
            }
            Err(e) => log(&format!("could not rotate logs/{name}: {e}")),
        }
    }

    // 7. The log lines.
    for (key, o) in &report.worktrees {
        match o {
            WorktreeOutcome::Removed { bytes } => {
                log(&format!("removed {key} ({})", human_bytes(*bytes)))
            }
            WorktreeOutcome::Kept(r) => (ctx.debug)(&format!("cleanup: kept {key}: {r}")),
        }
    }
    log(&summary_line(&report));
    report
}

/// Rules 4–5 for one candidate, then the removal.
async fn one_worktree(
    ctx: &PassCtx,
    clone: &Path,
    c: &Candidate,
    git_dir: &Path,
) -> WorktreeOutcome {
    let clean = check_clean(&c.path, None).await;
    let (tracked_change, untracked) = split_dirty(clean.dirty.as_deref().unwrap_or(&[]));
    let head_on_remote = if tracked_change.is_none() && untracked.is_none() {
        let head = match worktree_head(&ctx.workspace, clone, git_dir).await {
            Ok(h) => h,
            Err(e) => return WorktreeOutcome::Kept(KeepReason::Git(e)),
        };
        match ctx
            .workspace
            .git_in(clone, &["branch", "-r", "--contains", &head])
            .await
        {
            Ok(out) => !out.trim().is_empty(),
            Err(e) => return WorktreeOutcome::Kept(KeepReason::Git(e.text())),
        }
    } else {
        false
    };
    let facts = GitFacts {
        tracked_change,
        untracked,
        head_on_remote,
    };
    if let Verdict::Keep(r) = decide(&c.gate, &facts) {
        return WorktreeOutcome::Kept(r);
    }
    let bytes = dir_size(&c.path);
    let busy = ctx.busy.clone();
    let owners = c.owners.clone();
    match ctx
        .workspace
        .remove_worktree(clone, &c.path, move || !busy(&owners))
        .await
    {
        Ok(true) => WorktreeOutcome::Removed { bytes },
        Ok(false) => WorktreeOutcome::Kept(KeepReason::SessionRunning),
        Err(e) => WorktreeOutcome::Kept(KeepReason::Git(e.text())),
    }
}

#[cfg(test)]
mod tests;
