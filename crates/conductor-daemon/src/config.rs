//! Port of `packages/daemon/src/config.ts` (MR-T05): daemon configuration (M1-T05; 07 §Compute,
//! §Ports). Everything comes from env vars with defaults that work for a single laptop talking to
//! an orchestrator on localhost, plus `<root>/config.json` (M2-T10) and `<root>/machine.json`
//! (M2-T04, `credential`).
//!
//! The env is always passed in ([`Env`]), never read inside, so every rule is a pure test.

use crate::credential::{
    self, CredentialError, MachineCredential, credential_path, daemon_ws_url, is_secure_or_loopback,
};
use crate::platform::{self, Platform, PrivateError, machine};
use conductor_protocol::{
    CONDUCTOR_PORT_ENV, DEFAULT_CONDUCTOR_PORT, WorkingCopyMode, api_paths,
    repo::is_canonical_remote,
};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::{Path, PathBuf};

/// The environment (`process.env`).
pub type Env = HashMap<String, String>;

/// This process's environment.
pub fn process_env() -> Env {
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Credential(#[from] CredentialError),
    #[error(transparent)]
    Private(#[from] PrivateError),
}

impl From<io::Error> for ConfigError {
    fn from(e: io::Error) -> Self {
        ConfigError::Private(e.into())
    }
}

fn invalid(msg: impl Into<String>) -> ConfigError {
    ConfigError::Invalid(msg.into())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PortPoolConfig {
    /// First port of the pool (inclusive).
    pub start: u32,
    /// Last port of the pool (inclusive).
    pub end: u32,
    /// Ports per session range (07: default 10).
    pub range_size: u32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BackoffConfig {
    pub initial_ms: u64,
    pub max_ms: u64,
    pub factor: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DaemonConfig {
    /// Full WS URL: CONDUCTOR_ORCHESTRATOR_URL, else the enrolled `url` (https → wss) + daemonWs,
    /// else `ws://<host>:<CONDUCTOR_PORT>` + `API_PATHS.daemonWs`.
    pub orchestrator_url: String,
    /// Root dir: shared clones (`repos/`), worktrees (`wt/`), daemon state (`state/`),
    /// `machine.json`.
    pub root_dir: PathBuf,
    /// The enrolled `machine_id`, else (local mode) CONDUCTOR_MACHINE_ID or the hostname.
    pub machine_id: String,
    /// The machine credential sent on the WS upgrade (M2-T04); None in local mode. Never logged.
    pub credential: Option<String>,
    /// `register.daemon_version`: the crate version, `+<CONDUCTOR_BUILD_SHA>` when set.
    pub daemon_version: String,
    pub tags: Vec<String>,
    /// Advertised CPU budget (cores) after the owner reserve (07).
    pub budget_cpu: u64,
    /// Advertised memory budget (MB) after the owner reserve (07).
    pub budget_mem_mb: u64,
    pub max_sessions: u64,
    pub max_concurrent_builds: u64,
    /// ADR-0033 P2: one-shot `assistant_job` slots, outside `max_sessions` (CONDUCTOR_LIGHT_SLOTS,
    /// default 1). Env only, so `config.json` and `machine.json` are unchanged.
    pub light_slots: u64,
    pub port_pool: PortPoolConfig,
    /// Refuse start_session / run_cmd with `memory_pressure` below this much free memory.
    pub min_free_mem_mb: u64,
    /// Delay before the next request_work after `no_work`.
    pub work_poll_ms: u64,
    /// A `work_assignment` holds a slot until its start_session arrives, at most this long.
    pub assignment_hold_ms: u64,
    /// Heartbeat interval until `registered` says otherwise.
    pub heartbeat_interval_ms: u64,
    pub reconnect: BackoffConfig,
    /// After `complete_state` + `turn_end` the daemon calls end(); kill() if still alive after
    /// this.
    pub end_grace_ms: u64,
    /// ADR-0049: after an "Interrupt & send", the message waits for the interrupted turn to end;
    /// if it hasn't ended after this long, the message is written anyway.
    pub interrupt_grace_ms: u64,
    /// Grace passed to DriverSession.kill (SIGTERM → SIGKILL).
    pub kill_grace_ms: u64,
    /// The commit identity agents use (`GIT_AUTHOR_*` / `GIT_COMMITTER_*`): see
    /// [`resolve_git_identity`].
    pub git_name: String,
    pub git_email: String,
    /// WF-T02: the identity fell back to `conductor <conductor@localhost>` (no env var and no
    /// global git config for a field). Logged at startup and reported in the inventory.
    pub git_identity_missing: bool,
    /// Clone absolute paths / `file://` repos (M1-T14). Default false; the E2E sets it.
    pub allow_local_repos: bool,
    /// When non-empty, only these remote repo hosts are cloned (M1-T14). Default: any host.
    pub allowed_repo_hosts: Vec<String>,
    /// Claude Code's config dir, where it writes session transcripts
    /// (`projects/<cwd-slug>/<id>.jsonl`, ADR-0008). Default: `CLAUDE_CONFIG_DIR`, else
    /// `~/.claude`.
    pub claude_config_dir: PathBuf,
    /// M2-T10: CONDUCTOR_ROOTS (PATH-like), absolute; None = use `config.json`'s `roots`, which
    /// every scan re-reads.
    pub roots_override: Option<Vec<PathBuf>>,
    /// Tests only: CONDUCTOR_TEST_REMOTE_ALIASES (`<path>=<host/org/repo>,…`) gives local test
    /// repos a canonical remote in the inventory. Parsed only with allow_local_repos, else empty.
    pub test_remote_aliases: BTreeMap<PathBuf, String>,
    /// The inventory rescan interval (ADR-0013: 10 minutes).
    pub inventory_interval_ms: u64,
}

/// Defaults: 1 core / 2 GB reserved per session (07), 25 % owner reserve on the machine.
pub const OWNER_RESERVE: f64 = 0.25;
pub const SESSION_CPU: u64 = 1;
pub const SESSION_MEM_MB: u64 = 2048;

fn raw<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).filter(|s| !s.is_empty())
}

/// JS `Number(raw)` for the shapes an env var holds: whitespace trimmed, `""` → 0, decimal with a
/// sign, fraction and exponent, `0x`/`0o`/`0b`. None for NaN.
fn js_number(raw: &str) -> Option<f64> {
    let t = raw.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = t.strip_prefix(prefix) {
            return u64::from_str_radix(digits, radix).ok().map(|n| n as f64);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return Some(f64::INFINITY),
        "-Infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    let ok = t
        .bytes()
        .all(|c| c.is_ascii_digit() || matches!(c, b'+' | b'-' | b'.' | b'e' | b'E'))
        && t.bytes().any(|c| c.is_ascii_digit());
    if !ok {
        return None;
    }
    t.parse::<f64>().ok()
}

fn int(env: &Env, name: &str, fallback: u64, min: u64) -> Result<u64, ConfigError> {
    let Some(r) = raw(env, name) else {
        return Ok(fallback);
    };
    match js_number(r) {
        Some(n) if n.fract() == 0.0 && n.is_finite() && n >= min as f64 => Ok(n as u64),
        _ => Err(invalid(format!("{name}={r} is not an integer >= {min}"))),
    }
}

fn str_or(env: &Env, name: &str, fallback: &str) -> String {
    raw(env, name).unwrap_or(fallback).to_string()
}

fn list(env: &Env, name: &str) -> Vec<String> {
    raw(env, name)
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .collect()
}

fn bool_or(env: &Env, name: &str, fallback: bool) -> Result<bool, ConfigError> {
    let Some(r) = raw(env, name) else {
        return Ok(fallback);
    };
    match r.to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" => Ok(true),
        "0" | "false" | "no" => Ok(false),
        _ => Err(invalid(format!(
            "{name}={r} is not a boolean (1/0, true/false)"
        ))),
    }
}

/// `conductorPort(env)` (`@conductor/shared`): CONDUCTOR_PORT, default 7400.
pub fn conductor_port(env: &Env) -> Result<u16, ConfigError> {
    let Some(r) = env.get(CONDUCTOR_PORT_ENV).filter(|s| !s.is_empty()) else {
        return Ok(DEFAULT_CONDUCTOR_PORT);
    };
    match js_number(r) {
        Some(n) if n.fract() == 0.0 && (1.0..=65535.0).contains(&n) => Ok(n as u16),
        _ => Err(invalid(format!(
            "{CONDUCTOR_PORT_ENV}={r} is not a TCP port"
        ))),
    }
}

// ------------------------------------------------------------------------------- config.json

/// One repo's settings in `config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoFileConfig {
    pub mode: WorkingCopyMode,
}

/// `<root>/config.json` (M2-T10, `conductor-daemon config`): the repo roots the inventory scans and
/// the per-repo working-copy mode (U-060; default `reference`). Written 0600.
///
/// `repos` is kept sorted by repo; TS kept insertion order. Both read either.
///
/// `auto_update` (ADR-0021 §4, MR-T14; Rust only, TS never had it): `conductor-daemon config
/// auto-update on|off`, default on. Written only when off, so a file without it stays unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonFileConfig {
    #[serde(default)]
    pub roots: Vec<String>,
    #[serde(default)]
    pub repos: BTreeMap<String, RepoFileConfig>,
    #[serde(default = "yes", skip_serializing_if = "is_yes")]
    pub auto_update: bool,
    /// 07 §Worktree cleanup: the cleanup pass's settings. Written only when changed from the
    /// defaults, so a file without it stays unchanged.
    #[serde(default, skip_serializing_if = "CleanupConfig::is_default")]
    pub cleanup: CleanupConfig,
    /// ADR-0013 amendment 2026-12-04: how deep the repo walk goes and what it skips. Written only
    /// when changed from the defaults.
    #[serde(default, skip_serializing_if = "InventoryConfig::is_default")]
    pub inventory: InventoryConfig,
}

/// `config.json` `inventory`: the repo walk's settings. Every field is optional in the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct InventoryConfig {
    /// The deepest folder level below a root where a repo is found (1–10; default 6).
    pub max_depth: usize,
    /// Folders the walk never enters: a name (matched at any level, case-insensitively) or an
    /// absolute path.
    pub exclude: Vec<String>,
}

impl Default for InventoryConfig {
    fn default() -> Self {
        InventoryConfig {
            max_depth: crate::inventory::repos::MAX_DEPTH,
            exclude: Vec::new(),
        }
    }
}

impl InventoryConfig {
    pub fn is_default(&self) -> bool {
        *self == InventoryConfig::default()
    }

    fn check(&self) -> Result<(), String> {
        if !(1..=10).contains(&self.max_depth) {
            return Err("inventory.max_depth: must be between 1 and 10".into());
        }
        if self.exclude.iter().any(|e| e.trim().is_empty()) {
            return Err("inventory.exclude: an entry is empty".into());
        }
        Ok(())
    }
}

/// `config.json` `cleanup` (07 §Worktree cleanup): when and how the daemon removes old session
/// worktrees, artifacts and logs. Every field is optional in the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CleanupConfig {
    /// false = no cleanup pass at all (the heartbeat still reports the disk).
    pub enabled: bool,
    /// A released worktree (or artifacts dir) is removed only after this many idle days (>= 1).
    pub worktree_retention_days: u64,
    /// Hours between scheduled passes (>= 1).
    pub interval_hours: u64,
    /// Below this much free disk (percent of the disk, 0–50; 0 = off) a pass runs early and the
    /// machine shows "Low disk".
    pub disk_low_percent: u64,
    /// `<root>/logs/*.log` files over this many MiB are rotated (>= 1).
    pub log_max_mb: u64,
}

impl Default for CleanupConfig {
    fn default() -> Self {
        CleanupConfig {
            enabled: true,
            worktree_retention_days: 7,
            interval_hours: 24,
            disk_low_percent: 10,
            log_max_mb: 10,
        }
    }
}

impl CleanupConfig {
    pub fn is_default(&self) -> bool {
        *self == CleanupConfig::default()
    }

    fn check(&self) -> Result<(), String> {
        if self.worktree_retention_days < 1 {
            return Err("cleanup.worktree_retention_days: must be at least 1".into());
        }
        if self.interval_hours < 1 {
            return Err("cleanup.interval_hours: must be at least 1".into());
        }
        if self.disk_low_percent > 50 {
            return Err("cleanup.disk_low_percent: must be between 0 and 50".into());
        }
        if self.log_max_mb < 1 {
            return Err("cleanup.log_max_mb: must be at least 1".into());
        }
        Ok(())
    }
}

fn yes() -> bool {
    true
}

fn is_yes(b: &bool) -> bool {
    *b
}

impl Default for DaemonFileConfig {
    fn default() -> Self {
        DaemonFileConfig {
            roots: Vec::new(),
            repos: BTreeMap::new(),
            auto_update: true,
            cleanup: CleanupConfig::default(),
            inventory: InventoryConfig::default(),
        }
    }
}

impl DaemonFileConfig {
    fn check(&self) -> Result<(), String> {
        if self.roots.iter().any(String::is_empty) {
            return Err("roots: a root is an empty string".into());
        }
        self.cleanup.check()?;
        self.inventory.check()
    }
}

pub fn file_config_path(root_dir: &Path) -> PathBuf {
    root_dir.join("config.json")
}

/// `<root>/config.json`, or the defaults when it doesn't exist. Errs (naming the file) if invalid.
pub fn read_file_config(root_dir: &Path) -> Result<DaemonFileConfig, ConfigError> {
    let path = file_config_path(root_dir);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(DaemonFileConfig::default()),
        Err(e) => return Err(e.into()),
    };
    let p = path.display();
    let raw: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| invalid(format!("{p} is not valid JSON")))?;
    // The zod issue text can't be reproduced; serde's message names the field and the problem.
    let cfg: DaemonFileConfig =
        serde_json::from_value(raw).map_err(|e| invalid(format!("{p} is invalid: {e}")))?;
    cfg.check()
        .map_err(|m| invalid(format!("{p} is invalid: {m}")))?;
    Ok(cfg)
}

/// `JSON.stringify(cfg, null, 2) + "\n"`.
pub fn file_config_json(cfg: &DaemonFileConfig) -> String {
    let mut s = serde_json::to_string_pretty(cfg).expect("a config serialises");
    s.push('\n');
    s
}

/// Write `<root>/config.json` atomically, private (0600 / owner-only DACL). Returns its path.
pub fn write_file_config(root_dir: &Path, cfg: &DaemonFileConfig) -> Result<PathBuf, ConfigError> {
    cfg.check().map_err(invalid)?;
    platform::mkdir_private(root_dir)?;
    let path = file_config_path(root_dir);
    platform::write_private_file(&path, file_config_json(cfg).as_bytes())?;
    Ok(path)
}

/// CONDUCTOR_ROOTS (`:`-separated on POSIX, `;` on Windows), resolved; None when unset.
pub fn roots_from_env(env: &Env) -> Option<Vec<PathBuf>> {
    let r = env.get("CONDUCTOR_ROOTS")?;
    if r.trim().is_empty() {
        return None;
    }
    Some(
        r.split(Platform::current().path_delimiter())
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(platform::resolve)
            .collect(),
    )
}

/// CONDUCTOR_TEST_REMOTE_ALIASES `<path>=<host/org/repo>,…`; errs on a bad entry.
pub fn parse_remote_aliases(raw: &str) -> Result<BTreeMap<PathBuf, String>, ConfigError> {
    let mut out = BTreeMap::new();
    for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (path, remote) = match item.rfind('=') {
            Some(eq) if eq > 0 => (&item[..eq], &item[eq + 1..]),
            _ => ("", ""),
        };
        if path.is_empty() || !is_canonical_remote(remote) {
            return Err(invalid(format!(
                "CONDUCTOR_TEST_REMOTE_ALIASES entry {} is not <path>=<host/org/repo>",
                serde_json::to_string(item).unwrap_or_default()
            )));
        }
        out.insert(platform::resolve(path), remote.to_string());
    }
    Ok(out)
}

// ------------------------------------------------------------------------------- loadConfig

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineFacts {
    pub cpu_total: u64,
    pub mem_total_mb: u64,
    pub hostname: String,
    pub home: PathBuf,
    /// `git config --global user.name` / `user.email` (WF-T02); only
    /// [`machine_facts_with_git_identity`] reads it, [`machine_facts`] leaves it empty.
    pub git_config: GitIdentity,
}

pub fn machine_facts() -> MachineFacts {
    MachineFacts {
        cpu_total: machine::cpu_count() as u64,
        mem_total_mb: machine::total_mem_bytes() / (1024 * 1024),
        hostname: machine::hostname(),
        home: machine::home_dir(),
        git_config: GitIdentity::default(),
    }
}

/// [`machine_facts`] plus the global git identity: what `run` loads its config with. Kept out of
/// [`machine_facts`], which also runs on every WS (re)connect, so a register never waits on two
/// blocking git spawns.
pub fn machine_facts_with_git_identity() -> MachineFacts {
    MachineFacts {
        git_config: read_global_git_identity(),
        ..machine_facts()
    }
}

/// A git identity as read from git config; a field is None when unset or empty.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GitIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
}

/// The defaults used when neither the env nor git config gives a field.
pub const FALLBACK_GIT_NAME: &str = "conductor";
pub const FALLBACK_GIT_EMAIL: &str = "conductor@localhost";

/// `git config --global --get <key>`, trimmed; None when git is missing, the key is unset or empty,
/// or it takes longer than 5 s. Reads `$HOME/.gitconfig` (or `GIT_CONFIG_GLOBAL`, XDG) of this
/// process, so a service with another HOME sees none.
fn global_git_config(key: &str) -> Option<String> {
    let opts = platform::spawn::CliOptions {
        timeout: Some(std::time::Duration::from_secs(5)),
        ..Default::default()
    };
    let args = ["config", "--global", "--get", key].map(String::from);
    let out = platform::spawn::exec_file_cli_sync("git", &args, &opts).ok()?;
    if !out.status.success() {
        return None;
    }
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!v.is_empty()).then_some(v)
}

/// The machine owner's global git identity (WF-T02).
pub fn read_global_git_identity() -> GitIdentity {
    GitIdentity {
        name: global_git_config("user.name"),
        email: global_git_config("user.email"),
    }
}

/// The commit identity, each field on its own: CONDUCTOR_GIT_NAME / CONDUCTOR_GIT_EMAIL when set,
/// else the global git config, else `conductor` / `conductor@localhost`. The bool is true when
/// either field fell back (a half identity still commits as conductor@localhost).
pub fn resolve_git_identity(env: &Env, git: &GitIdentity) -> (String, String, bool) {
    let pick = |var: &str, from_git: &Option<String>, fallback: &str| -> (String, bool) {
        match raw(env, var).or(from_git.as_deref().filter(|s| !s.is_empty())) {
            Some(v) => (v.to_string(), false),
            None => (fallback.to_string(), true),
        }
    };
    let (name, name_missing) = pick("CONDUCTOR_GIT_NAME", &git.name, FALLBACK_GIT_NAME);
    let (email, email_missing) = pick("CONDUCTOR_GIT_EMAIL", &git.email, FALLBACK_GIT_EMAIL);
    (name, email, name_missing || email_missing)
}

/// The startup warning when the identity fell back, else None.
pub fn git_identity_warning(config: &DaemonConfig) -> Option<String> {
    config.git_identity_missing.then(|| {
        format!(
            "WARNING: no git identity: set CONDUCTOR_GIT_NAME/CONDUCTOR_GIT_EMAIL or git config \
             --global user.name/user.email, then restart the daemon; agent commits will be \
             authored {} <{}>",
            config.git_name, config.git_email
        )
    })
}

/// `<root>`: CONDUCTOR_ROOT, default `~/.conductor`.
pub fn root_dir_from(env: &Env, home: &Path) -> PathBuf {
    match raw(env, "CONDUCTOR_ROOT") {
        Some(r) => platform::resolve(r),
        None => platform::resolve(home.join(".conductor")),
    }
}

/// The daemon version, [`version_string`] of the crate version, the build number baked in at
/// compile time ([`pick_build_number`]) and the sha from [`pick_build_sha`]. A CI build is
/// `<major>.<minor>.<commit count>+<sha7>`; a build without a number keeps `<crate version>[+sha]`.
pub fn daemon_version(env: &Env) -> String {
    version_string(
        env!("CARGO_PKG_VERSION"),
        pick_build_number(option_env!("CONDUCTOR_BUILD_NUMBER")),
        pick_build_sha(
            raw(env, "CONDUCTOR_BUILD_SHA"),
            option_env!("CONDUCTOR_BUILD_SHA"),
        ),
    )
}

/// `<major>.<minor>.<number>` of `base` when there is a build number (the patch, and any
/// prerelease or build of `base`, are replaced by it), else `base`; then `+<sha>` if any.
/// `package-daemon.sh` builds the same string for the tarball name.
pub fn version_string(base: &str, number: Option<&str>, sha: Option<&str>) -> String {
    let core = match number {
        Some(n) => {
            let plain = base.split(['-', '+']).next().unwrap_or(base);
            let mut parts = plain.split('.');
            let major = parts.next().unwrap_or("0");
            let minor = parts.next().unwrap_or("0");
            format!("{major}.{minor}.{n}")
        }
        None => base.to_string(),
    };
    match sha {
        Some(sha) => format!("{core}+{sha}"),
        None => core,
    }
}

/// The build number baked in at compile time (`CONDUCTOR_BUILD_NUMBER`, the commit count CI and
/// `build-daemon-dist.sh` pass). It counts only as a semver numeric identifier: 1 to 10 ASCII
/// digits with no leading zero. There is no runtime override, unlike the sha.
pub fn pick_build_number(baked: Option<&str>) -> Option<&str> {
    let n = baked?.trim();
    let ok =
        (1..=10).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()) && !n.starts_with('0');
    ok.then_some(n)
}

/// The build sha: `CONDUCTOR_BUILD_SHA` at runtime, as the TS daemon read it, else the one baked in
/// at compile time (MR-T15: the served tarball's binary has no wrapper to set it, and its
/// `--version` must equal the version the orchestrator serves). A baked value counts only when it
/// is alphanumeric and not `unknown`, cut to 7 characters, as `package-daemon.sh` names it.
pub fn pick_build_sha<'a>(runtime: Option<&'a str>, baked: Option<&'a str>) -> Option<&'a str> {
    if let Some(sha) = runtime.filter(|s| !s.is_empty()) {
        return Some(sha);
    }
    let baked = baked?.trim();
    if baked.is_empty() || baked == "unknown" || !baked.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some(&baked[..baked.len().min(7)])
}

/// [`load_config_with`] reading the real `machine.json`.
pub fn load_config(env: &Env, facts: &MachineFacts) -> Result<DaemonConfig, ConfigError> {
    load_config_with(env, facts, credential::load_credential)
}

/// Build the config from env (see `config.ts`'s `loadConfig` for every variable). When
/// `<root>/machine.json` exists (M2-T04 `enroll`), its `machine_id` replaces CONDUCTOR_MACHINE_ID,
/// its `url` is the default orchestrator URL, and its credential is sent on the WS upgrade; the
/// orchestrator URL must then be wss:// (plain ws:// only to a loopback host).
pub fn load_config_with(
    env: &Env,
    facts: &MachineFacts,
    read_credential: impl Fn(&Path) -> Result<Option<MachineCredential>, CredentialError>,
) -> Result<DaemonConfig, ConfigError> {
    let root_dir = root_dir_from(env, &facts.home);
    let cred = read_credential(&root_dir)?;
    let host = str_or(env, "CONDUCTOR_HOST", "127.0.0.1");
    let env_url = raw(env, "CONDUCTOR_ORCHESTRATOR_URL");
    // TS evaluates the fallback even when the env var wins (a bad CONDUCTOR_PORT still errs).
    let fallback = match &cred {
        Some(c) => daemon_ws_url(&c.url).map_err(invalid)?,
        None => format!(
            "ws://{host}:{}{}",
            conductor_port(env)?,
            api_paths::DAEMON_WS
        ),
    };
    let orchestrator_url = env_url.map_or(fallback, String::from);
    // An enrolled daemon never sends its credential in cleartext off this machine.
    if cred.is_some() {
        let source = match env_url {
            Some(_) => "CONDUCTOR_ORCHESTRATOR_URL".to_string(),
            None => format!("the url in {}", credential_path(&root_dir).display()),
        };
        if !Url::parse(&orchestrator_url).is_ok_and(|u| is_secure_or_loopback(&u)) {
            return Err(invalid(format!(
                "{source} ({orchestrator_url}) is not wss://: refusing to send the machine \
                 credential in cleartext (plain ws:// is allowed only to a loopback host)"
            )));
        }
    }
    let budget_cpu = int(
        env,
        "CONDUCTOR_BUDGET_CPU",
        1.max((facts.cpu_total as f64 * (1.0 - OWNER_RESERVE)).floor() as u64),
        0,
    )?;
    let budget_mem_mb = int(
        env,
        "CONDUCTOR_BUDGET_MEM_MB",
        SESSION_MEM_MB.max((facts.mem_total_mb as f64 * (1.0 - OWNER_RESERVE)).floor() as u64),
        0,
    )?;
    let max_sessions = int(
        env,
        "CONDUCTOR_MAX_SESSIONS",
        1.max((budget_cpu / SESSION_CPU).min(budget_mem_mb / SESSION_MEM_MB)),
        0,
    )?;
    let pool = str_or(env, "CONDUCTOR_PORT_POOL", "41000-48999");
    let (start, end) = parse_pool(&pool).ok_or_else(|| {
        invalid(format!(
            "CONDUCTOR_PORT_POOL={pool} is not \"<start>-<end>\""
        ))
    })?;
    let range_size = int(env, "CONDUCTOR_PORT_RANGE_SIZE", 10, 1)?;
    if start < 1 || end > 65535 || (end as i128) - (start as i128) + 1 < range_size as i128 {
        return Err(invalid(format!(
            "CONDUCTOR_PORT_POOL={pool} cannot hold one range of {range_size}"
        )));
    }
    let port_pool = PortPoolConfig {
        start: start as u32,
        end: end as u32,
        range_size: u32::try_from(range_size).unwrap_or(u32::MAX),
    };
    let allow_local_repos = bool_or(env, "CONDUCTOR_ALLOW_LOCAL_REPOS", false)?;
    let (git_name, git_email, git_identity_missing) = resolve_git_identity(env, &facts.git_config);
    let claude_config_dir = match raw(env, "CLAUDE_CONFIG_DIR") {
        Some(d) => platform::resolve(d),
        None => platform::resolve(facts.home.join(".claude")),
    };
    Ok(DaemonConfig {
        orchestrator_url,
        machine_id: match &cred {
            Some(c) => c.machine_id.clone(),
            None => str_or(env, "CONDUCTOR_MACHINE_ID", &facts.hostname),
        },
        credential: cred.map(|c| c.credential),
        daemon_version: daemon_version(env),
        tags: list(env, "CONDUCTOR_TAGS"),
        budget_cpu,
        budget_mem_mb,
        max_sessions,
        max_concurrent_builds: int(env, "CONDUCTOR_MAX_CONCURRENT_BUILDS", 2, 1)?,
        light_slots: int(env, "CONDUCTOR_LIGHT_SLOTS", 1, 1)?,
        port_pool,
        min_free_mem_mb: int(env, "CONDUCTOR_MIN_FREE_MEM_MB", 512, 0)?,
        work_poll_ms: int(env, "CONDUCTOR_WORK_POLL_MS", 5000, 1)?,
        assignment_hold_ms: 60_000,
        heartbeat_interval_ms: 10_000,
        reconnect: BackoffConfig {
            initial_ms: 500,
            max_ms: 30_000,
            factor: 2.0,
        },
        end_grace_ms: 10_000,
        interrupt_grace_ms: 15_000,
        kill_grace_ms: 5_000,
        git_name,
        git_email,
        git_identity_missing,
        allow_local_repos,
        allowed_repo_hosts: list(env, "CONDUCTOR_ALLOWED_REPO_HOSTS")
            .into_iter()
            .map(|h| h.to_lowercase())
            .collect(),
        claude_config_dir,
        roots_override: roots_from_env(env),
        test_remote_aliases: if allow_local_repos {
            parse_remote_aliases(&str_or(env, "CONDUCTOR_TEST_REMOTE_ALIASES", ""))?
        } else {
            BTreeMap::new()
        },
        inventory_interval_ms: 10 * 60_000,
        root_dir,
    })
}

/// `^(\d+)-(\d+)$`, as numbers (saturating: a huge number fails the range check after).
fn parse_pool(pool: &str) -> Option<(u64, u64)> {
    let (a, b) = pool.split_once('-')?;
    let num = |s: &str| {
        (!s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
            .then(|| s.parse::<u64>().unwrap_or(u64::MAX))
    };
    Some((num(a)?, num(b)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn facts() -> MachineFacts {
        MachineFacts {
            cpu_total: 8,
            mem_total_mb: 16384,
            hostname: "box".into(),
            home: PathBuf::from("/home/me"),
            git_config: GitIdentity::default(),
        }
    }

    fn local(_: &Path) -> Result<Option<MachineCredential>, CredentialError> {
        Ok(None)
    }

    fn cred() -> MachineCredential {
        MachineCredential {
            url: "https://conductor.example.com".into(),
            machine_id: "m-1".into(),
            credential: "secret-xyz".into(),
        }
    }

    fn enrolled(
        c: MachineCredential,
    ) -> impl Fn(&Path) -> Result<Option<MachineCredential>, CredentialError> {
        move |_| Ok(Some(c.clone()))
    }

    fn load(e: &[(&str, &str)]) -> Result<DaemonConfig, ConfigError> {
        load_config_with(&env(e), &facts(), local)
    }

    // ------------------------------------------------------------------ units.test.ts loadConfig

    #[test]
    fn defaults_localhost_orchestrator_owner_reserve_and_port_pool() {
        let c = load(&[]).unwrap();
        assert_eq!(c.orchestrator_url, "ws://127.0.0.1:7400/ws/daemon");
        assert_eq!(c.root_dir, platform::resolve("/home/me/.conductor"));
        assert_eq!(c.machine_id, "box");
        assert_eq!(c.budget_cpu, 6);
        assert_eq!(c.budget_mem_mb, 12288);
        assert_eq!(c.max_sessions, 6); // min(6 cores / 1, 12288 MB / 2048)
        assert_eq!(c.max_concurrent_builds, 2);
        assert_eq!(c.light_slots, 1);
        assert_eq!(
            c.port_pool,
            PortPoolConfig {
                start: 41000,
                end: 48999,
                range_size: 10
            }
        );
    }

    #[test]
    fn reads_env_overrides_and_rejects_bad_values() {
        let c = load(&[
            ("CONDUCTOR_PORT", "7999"),
            ("CONDUCTOR_TAGS", "gpu, mac ,"),
            ("CONDUCTOR_MAX_SESSIONS", "3"),
            ("CONDUCTOR_PORT_POOL", "50000-50099"),
        ])
        .unwrap();
        assert_eq!(c.orchestrator_url, "ws://127.0.0.1:7999/ws/daemon");
        assert_eq!(c.tags, vec!["gpu", "mac"]);
        assert_eq!(c.max_sessions, 3);
        assert_eq!(c.port_pool.start, 50000);
        assert!(load(&[("CONDUCTOR_MAX_SESSIONS", "x")]).is_err());
        assert!(load(&[("CONDUCTOR_PORT_POOL", "5-6")]).is_err());
        assert!(load(&[("CONDUCTOR_MAX_CONCURRENT_BUILDS", "0")]).is_err());
        // The TS messages.
        assert_eq!(
            load(&[("CONDUCTOR_MAX_SESSIONS", "x")])
                .unwrap_err()
                .to_string(),
            "CONDUCTOR_MAX_SESSIONS=x is not an integer >= 0"
        );
        assert_eq!(
            load(&[("CONDUCTOR_PORT_POOL", "5-6")])
                .unwrap_err()
                .to_string(),
            "CONDUCTOR_PORT_POOL=5-6 cannot hold one range of 10"
        );
        assert_eq!(
            load(&[("CONDUCTOR_PORT_POOL", "a-b")])
                .unwrap_err()
                .to_string(),
            "CONDUCTOR_PORT_POOL=a-b is not \"<start>-<end>\""
        );
        assert!(load(&[("CONDUCTOR_PORT", "70000")]).is_err());
    }

    #[test]
    fn local_repos_are_off_by_default_and_repo_hosts_unrestricted_unless_listed() {
        let d = load(&[]).unwrap();
        assert!(!d.allow_local_repos);
        assert!(d.allowed_repo_hosts.is_empty());
        let c = load(&[
            ("CONDUCTOR_ALLOW_LOCAL_REPOS", "true"),
            (
                "CONDUCTOR_ALLOWED_REPO_HOSTS",
                "GitHub.com, gitlab.example.org",
            ),
        ])
        .unwrap();
        assert!(c.allow_local_repos);
        assert_eq!(
            c.allowed_repo_hosts,
            vec!["github.com", "gitlab.example.org"]
        );
        assert!(
            !load(&[("CONDUCTOR_ALLOW_LOCAL_REPOS", "0")])
                .unwrap()
                .allow_local_repos
        );
        assert!(load(&[("CONDUCTOR_ALLOW_LOCAL_REPOS", "maybe")]).is_err());
    }

    // ------------------------------------------------------------------- WF-T02 git identity

    fn with_git(name: Option<&str>, email: Option<&str>) -> MachineFacts {
        MachineFacts {
            git_config: GitIdentity {
                name: name.map(String::from),
                email: email.map(String::from),
            },
            ..facts()
        }
    }

    fn load_git(pairs: &[(&str, &str)], f: &MachineFacts) -> DaemonConfig {
        load_config_with(&env(pairs), f, local).unwrap()
    }

    #[test]
    fn git_identity_env_wins() {
        let c = load_git(
            &[
                ("CONDUCTOR_GIT_NAME", "Env Name"),
                ("CONDUCTOR_GIT_EMAIL", "env@example.com"),
            ],
            &with_git(Some("Git Name"), Some("git@example.com")),
        );
        assert_eq!(c.git_name, "Env Name");
        assert_eq!(c.git_email, "env@example.com");
        assert!(!c.git_identity_missing);
        assert_eq!(git_identity_warning(&c), None);
    }

    #[test]
    fn git_identity_from_git_config_when_env_unset() {
        let c = load_git(&[], &with_git(Some("Ben"), Some("ben@example.com")));
        assert_eq!(
            (c.git_name.as_str(), c.git_email.as_str()),
            ("Ben", "ben@example.com")
        );
        assert!(!c.git_identity_missing);
        // Each field on its own: env name + git-config email.
        let m = load_git(
            &[
                ("CONDUCTOR_GIT_NAME", "Env Name"),
                ("CONDUCTOR_GIT_EMAIL", ""),
            ],
            &with_git(None, Some("ben@example.com")),
        );
        assert_eq!(
            (m.git_name.as_str(), m.git_email.as_str()),
            ("Env Name", "ben@example.com")
        );
        assert!(!m.git_identity_missing);
    }

    #[test]
    fn git_identity_falls_back_and_flags_missing() {
        let c = load_git(&[], &facts());
        assert_eq!(c.git_name, "conductor");
        assert_eq!(c.git_email, "conductor@localhost");
        assert!(c.git_identity_missing);
        let w = git_identity_warning(&c).unwrap();
        assert!(w.starts_with("WARNING: no git identity"), "{w}");
        assert!(w.contains("conductor <conductor@localhost>"), "{w}");
        // A half identity still commits as conductor@localhost.
        let half = load_git(&[], &with_git(Some("Ben"), None));
        assert_eq!(half.git_email, "conductor@localhost");
        assert!(half.git_identity_missing);
    }

    // ------------------------------------------------------- credential.test.ts loadConfig + cred

    #[test]
    fn uses_the_enrolled_machine_id_the_stored_url_and_the_credential() {
        let c = load_config_with(
            &env(&[("CONDUCTOR_MACHINE_ID", "ignored")]),
            &facts(),
            enrolled(cred()),
        )
        .unwrap();
        assert_eq!(c.machine_id, "m-1");
        assert_eq!(c.orchestrator_url, "wss://conductor.example.com/ws/daemon");
        assert_eq!(c.credential.as_deref(), Some("secret-xyz"));
    }

    #[test]
    fn refuses_a_cleartext_url_to_a_non_loopback_host_when_enrolled() {
        let off = env(&[(
            "CONDUCTOR_ORCHESTRATOR_URL",
            "ws://conductor.example.com/ws/daemon",
        )]);
        let msg = load_config_with(&off, &facts(), enrolled(cred()))
            .unwrap_err()
            .to_string();
        assert!(msg.starts_with("CONDUCTOR_ORCHESTRATOR_URL (ws://conductor.example.com/ws/daemon) is not wss://: refusing to send the machine credential in cleartext"), "{msg}");
        let plain = MachineCredential {
            url: "http://conductor.example.com".into(),
            ..cred()
        };
        let msg = load_config_with(&env(&[]), &facts(), enrolled(plain))
            .unwrap_err()
            .to_string();
        assert!(
            msg.contains("machine.json (") && msg.contains("cleartext"),
            "{msg}"
        );
        // Loopback and wss are fine; local mode (no credential) is never checked.
        let lo = env(&[("CONDUCTOR_ORCHESTRATOR_URL", "ws://localhost:1/ws/daemon")]);
        assert_eq!(
            load_config_with(&lo, &facts(), enrolled(cred()))
                .unwrap()
                .orchestrator_url,
            "ws://localhost:1/ws/daemon"
        );
        assert_eq!(
            load_config_with(&off, &facts(), local).unwrap().credential,
            None
        );
    }

    #[test]
    fn conductor_orchestrator_url_still_wins() {
        let e = env(&[("CONDUCTOR_ORCHESTRATOR_URL", "ws://127.0.0.1:1/ws/daemon")]);
        let c = load_config_with(&e, &facts(), enrolled(cred())).unwrap();
        assert_eq!(c.orchestrator_url, "ws://127.0.0.1:1/ws/daemon");
    }

    #[test]
    fn local_mode_is_unchanged() {
        let c = load(&[("CONDUCTOR_MACHINE_ID", "laptop")]).unwrap();
        assert_eq!(c.machine_id, "laptop");
        assert_eq!(c.credential, None);
        assert!(c.orchestrator_url.starts_with("ws://127.0.0.1:"));
        assert!(c.orchestrator_url.ends_with("/ws/daemon"));
    }

    #[test]
    fn daemon_version_appends_conductor_build_sha() {
        let plain = env!("CARGO_PKG_VERSION");
        assert_eq!(plain.split('.').count(), 3, "{plain}");
        assert_eq!(
            load(&[("CONDUCTOR_BUILD_SHA", "3b18e51")])
                .unwrap()
                .daemon_version,
            // A build with CONDUCTOR_BUILD_NUMBER baked in puts it in the patch.
            version_string(
                plain,
                pick_build_number(option_env!("CONDUCTOR_BUILD_NUMBER")),
                Some("3b18e51")
            )
        );
    }

    #[test]
    fn build_sha_runtime_wins_else_the_baked_one() {
        assert_eq!(
            pick_build_sha(Some("abc1234"), Some("fff0000")),
            Some("abc1234")
        );
        assert_eq!(pick_build_sha(None, Some("fff0000")), Some("fff0000"));
        assert_eq!(pick_build_sha(Some(""), Some("fff0000")), Some("fff0000"));
        assert_eq!(
            pick_build_sha(None, Some("0123456789abcdef")),
            Some("0123456")
        );
        assert_eq!(pick_build_sha(None, Some("unknown")), None);
        assert_eq!(pick_build_sha(None, Some("")), None);
        assert_eq!(pick_build_sha(None, Some("ab$cd")), None);
        assert_eq!(pick_build_sha(None, None), None);
    }

    #[test]
    fn version_string_puts_the_build_number_in_the_patch() {
        for (base, number, sha, want) in [
            ("0.0.0", Some("4123"), Some("abc1234"), "0.0.4123+abc1234"),
            ("1.2.3", Some("7"), None, "1.2.7"),
            ("0.0.0", None, Some("abc1234"), "0.0.0+abc1234"),
            ("0.0.0", None, None, "0.0.0"),
            (
                "1.2.3-rc.1+meta",
                Some("40"),
                Some("fff0000"),
                "1.2.40+fff0000",
            ),
            ("1.2.3-rc.1", None, None, "1.2.3-rc.1"),
        ] {
            assert_eq!(
                version_string(base, number, sha),
                want,
                "{base} {number:?} {sha:?}"
            );
        }
    }

    #[test]
    fn build_number_is_a_semver_numeric_identifier() {
        assert_eq!(pick_build_number(Some("4123")), Some("4123"));
        assert_eq!(pick_build_number(Some(" 42\n")), Some("42"));
        assert_eq!(pick_build_number(Some("1234567890")), Some("1234567890"));
        for bad in ["", "0", "007", "12a", "-1", "12345678901", "1.2"] {
            assert_eq!(pick_build_number(Some(bad)), None, "{bad:?}");
        }
        assert_eq!(pick_build_number(None), None);
    }

    // ------------------------------------------------------------------------- extra cases

    #[test]
    fn js_number_shapes() {
        assert_eq!(js_number(" 12 "), Some(12.0));
        assert_eq!(js_number("1e3"), Some(1000.0));
        assert_eq!(js_number("0x1f"), Some(31.0));
        assert_eq!(js_number("1.5"), Some(1.5));
        assert_eq!(js_number("x"), None);
        assert_eq!(js_number("1-2"), None);
        assert!(load(&[("CONDUCTOR_MAX_SESSIONS", "1.5")]).is_err());
        assert_eq!(
            load(&[("CONDUCTOR_MAX_SESSIONS", "1e1")])
                .unwrap()
                .max_sessions,
            10
        );
    }

    #[test]
    fn roots_and_remote_aliases() {
        assert_eq!(roots_from_env(&env(&[])), None);
        assert_eq!(roots_from_env(&env(&[("CONDUCTOR_ROOTS", "  ")])), None);
        let sep = Platform::current().path_delimiter();
        let roots = roots_from_env(&env(&[(
            "CONDUCTOR_ROOTS",
            &format!("/a{sep} /b/../c {sep}"),
        )]))
        .unwrap();
        assert_eq!(
            roots,
            vec![platform::resolve("/a"), platform::resolve("/c")]
        );
        let a = parse_remote_aliases("/srv/x=github.com/org/x, /srv/y=github.com/org/y").unwrap();
        assert_eq!(
            a.get(&platform::resolve("/srv/x")).map(String::as_str),
            Some("github.com/org/x")
        );
        let msg = parse_remote_aliases("=github.com/a/b")
            .unwrap_err()
            .to_string();
        assert_eq!(
            msg,
            "CONDUCTOR_TEST_REMOTE_ALIASES entry \"=github.com/a/b\" is not <path>=<host/org/repo>"
        );
        assert!(parse_remote_aliases("/x=notaremote").is_err());
        // Only with local repos allowed.
        let off = load(&[("CONDUCTOR_TEST_REMOTE_ALIASES", "bad")]).unwrap();
        assert!(off.test_remote_aliases.is_empty());
        assert!(
            load(&[
                ("CONDUCTOR_ALLOW_LOCAL_REPOS", "1"),
                ("CONDUCTOR_TEST_REMOTE_ALIASES", "bad")
            ])
            .is_err()
        );
    }

    #[test]
    fn file_config_round_trip_defaults_and_errors() {
        let t = tempfile::tempdir().unwrap();
        // %TEMP% is not owner-only on Windows: make the temp dir private before creating in it.
        platform::mkdir_private(t.path()).unwrap();
        let root = t.path().join("root");
        assert_eq!(
            read_file_config(&root).unwrap(),
            DaemonFileConfig::default()
        );
        let mut cfg = DaemonFileConfig {
            roots: vec!["/src".into()],
            ..Default::default()
        };
        cfg.repos.insert(
            "github.com/org/app".into(),
            RepoFileConfig {
                mode: WorkingCopyMode::Checkout,
            },
        );
        let path = write_file_config(&root, &cfg).unwrap();
        assert_eq!(read_file_config(&root).unwrap(), cfg);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{\n  \"roots\": [\n    \"/src\"\n  ],\n  \"repos\": {\n    \"github.com/org/app\": {\n      \"mode\": \"checkout\"\n    }\n  }\n}\n"
        );
        std::fs::write(&path, "{nope").unwrap();
        let msg = read_file_config(&root).unwrap_err().to_string();
        assert_eq!(msg, format!("{} is not valid JSON", path.display()));
        std::fs::write(&path, r#"{"repos":{"x":{"mode":"bogus"}}}"#).unwrap();
        let msg = read_file_config(&root).unwrap_err().to_string();
        assert!(
            msg.starts_with(&format!("{} is invalid: ", path.display())),
            "{msg}"
        );
        std::fs::write(&path, r#"{"roots":[""]}"#).unwrap();
        assert!(read_file_config(&root).is_err());
        std::fs::write(&path, "{}").unwrap();
        assert_eq!(
            read_file_config(&root).unwrap(),
            DaemonFileConfig::default()
        );
    }

    #[test]
    fn cleanup_defaults_are_not_written_and_overrides_round_trip() {
        let t = tempfile::tempdir().unwrap();
        platform::mkdir_private(t.path()).unwrap();
        let root = t.path().join("root");
        // A file without `cleanup` reads as the defaults and is written back unchanged.
        let path = write_file_config(&root, &DaemonFileConfig::default()).unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{\n  \"roots\": [],\n  \"repos\": {}\n}\n"
        );
        let d = read_file_config(&root).unwrap().cleanup;
        assert_eq!(d, CleanupConfig::default());
        assert_eq!(
            read_file_config(&root).unwrap().inventory,
            InventoryConfig::default()
        );
        // An inventory override round-trips; the rest keeps its defaults.
        std::fs::write(
            &path,
            r#"{"inventory":{"max_depth":3,"exclude":["Archive","/big/tree"]}}"#,
        )
        .unwrap();
        let inv = read_file_config(&root).unwrap().inventory;
        assert_eq!(inv.max_depth, 3);
        assert_eq!(inv.exclude, vec!["Archive".to_string(), "/big/tree".into()]);
        assert_eq!(
            (
                d.enabled,
                d.worktree_retention_days,
                d.interval_hours,
                d.disk_low_percent,
                d.log_max_mb
            ),
            (true, 7, 24, 10, 10)
        );
        // A partial override keeps the other defaults, and survives a write.
        std::fs::write(&path, r#"{"cleanup":{"worktree_retention_days":3}}"#).unwrap();
        let cfg = read_file_config(&root).unwrap();
        assert_eq!(cfg.cleanup.worktree_retention_days, 3);
        assert_eq!(cfg.cleanup.interval_hours, 24);
        write_file_config(&root, &cfg).unwrap();
        assert_eq!(read_file_config(&root).unwrap(), cfg);
        // Bad values err, naming the field.
        for (bad, field) in [
            (
                r#"{"cleanup":{"worktree_retention_days":0}}"#,
                "cleanup.worktree_retention_days",
            ),
            (
                r#"{"cleanup":{"interval_hours":0}}"#,
                "cleanup.interval_hours",
            ),
            (
                r#"{"cleanup":{"disk_low_percent":90}}"#,
                "cleanup.disk_low_percent",
            ),
            (r#"{"cleanup":{"log_max_mb":0}}"#, "cleanup.log_max_mb"),
            (r#"{"cleanup":{"retention":3}}"#, "retention"),
            (r#"{"inventory":{"max_depth":0}}"#, "inventory.max_depth"),
            (r#"{"inventory":{"max_depth":11}}"#, "inventory.max_depth"),
            (r#"{"inventory":{"exclude":[" "]}}"#, "inventory.exclude"),
            (r#"{"inventory":{"depth":3}}"#, "depth"),
        ] {
            std::fs::write(&path, bad).unwrap();
            let msg = read_file_config(&root).unwrap_err().to_string();
            assert!(msg.contains(field), "{bad}: {msg}");
        }
    }

    #[test]
    fn machine_facts_are_real() {
        let f = machine_facts();
        assert!(f.cpu_total >= 1 && f.mem_total_mb > 0 && !f.hostname.is_empty());
    }
}
