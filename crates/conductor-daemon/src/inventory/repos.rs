//! Port of `packages/daemon/src/inventory/repos.ts` (MR-T11): the repo half of the inventory
//! (M2-T10; ADR-0013 §Inventory and its 2026-12-04 amendment, 10-contracts §Machines protocol v2).
//!
//! Walks the configured roots for git repos, never through a symlink (or a junction):
//! - a folder with a `.git` **dir** is a repo: reported, never descended into;
//! - a folder with a `.git` **file** is a linked worktree (or a submodule-style checkout): never
//!   descended into and never reported itself. It is resolved through `gitdir:` → `commondir` to
//!   its main repo, which is reported once (also when it lies outside the roots);
//! - other folders are listed down to `max_depth` (default 6), skipping dot-dirs, the heavy build
//!   folders in [`SKIPPED_DIRS`], the user's `inventory.exclude`, and the conductor root.
//!
//! Per repo it reads HEAD, refs and `remote.origin.url` from the git files ([`gitfiles`]), and
//! asks git (hooks off, no system config: [`git_read`]) only for layouts those don't model. It
//! runs no repo code either way. Remotes are canonicalised with the shared `canonical_repo`
//! (TD-107: no copy of the grammar).
//!
//! The walk and the reads run on a blocking thread; a long scan logs progress every
//! [`PROGRESS_EVERY`]. With a [`ScanCache`], unchanged folders are not listed again and unchanged
//! repos are not read again.
//!
//! No OS `cfg` here (tests/seam.rs).

use crate::claude::transcript::realpath;
use crate::exec::{Env, sv};
use crate::inventory::cache::{CachedDir, CachedRepo, ScanCache, now_ms};
use crate::inventory::git::git_read;
use crate::inventory::gitfiles::{
    self, Fallback, GitDirs, Probe, RealFs, RepoFacts, ScanFs, read_facts,
};
use crate::platform;
use conductor_protocol::repo::{canonical_repo, is_canonical_remote};
use conductor_protocol::{InventoryRepo, WorkingCopyMode};
use futures_util::StreamExt;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Where the scanners log (the TS `log?: (msg) => void`).
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// A log that drops everything.
pub fn no_log() -> Log {
    Arc::new(|_| {})
}

/// The default deepest level a repo is found at (the root is 0): ADR-0013, amended 2026-11-03.
pub const MAX_DEPTH: usize = 6;
/// Walk bounds: a huge home dir must not stall the daemon.
pub const MAX_DIRS: usize = 50_000;
pub const MAX_REPOS: usize = 1_000;
const CONCURRENCY: usize = 8;
/// How often a running scan logs its progress.
pub const PROGRESS_EVERY: Duration = Duration::from_secs(10);

/// Build and package folders that never hold a repo worth routing to, and can be huge. Compared
/// case-insensitively. Dot-dirs (`.git`, `.vs`, …) are skipped as well.
pub const SKIPPED_DIRS: &[&str] = &[
    "node_modules",
    "bin",
    "obj",
    "packages",
    "target",
    "dist",
    ".vs",
];

#[derive(Clone)]
pub struct ScanReposOptions {
    pub roots: Vec<PathBuf>,
    /// Per-repo working-copy mode from `config.json`, by absolute path. Default `reference`.
    pub modes: BTreeMap<String, WorkingCopyMode>,
    /// When non-empty, a remote on another host is reported as null.
    pub allowed_repo_hosts: Vec<String>,
    /// Tests only (CONDUCTOR_TEST_REMOTE_ALIASES): checkout path → canonical remote.
    pub test_remote_aliases: BTreeMap<PathBuf, String>,
    /// The git environment (default: this process's).
    pub env: Option<Env>,
    /// Warnings (the daemon prints each distinct one once per process).
    pub log: Log,
    /// Scan start, progress and end lines: never de-duplicated.
    pub progress: Log,
    /// Log the start and end lines (the first scan of a process). Progress lines, and the end
    /// line of a scan that took longer than [`PROGRESS_EVERY`], are logged regardless.
    pub verbose: bool,
    /// The deepest level a repo is found at (the root is 0).
    pub max_depth: usize,
    /// `inventory.exclude`: folder names (any level) or absolute paths not to walk.
    pub exclude: Vec<String>,
    /// Never walked and never a root: the conductor root (its `wt`, `repos`, …).
    pub exclude_paths: Vec<PathBuf>,
    /// The incremental scan's memory; None scans everything afresh.
    pub cache: Option<Arc<Mutex<ScanCache>>>,
}

impl ScanReposOptions {
    pub fn new(roots: Vec<PathBuf>) -> Self {
        ScanReposOptions {
            roots,
            modes: BTreeMap::new(),
            allowed_repo_hosts: Vec::new(),
            test_remote_aliases: BTreeMap::new(),
            env: None,
            log: no_log(),
            progress: no_log(),
            verbose: false,
            max_depth: MAX_DEPTH,
            exclude: Vec::new(),
            exclude_paths: Vec::new(),
            cache: None,
        }
    }
}

/// A repo the walk found: where it is reported, and where its git files are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub path: PathBuf,
    pub dirs: GitDirs,
}

/// What the walk found.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Discovery {
    /// In walk order, de-duplicated.
    pub repos: Vec<Found>,
    /// Linked worktrees folded into their main repo (never reported themselves).
    pub worktrees: usize,
    pub dirs_visited: usize,
}

/// Live counters of a running walk, for the progress lines.
#[derive(Default)]
pub struct Progress {
    pub dirs: AtomicUsize,
    pub repos: AtomicUsize,
}

/// Walk settings (the subset of [`ScanReposOptions`] the walk uses).
#[derive(Clone)]
pub struct WalkOptions {
    pub max_depth: usize,
    pub exclude: Vec<String>,
    pub exclude_paths: Vec<PathBuf>,
}

impl Default for WalkOptions {
    fn default() -> Self {
        WalkOptions {
            max_depth: MAX_DEPTH,
            exclude: Vec::new(),
            exclude_paths: Vec::new(),
        }
    }
}

fn is_skipped_name(name: &str, exclude_names: &[String]) -> bool {
    name.starts_with('.')
        || SKIPPED_DIRS.iter().any(|s| s.eq_ignore_ascii_case(name))
        || exclude_names.iter().any(|s| s.eq_ignore_ascii_case(name))
}

/// A path entry of `inventory.exclude` (absolute); anything else is a folder name.
fn is_path_entry(e: &str) -> bool {
    is_inventory_absolute_path(e) || e.starts_with('/')
}

/// `p` is `base` or under it. Case-insensitive on Windows-style paths.
fn is_within(p: &Path, base: &Path) -> bool {
    if p.starts_with(base) {
        return true;
    }
    let (a, b) = (p.to_string_lossy(), base.to_string_lossy());
    let drive = |s: &str| s.as_bytes().get(1) == Some(&b':');
    if drive(&a) && drive(&b) {
        let (a, b) = (
            a.to_lowercase().replace('/', "\\"),
            b.to_lowercase().replace('/', "\\"),
        );
        let b = b.trim_end_matches('\\');
        return a == b || a.starts_with(&format!("{b}\\"));
    }
    false
}

fn real_or_resolved(p: &Path) -> PathBuf {
    realpath(p).unwrap_or_else(|_| platform::resolve(p))
}

/// The repos under `roots` (see the module doc). Sync: run it on a blocking thread. `cache`'s
/// `dirs` are read and replaced with what this walk listed.
pub fn discover(
    roots: &[PathBuf],
    opts: &WalkOptions,
    fs: &dyn ScanFs,
    mut cache: Option<&mut ScanCache>,
    progress: &Progress,
    log: &Log,
) -> Discovery {
    let exclude_names: Vec<String> = opts
        .exclude
        .iter()
        .filter(|e| !is_path_entry(e))
        .cloned()
        .collect();
    let mut exclude_paths: Vec<PathBuf> = opts
        .exclude
        .iter()
        .filter(|e| is_path_entry(e))
        .map(|e| real_or_resolved(Path::new(e)))
        .collect();
    exclude_paths.extend(opts.exclude_paths.iter().map(|p| real_or_resolved(p)));
    let excluded = |p: &Path| exclude_paths.iter().any(|x| is_within(p, x));

    let old_dirs = cache.as_mut().map(|c| std::mem::take(&mut c.dirs));
    let mut new_dirs: BTreeMap<String, CachedDir> = BTreeMap::new();
    let mut out = Discovery::default();
    // Reported paths (and, for linked worktrees, their main repo's realpath) seen so far.
    let mut keys: HashSet<PathBuf> = HashSet::new();
    // Bare repos (no main working tree): common dir → the index of its representative worktree.
    let mut bare: HashMap<PathBuf, usize> = HashMap::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    'roots: for raw in roots {
        // The root the user chose may itself be a symlink; nothing under it is followed.
        let root = match realpath(&platform::resolve(raw)) {
            Ok(r) => r,
            Err(_) => {
                log(&format!(
                    "inventory: root {} is missing or unreadable; skipped",
                    raw.display()
                ));
                continue;
            }
        };
        if excluded(&root) {
            log(&format!(
                "inventory: root {} is inside the conductor root or an excluded path; skipped",
                raw.display()
            ));
            continue;
        }
        let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::from([(root, 0)]);
        while let Some((dir, depth)) = queue.pop_front() {
            if !seen.insert(dir.clone()) {
                continue;
            }
            out.dirs_visited += 1;
            progress.dirs.store(out.dirs_visited, Ordering::Relaxed);
            if out.dirs_visited > MAX_DIRS {
                log(&format!("inventory: stopped after {MAX_DIRS} directories"));
                break 'roots;
            }
            match gitfiles::probe(fs, &dir) {
                Probe::Repo(dirs) => {
                    if keys.insert(dir.clone()) {
                        out.repos.push(Found { path: dir, dirs });
                    }
                }
                Probe::Linked(dirs) => {
                    out.worktrees += 1;
                    let common = dirs.common_dir.clone();
                    match gitfiles::main_work_tree(fs, &common) {
                        Some(main) => {
                            let main = real_or_resolved(&main);
                            if !excluded(&main) && keys.insert(main.clone()) {
                                out.repos.push(Found {
                                    path: main,
                                    dirs: GitDirs {
                                        git_dir: common.clone(),
                                        common_dir: common,
                                    },
                                });
                            }
                        }
                        // A bare repo has no main working tree: one worktree stands for it.
                        None => match bare.get(&common) {
                            Some(&i) if out.repos[i].path <= dir => {}
                            Some(&i) => out.repos[i] = Found { path: dir, dirs },
                            None => {
                                bare.insert(common, out.repos.len());
                                out.repos.push(Found { path: dir, dirs });
                            }
                        },
                    }
                }
                Probe::Broken(why) => {
                    log(&format!("inventory: {} skipped: {why}", dir.display()));
                }
                Probe::NotRepo => {
                    if depth < opts.max_depth {
                        for name in list_dirs(fs, &dir, old_dirs.as_ref(), &mut new_dirs) {
                            if is_skipped_name(&name, &exclude_names) {
                                continue;
                            }
                            let child = dir.join(&name);
                            if !excluded(&child) {
                                queue.push_back((child, depth + 1));
                            }
                        }
                    }
                    continue;
                }
            }
            progress.repos.store(out.repos.len(), Ordering::Relaxed);
            if out.repos.len() >= MAX_REPOS {
                log(&format!("inventory: stopped after {MAX_REPOS} repos"));
                break 'roots;
            }
        }
    }
    if let Some(c) = cache {
        c.dirs = new_dirs;
    }
    out
}

/// A folder's sub-directories: from the cache when its mtime is unchanged, else listed.
fn list_dirs(
    fs: &dyn ScanFs,
    dir: &Path,
    old: Option<&BTreeMap<String, CachedDir>>,
    new: &mut BTreeMap<String, CachedDir>,
) -> Vec<String> {
    let key = dir.to_string_lossy().into_owned();
    let meta = fs.lstat(dir).ok();
    if let (Some(m), Some(c)) = (meta.as_ref(), old.and_then(|o| o.get(&key)))
        && let Some(children) = c.reuse(m)
    {
        let children = children.to_vec();
        new.insert(key, c.clone());
        return children;
    }
    let Ok(children) = fs.read_dir_dirs(dir) else {
        return Vec::new(); // EACCES, vanished
    };
    if let Some(m) = meta {
        new.insert(
            key,
            CachedDir {
                mtime_ms: m.mtime_ms,
                listed_at_ms: now_ms(),
                children: children.clone(),
            },
        );
    }
    children
}

/// The repo paths under `roots` with the default walk settings, in walk order.
pub fn find_work_trees(roots: &[PathBuf], log: &Log) -> Vec<PathBuf> {
    discover(
        roots,
        &WalkOptions::default(),
        &RealFs,
        None,
        &Progress::default(),
        log,
    )
    .repos
    .into_iter()
    .map(|f| f.path)
    .collect()
}

/// `origin`'s URL as a canonical remote, or None (unparsable, refused or a disallowed host).
/// An `http://` origin is read as `https://`: the remote only names the repo (git still fetches
/// through the clone's own URL), and every https rule (no userinfo, no port) applies to it. The
/// shared `canonical_repo` grammar, which also checks ticket input, stays https/ssh only.
pub fn canonical_remote(url: &str, allowed_repo_hosts: &[String]) -> Option<String> {
    let url = js_trim(url);
    let upgraded;
    let url = match url.get(..7) {
        Some(scheme) if scheme.eq_ignore_ascii_case("http://") => {
            upgraded = format!("https://{}", &url[7..]);
            upgraded.as_str()
        }
        _ => url,
    };
    let c = canonical_repo(url)?;
    if !is_canonical_remote(&c) {
        return None;
    }
    let host = &c[..c.find('/').unwrap_or(c.len())];
    if !allowed_repo_hosts.is_empty()
        && !allowed_repo_hosts.iter().any(|h| h.to_lowercase() == host)
    {
        return None;
    }
    Some(c)
}

/// ECMAScript white space and line terminators (`String.prototype.trim`, the regex `\s`).
/// A URL for a log line: the userinfo of `scheme://user[:pw]@host…` (a token, often) as `***`.
pub fn redact_url(url: &str) -> String {
    let url = js_trim(url);
    if let Some(i) = url.find("://") {
        let rest = &url[i + 3..];
        let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        if let Some(at) = rest[..auth_end].rfind('@') {
            return format!("{}***{}", &url[..i + 3], &rest[at..]);
        }
    }
    url.to_string()
}

pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn real_or_self(p: &Path) -> PathBuf {
    realpath(p).unwrap_or_else(|_| platform::resolve(p))
}

/// The shared `isAbsolutePath` (`machines/inventory.ts`, ADR-0024 §8): the refinement of
/// `AbsolutePathSchema`, which the generated `AbsolutePath` type doesn't carry.
pub fn is_inventory_absolute_path(p: &str) -> bool {
    if p.encode_utf16().count() < 2 || p.contains('\0') {
        return false;
    }
    let dot_seg = |seg: &str| seg == "." || seg == "..";
    if p.starts_with("//") {
        return false;
    }
    if p.starts_with('/') {
        return !p.split('/').any(dot_seg);
    }
    let b = p.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
    {
        return !p[2..].contains(':') && !p.split(['\\', '/']).any(dot_seg);
    }
    false
}

/// The `BranchNameSchema` refinement: 1–255 chars, no white space or NUL, no leading `-`, no `..`.
fn branch_problem(b: &str) -> Option<&'static str> {
    let n = b.encode_utf16().count();
    if n < 1 {
        return Some("Too small: expected string to have >=1 characters");
    }
    if n > 255 {
        return Some("Too big: expected string to have <=255 characters");
    }
    if b.chars().any(|c| is_js_space(c) || c == '\0') || b.starts_with('-') || b.contains("..") {
        return Some("expected a branch name");
    }
    None
}

fn is_head_commit(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Why an entry fails `InventoryRepoSchema` (the first problem), or None.
pub fn inventory_repo_problem(
    path: &str,
    remote: Option<&str>,
    default_branch: &str,
    head_commit: &str,
) -> Option<String> {
    if path.encode_utf16().count() < 2 {
        return Some("path: Too small: expected string to have >=2 characters".into());
    }
    if !is_inventory_absolute_path(path) {
        return Some("path: expected an absolute path without . or .. segments".into());
    }
    if let Some(r) = remote
        && !is_canonical_remote(r)
    {
        return Some("remote: expected host/org/repo".into());
    }
    if let Some(p) = branch_problem(default_branch) {
        return Some(format!("default_branch: {p}"));
    }
    if !is_head_commit(head_commit) {
        return Some("head_commit: Invalid string: must match pattern".into());
    }
    None
}

async fn default_branch(dir: &Path, env: Option<&[(String, String)]>) -> String {
    let head = git_read(
        dir,
        &sv(&["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]),
        env,
    )
    .await;
    const PREFIX: &str = "refs/remotes/origin/";
    let r = js_trim(&head.stdout);
    if head.code == Some(0) && r.starts_with(PREFIX) && r.len() > PREFIX.len() {
        return r[PREFIX.len()..].to_string();
    }
    for b in ["main", "master"] {
        for r in [
            format!("refs/remotes/origin/{b}"),
            format!("refs/heads/{b}"),
        ] {
            let args = vec![
                "show-ref".to_string(),
                "--verify".into(),
                "--quiet".into(),
                r,
            ];
            if git_read(dir, &args, env).await.code == Some(0) {
                return b.to_string();
            }
        }
    }
    "main".to_string()
}

/// The facts from git processes: for the layouts [`gitfiles`] doesn't model.
pub async fn git_facts(dir: &Path, env: Option<&[(String, String)]>) -> RepoFacts {
    let head = git_read(
        dir,
        &sv(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
        env,
    )
    .await;
    if head.code != Some(0) {
        return RepoFacts {
            head: None,
            origin_url: None,
            default_branch: "main".into(),
        };
    }
    let url = git_read(dir, &sv(&["config", "--get", "remote.origin.url"]), env).await;
    RepoFacts {
        head: Some(js_trim(&head.stdout).to_string()),
        origin_url: (url.code == Some(0)).then(|| url.stdout.clone()),
        default_branch: default_branch(dir, env).await,
    }
}

/// One repo's inventory entry from its facts, or None (no commit yet, or it fails
/// `InventoryRepoSchema`).
pub fn repo_entry(
    dir: &Path,
    facts: &RepoFacts,
    opts: &ScanReposOptions,
    aliases: &HashMap<PathBuf, String>,
) -> Option<InventoryRepo> {
    let head_commit = js_trim(facts.head.as_deref()?).to_string();
    let remote = match aliases.get(&real_or_self(dir)) {
        Some(alias) => Some(alias.clone()),
        None => facts
            .origin_url
            .as_deref()
            .and_then(|u| canonical_remote(u, &opts.allowed_repo_hosts)),
    };
    let path = path_string(dir);
    if remote.is_none()
        && let Some(url) = facts.origin_url.as_deref()
        && !js_trim(url).is_empty()
    {
        (opts.log)(&format!(
            "inventory: {path} has origin {} that isn't a routable remote (host/org/repo over \
             https, http, ssh or scp, on an allowed host); no ticket can be routed to it. Set an \
             https or ssh origin, or a remote alias",
            redact_url(url)
        ));
    }
    let branch = facts.default_branch.clone();
    let mode = opts
        .modes
        .get(&path)
        .copied()
        .unwrap_or(WorkingCopyMode::Reference);
    if let Some(why) = inventory_repo_problem(&path, remote.as_deref(), &branch, &head_commit) {
        (opts.log)(&format!("inventory: {path} not reported: {why}"));
        return None;
    }
    let built = (|| -> Result<InventoryRepo, String> {
        Ok(InventoryRepo {
            path: path.as_str().try_into().map_err(|e| format!("path: {e}"))?,
            remote: remote.clone(),
            default_branch: branch
                .as_str()
                .try_into()
                .map_err(|e| format!("default_branch: {e}"))?,
            head_commit: head_commit
                .as_str()
                .try_into()
                .map_err(|e| format!("head_commit: {e}"))?,
            mode,
        })
    })();
    match built {
        Ok(r) => Some(r),
        Err(why) => {
            (opts.log)(&format!("inventory: {path} not reported: {why}"));
            None
        }
    }
}

/// One repo's inventory entry through git processes (the old path; tests and the fallback).
pub async fn scan_repo(
    dir: &Path,
    opts: &ScanReposOptions,
    aliases: &HashMap<PathBuf, String>,
) -> Option<InventoryRepo> {
    let facts = git_facts(dir, opts.env.as_deref()).await;
    repo_entry(dir, &facts, opts, aliases)
}

/// JS `a < b` on strings: UTF-16 code unit order (byte order differs outside the BMP).
pub fn js_str_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// What the blocking half of a scan returns.
struct Walked {
    discovery: Discovery,
    /// Per found repo: its facts from the files, or why git must be asked.
    facts: Vec<(Found, Result<RepoFacts, Fallback>)>,
    /// Repos whose facts came from the cache (not read again).
    reused: usize,
}

/// The walk and the file reads (sync). Updates `cache` (dirs and repos) when given.
fn walk_and_read(opts: &ScanReposOptions, fs: &dyn ScanFs, progress: &Progress) -> Walked {
    let walk = WalkOptions {
        max_depth: opts.max_depth,
        exclude: opts.exclude.clone(),
        exclude_paths: opts.exclude_paths.clone(),
    };
    let mut cache = opts
        .cache
        .as_ref()
        .map(|c| c.lock().unwrap_or_else(|e| e.into_inner()).clone());
    let discovery = discover(&opts.roots, &walk, fs, cache.as_mut(), progress, &opts.log);
    let old_repos = cache.as_mut().map(|c| std::mem::take(&mut c.repos));
    let mut new_repos = BTreeMap::new();
    let mut facts = Vec::new();
    let mut reused = 0usize;
    // Reuse what the cache can; read the rest in parallel (`CONCURRENCY` threads).
    let mut slots: Vec<Option<RepoRead>> = Vec::with_capacity(discovery.repos.len());
    let mut to_read: Vec<usize> = Vec::new();
    for (i, f) in discovery.repos.iter().enumerate() {
        let key = f.path.to_string_lossy();
        match old_repos.as_ref().and_then(|o| o.get(key.as_ref())) {
            Some(c) if c.reuse(fs).is_some() => {
                slots.push(Some((Ok(c.facts.clone()), Some(c.clone()))));
                reused += 1;
            }
            _ => {
                slots.push(None);
                to_read.push(i);
            }
        }
    }
    for (i, got) in read_in_parallel(fs, &discovery.repos, &to_read) {
        slots[i] = Some(got);
    }
    for (f, slot) in discovery.repos.iter().zip(slots) {
        let (res, cached) = slot.expect("every repo is reused or read");
        if let Some(c) = cached {
            new_repos.insert(f.path.to_string_lossy().into_owned(), c);
        }
        facts.push((f.clone(), res));
    }
    if let (Some(mut c), Some(shared)) = (cache, opts.cache.as_ref()) {
        c.repos = new_repos;
        *shared.lock().unwrap_or_else(|e| e.into_inner()) = c;
    }
    Walked {
        discovery,
        facts,
        reused,
    }
}

/// One repo's facts (or why git must be asked), with its cache entry when they were read.
type RepoRead = (Result<RepoFacts, Fallback>, Option<CachedRepo>);

/// Read the facts of `repos[i]` for each `i` in `which`, on up to `CONCURRENCY` threads. Each
/// result comes with its cache entry when the read succeeded.
fn read_in_parallel(fs: &dyn ScanFs, repos: &[Found], which: &[usize]) -> Vec<(usize, RepoRead)> {
    let read_one = |i: usize| {
        let at = now_ms();
        let (res, touched) = read_facts(fs, &repos[i].dirs);
        let cached = res
            .as_ref()
            .ok()
            .map(|got| CachedRepo::new(fs, &touched, at, got.clone()));
        (i, (res, cached))
    };
    let threads = CONCURRENCY.min(which.len());
    if threads <= 1 {
        return which.iter().map(|&i| read_one(i)).collect();
    }
    let next = AtomicUsize::new(0);
    let out = Mutex::new(Vec::with_capacity(which.len()));
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| {
                loop {
                    let n = next.fetch_add(1, Ordering::Relaxed);
                    let Some(&i) = which.get(n) else { break };
                    let r = read_one(i);
                    out.lock().unwrap_or_else(|e| e.into_inner()).push(r);
                }
            });
        }
    });
    out.into_inner().unwrap_or_else(|e| e.into_inner())
}

/// Every reportable repo under the roots, sorted by path. Never fails for one bad repo.
pub async fn scan_repos(opts: &ScanReposOptions) -> Vec<InventoryRepo> {
    scan_repos_with(opts, Arc::new(RealFs)).await
}

fn roots_text(roots: &[PathBuf]) -> String {
    let v: Vec<String> = roots.iter().map(|r| r.display().to_string()).collect();
    v.join(", ")
}

/// [`scan_repos`] on a given file system (tests record what a scan touches).
pub async fn scan_repos_with(opts: &ScanReposOptions, fs: Arc<dyn ScanFs>) -> Vec<InventoryRepo> {
    let started = Instant::now();
    if opts.verbose {
        (opts.progress)(&format!("inventory: scanning {}…", roots_text(&opts.roots)));
    }
    let progress = Arc::new(Progress::default());
    let job = {
        let (opts, fs, progress) = (opts.clone(), fs.clone(), progress.clone());
        tokio::task::spawn_blocking(move || walk_and_read(&opts, &*fs, &progress))
    };
    tokio::pin!(job);
    let mut tick =
        tokio::time::interval_at(tokio::time::Instant::now() + PROGRESS_EVERY, PROGRESS_EVERY);
    let walked = loop {
        tokio::select! {
            r = &mut job => break r,
            _ = tick.tick() => (opts.progress)(&format!(
                "inventory: still scanning… {} folders, {} repos so far ({}s)",
                progress.dirs.load(Ordering::Relaxed),
                progress.repos.load(Ordering::Relaxed),
                started.elapsed().as_secs()
            )),
        }
    };
    let walked = match walked {
        Ok(w) => w,
        Err(e) => {
            (opts.log)(&format!("inventory: the scan failed: {e}"));
            return Vec::new();
        }
    };
    let aliases: HashMap<PathBuf, String> = opts
        .test_remote_aliases
        .iter()
        .map(|(p, r)| (real_or_self(p), r.clone()))
        .collect();
    let aliases = &aliases;
    let mut out: Vec<InventoryRepo> = Vec::new();
    let mut ask_git: Vec<PathBuf> = Vec::new();
    for (f, res) in &walked.facts {
        match res {
            Ok(facts) => out.extend(repo_entry(&f.path, facts, opts, aliases)),
            Err(_) => ask_git.push(f.path.clone()),
        }
    }
    let fallbacks = ask_git.len();
    // Owned items: a stream of `&PathBuf` makes the future fail rustc's higher-ranked `Send`
    // check (rust-lang/rust#102211), and the daemon core spawns the scan (MR-T12).
    let by_git: Vec<InventoryRepo> = futures_util::stream::iter(ask_git)
        .map(|dir: PathBuf| async move { scan_repo(&dir, opts, aliases).await })
        .buffer_unordered(CONCURRENCY)
        .filter_map(|r| async move { r })
        .collect()
        .await;
    out.extend(by_git);
    out.sort_by(|a, b| js_str_cmp(&a.path, &b.path));
    let took = started.elapsed();
    if opts.verbose || took >= PROGRESS_EVERY {
        let d = &walked.discovery;
        (opts.progress)(&format!(
            "inventory: found {} repos in {:.1}s ({} folders, {} linked worktrees folded into their repo, {} unchanged, {} read by git)",
            out.len(),
            took.as_secs_f64(),
            d.dirs_visited,
            d.worktrees,
            walked.reused,
            fallbacks
        ));
    }
    out
}

#[cfg(test)]
mod tests;
