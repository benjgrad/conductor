//! Read-only git facts straight from `.git` files: no git process (ADR-0013 amendment 2026-12-04).
//!
//! A git process per fact (3–6 per repo) was most of a scan's cost on Windows, and reading files
//! runs no repo code at all, which is stricter than the hardened `git_read`. Anything unusual
//! (reftable, `[include]`, a line continuation, an unparsable ref) is a [`Fallback`]: the caller
//! asks git instead, so odd layouts keep exactly git's answer.
//!
//! Every path read or probed goes through [`ScanFs`], so tests can see what a scan touched.
//!
//! No OS `cfg` here (tests/seam.rs).

use crate::platform;
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// What a path is, without following links (a symlink or junction is `Other`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Dir,
    File,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Meta {
    pub kind: Kind,
    /// ms since the epoch (0 when unknown).
    pub mtime_ms: i64,
    pub len: u64,
}

/// The file system as the scanner sees it. Never follows a link.
pub trait ScanFs: Send + Sync {
    fn lstat(&self, p: &Path) -> io::Result<Meta>;
    /// The entries of `p` that are directories (not links or junctions), by name.
    fn read_dir_dirs(&self, p: &Path) -> io::Result<Vec<String>>;
    fn read_to_string(&self, p: &Path) -> io::Result<String>;
}

/// [`ScanFs`] on `std::fs`.
pub struct RealFs;

impl ScanFs for RealFs {
    fn lstat(&self, p: &Path) -> io::Result<Meta> {
        let m = std::fs::symlink_metadata(p)?;
        let kind = if m.is_dir() {
            Kind::Dir
        } else if m.is_file() {
            Kind::File
        } else {
            Kind::Other
        };
        let mtime_ms = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        Ok(Meta {
            kind,
            mtime_ms,
            len: m.len(),
        })
    }

    fn read_dir_dirs(&self, p: &Path) -> io::Result<Vec<String>> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(p)?.flatten() {
            // `file_type` doesn't follow links: a symlink or junction is never a directory here.
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                out.push(e.file_name().to_string_lossy().into_owned());
            }
        }
        Ok(out)
    }

    fn read_to_string(&self, p: &Path) -> io::Result<String> {
        std::fs::read_to_string(p)
    }
}

/// A repo's git dir (HEAD, per-worktree state) and common dir (config, refs, packed-refs). The
/// same dir for a main checkout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitDirs {
    pub git_dir: PathBuf,
    pub common_dir: PathBuf,
}

/// What `<dir>/.git` says about `dir`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Probe {
    /// No `.git` (or a link named `.git`): keep walking.
    NotRepo,
    /// A checkout of its own: `.git` is a dir, or a `gitdir:` file without `commondir` (a
    /// submodule-style checkout).
    Repo(GitDirs),
    /// A linked worktree (`git worktree add`): `.git` is a `gitdir:` file whose git dir has a
    /// `commondir`. It belongs to the repo of `common_dir`.
    Linked(GitDirs),
    /// A `.git` file that can't be followed (why).
    Broken(String),
}

/// The `gitdir: <path>` of a `.git` file.
pub fn parse_gitdir_file(text: &str) -> Option<&str> {
    let line = text.lines().next()?.trim();
    let p = line.strip_prefix("gitdir:")?.trim();
    (!p.is_empty()).then_some(p)
}

fn join_resolved(base: &Path, p: &str) -> PathBuf {
    // `platform::resolve` normalises `..` lexically; an absolute `p` replaces `base`.
    platform::resolve(base.join(p))
}

/// Look at `<dir>/.git`. Reads only that file (and `commondir` in the git dir it names), never
/// anything else inside `dir`.
pub fn probe(fs: &dyn ScanFs, dir: &Path) -> Probe {
    let dotgit = dir.join(".git");
    let Ok(m) = fs.lstat(&dotgit) else {
        return Probe::NotRepo;
    };
    match m.kind {
        Kind::Dir => Probe::Repo(GitDirs {
            git_dir: dotgit.clone(),
            common_dir: dotgit,
        }),
        Kind::Other => Probe::NotRepo,
        Kind::File => {
            let text = match fs.read_to_string(&dotgit) {
                Ok(t) => t,
                Err(e) => return Probe::Broken(format!("cannot read .git: {e}")),
            };
            let Some(gd) = parse_gitdir_file(&text) else {
                return Probe::Broken(".git is a file without a gitdir: line".into());
            };
            let git_dir = join_resolved(dir, gd);
            match fs.read_to_string(&git_dir.join("commondir")) {
                Ok(c) => {
                    let c = c.trim();
                    if c.is_empty() {
                        return Probe::Broken(format!(
                            "{} is empty",
                            git_dir.join("commondir").display()
                        ));
                    }
                    let common_dir = join_resolved(&git_dir, c);
                    Probe::Linked(GitDirs {
                        git_dir,
                        common_dir,
                    })
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => match fs.lstat(&git_dir) {
                    Ok(m) if m.kind == Kind::Dir => Probe::Repo(GitDirs {
                        git_dir: git_dir.clone(),
                        common_dir: git_dir,
                    }),
                    _ => Probe::Broken(format!("its git dir {} is missing", git_dir.display())),
                },
                Err(e) => Probe::Broken(format!("cannot read its commondir: {e}")),
            }
        }
    }
}

/// The main working tree a linked worktree belongs to: the folder holding `common_dir` when that
/// is a `.git` folder of a non-bare repo. None for a bare repo (no main working tree).
pub fn main_work_tree(fs: &dyn ScanFs, common_dir: &Path) -> Option<PathBuf> {
    if common_dir.file_name()? != ".git" {
        return None;
    }
    if let Ok(text) = fs.read_to_string(&common_dir.join("config"))
        && let Ok(entries) = parse_config(&text)
        && entries
            .iter()
            .rev()
            .find(|e| e.section == "core" && e.sub.is_none() && e.key == "bare")
            .is_some_and(|e| config_bool(e.value.as_deref()))
    {
        return None;
    }
    common_dir.parent().map(Path::to_path_buf)
}

// ------------------------------------------------------------------ git config

/// One `key = value` of a git config file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigEntry {
    /// Lowercased.
    pub section: String,
    /// As written for `[section "sub"]`; lowercased for the old `[section.sub]`.
    pub sub: Option<String>,
    /// Lowercased.
    pub key: String,
    /// None for a bare `key` (git's implicit true).
    pub value: Option<String>,
}

fn config_bool(v: Option<&str>) -> bool {
    match v {
        None => true,
        Some(s) => matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "true" | "yes" | "on" | "1"
        ),
    }
}

/// A value after `=`: quotes, escapes, comments. Err for a line continuation (falls back to git).
fn parse_value(raw: &str) -> Result<String, String> {
    let mut out = String::new();
    let mut quoted = false;
    // Trailing whitespace outside quotes is dropped; keep a mark of the last significant byte.
    let mut keep = 0usize;
    // Whitespace before the value is not part of it.
    let mut chars = raw.trim_start_matches([' ', '\t']).chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '\\' => match chars.next() {
                Some('\\') => out.push('\\'),
                Some('"') => out.push('"'),
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('b') => {
                    out.pop();
                }
                None => return Err("a line continuation".into()),
                Some(other) => return Err(format!("an unknown escape \\{other}")),
            },
            '#' | ';' if !quoted => break,
            c => out.push(c),
        }
        if quoted || !out.ends_with([' ', '\t']) {
            keep = out.len();
        }
    }
    if quoted {
        return Err("an unterminated quote".into());
    }
    out.truncate(keep);
    Ok(out)
}

/// The entries of a git config file, in order. Err (fall back to git) for what this doesn't
/// model: `[include]`/`[includeIf]`, line continuations, malformed lines.
pub fn parse_config(text: &str) -> Result<Vec<ConfigEntry>, String> {
    let mut out = Vec::new();
    let mut section: Option<(String, Option<String>)> = None;
    for line in text.lines() {
        let l = line.trim_start_matches(['\u{feff}']).trim();
        if l.is_empty() || l.starts_with('#') || l.starts_with(';') {
            continue;
        }
        if let Some(rest) = l.strip_prefix('[') {
            let close = rest.rfind(']').ok_or("an unclosed section header")?;
            let after = rest[close + 1..].trim();
            if !(after.is_empty() || after.starts_with('#') || after.starts_with(';')) {
                return Err("a key on a section header line".into());
            }
            let head = rest[..close].trim();
            let (name, sub) = match head.find(|c: char| c.is_whitespace()) {
                Some(i) => {
                    let s = head[i..].trim();
                    let s = s
                        .strip_prefix('"')
                        .and_then(|s| s.strip_suffix('"'))
                        .ok_or("a malformed subsection")?;
                    (
                        head[..i].to_string(),
                        Some(s.replace("\\\"", "\"").replace("\\\\", "\\")),
                    )
                }
                None => match head.split_once('.') {
                    Some((a, b)) => (a.to_string(), Some(b.to_ascii_lowercase())),
                    None => (head.to_string(), None),
                },
            };
            let name = name.to_ascii_lowercase();
            if name == "include" || name == "includeif" {
                return Err("[include] sections".into());
            }
            section = Some((name, sub));
            continue;
        }
        let Some((sec, sub)) = &section else {
            return Err("a key before any section".into());
        };
        let (key, value) = match l.find('=') {
            Some(i) => (l[..i].trim(), Some(parse_value(&l[i + 1..])?)),
            None => {
                // A bare key, possibly followed by a comment.
                let k = l.split(['#', ';']).next().unwrap_or("").trim();
                (k, None)
            }
        };
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err(format!("a malformed key {key:?}"));
        }
        out.push(ConfigEntry {
            section: sec.clone(),
            sub: sub.clone(),
            key: key.to_ascii_lowercase(),
            value,
        });
    }
    Ok(out)
}

fn last_value<'a>(
    entries: &'a [ConfigEntry],
    section: &str,
    sub: Option<&str>,
    key: &str,
) -> Option<&'a ConfigEntry> {
    entries
        .iter()
        .rev()
        .find(|e| e.section == section && e.sub.as_deref() == sub && e.key == key)
}

// ------------------------------------------------------------------ refs

/// What the inventory needs from one repo.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RepoFacts {
    /// HEAD's commit; None when HEAD is unborn (no commit yet).
    pub head: Option<String>,
    /// `remote.origin.url` as written; None when unset.
    pub origin_url: Option<String>,
    pub default_branch: String,
}

/// Why the files can't answer: ask git instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fallback(pub String);

fn is_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Reads one repo's refs, recording every path it looks at (for the incremental scan).
struct Reader<'a> {
    fs: &'a dyn ScanFs,
    dirs: &'a GitDirs,
    touched: Vec<PathBuf>,
    packed: Option<HashMap<String, String>>,
}

impl<'a> Reader<'a> {
    fn read(&mut self, p: PathBuf) -> io::Result<String> {
        let r = self.fs.read_to_string(&p);
        self.touched.push(p);
        r
    }

    fn packed(&mut self) -> Result<&HashMap<String, String>, Fallback> {
        if self.packed.is_none() {
            let mut map = HashMap::new();
            match self.read(self.dirs.common_dir.join("packed-refs")) {
                Ok(text) => {
                    for line in text.lines() {
                        if line.starts_with('#') || line.starts_with('^') || line.trim().is_empty()
                        {
                            continue;
                        }
                        let (oid, name) = line
                            .split_once(' ')
                            .ok_or_else(|| Fallback("a malformed packed-refs line".into()))?;
                        if !is_oid(oid) {
                            return Err(Fallback("a malformed packed-refs line".into()));
                        }
                        map.insert(name.trim().to_string(), oid.to_string());
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(Fallback(format!("packed-refs: {e}"))),
            }
            self.packed = Some(map);
        }
        Ok(self.packed.as_ref().expect("just set"))
    }

    /// A ref's object id, following symbolic refs. None when the ref doesn't exist.
    fn resolve(&mut self, name: &str, depth: usize) -> Result<Option<String>, Fallback> {
        if depth > 5 {
            return Err(Fallback(format!("a symbolic ref chain through {name}")));
        }
        if !name.starts_with("refs/") || name.contains("..") {
            return Err(Fallback(format!("an unusual ref {name}")));
        }
        // Per-worktree refs live in the git dir, shared ones in the common dir.
        let mut places = vec![self.dirs.git_dir.join(name)];
        if self.dirs.common_dir != self.dirs.git_dir {
            places.push(self.dirs.common_dir.join(name));
        }
        for p in places {
            match self.read(p) {
                Ok(text) => {
                    let t = text.trim();
                    if let Some(target) = t.strip_prefix("ref:") {
                        return self.resolve(target.trim(), depth + 1);
                    }
                    if is_oid(t) {
                        return Ok(Some(t.to_string()));
                    }
                    return Err(Fallback(format!("an unreadable ref {name}")));
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::IsADirectory
                    ) => {}
                Err(e) => return Err(Fallback(format!("{name}: {e}"))),
            }
        }
        Ok(self.packed()?.get(name).cloned())
    }

    fn head(&mut self) -> Result<Option<String>, Fallback> {
        let text = self
            .read(self.dirs.git_dir.join("HEAD"))
            .map_err(|e| Fallback(format!("HEAD: {e}")))?;
        let t = text.trim();
        if is_oid(t) {
            return Ok(Some(t.to_string()));
        }
        match t.strip_prefix("ref:") {
            Some(r) => self.resolve(r.trim(), 1),
            None => Err(Fallback("an unreadable HEAD".into())),
        }
    }

    /// `origin/HEAD`'s branch, else main or master (remote first, then local), else "main": the
    /// order the git-process path uses.
    fn default_branch(&mut self) -> Result<String, Fallback> {
        const PREFIX: &str = "refs/remotes/origin/";
        match self.read(self.dirs.common_dir.join("refs/remotes/origin/HEAD")) {
            Ok(text) => {
                if let Some(target) = text.trim().strip_prefix("ref:")
                    && let Some(b) = target.trim().strip_prefix(PREFIX)
                    && !b.is_empty()
                {
                    return Ok(b.to_string());
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(Fallback(format!("origin/HEAD: {e}"))),
        }
        for b in ["main", "master"] {
            for r in [
                format!("refs/remotes/origin/{b}"),
                format!("refs/heads/{b}"),
            ] {
                if self.resolve(&r, 0)?.is_some() {
                    return Ok(b.to_string());
                }
            }
        }
        Ok("main".to_string())
    }
}

/// HEAD, `origin`'s URL and the default branch from the files under `dirs`, plus every path
/// read or probed (what the incremental scan fingerprints). Err: ask git.
pub fn read_facts(fs: &dyn ScanFs, dirs: &GitDirs) -> (Result<RepoFacts, Fallback>, Vec<PathBuf>) {
    let mut r = Reader {
        fs,
        dirs,
        touched: Vec::new(),
        packed: None,
    };
    let res = (|| -> Result<RepoFacts, Fallback> {
        let config = match r.read(dirs.common_dir.join("config")) {
            Ok(t) => parse_config(&t).map_err(|e| Fallback(format!("config: {e}")))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(Fallback(format!("config: {e}"))),
        };
        if let Some(e) = last_value(&config, "extensions", None, "refstorage")
            && e.value
                .as_deref()
                .is_some_and(|v| !v.eq_ignore_ascii_case("files"))
        {
            return Err(Fallback("a reftable repo".into()));
        }
        let origin_url =
            last_value(&config, "remote", Some("origin"), "url").and_then(|e| e.value.clone());
        let head = r.head()?;
        let default_branch = r.default_branch()?;
        Ok(RepoFacts {
            head,
            origin_url,
            default_branch,
        })
    })();
    (res, r.touched)
}

#[cfg(test)]
mod tests;
