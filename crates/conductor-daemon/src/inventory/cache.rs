//! `<root>/state/inventory.json`: the last inventory sent, and what the next scan can reuse.
//!
//! - `payload`: sent right after `registered`, before a fresh scan has finished, so a restarted
//!   daemon is routable at once (the fresh scan replaces it when its hash differs).
//! - `scan`: the incremental scan's memory. A non-repo folder whose mtime hasn't changed is not
//!   listed again; a repo whose git files haven't changed is not read again.
//!
//! Not secret (repo paths and remotes). Written atomically; a missing, corrupt or older file is
//! ignored. No OS `cfg` here (tests/seam.rs).

use crate::inventory::gitfiles::{Meta, RepoFacts, ScanFs};
use conductor_protocol::InventoryPayload;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const CACHE_VERSION: u32 = 1;

/// A change this recent may not show in the mtime yet (coarse clocks, a write in progress): such
/// an entry is always re-read.
pub const RACY_MS: i64 = 2_000;

/// A folder the walk listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedDir {
    pub mtime_ms: i64,
    pub listed_at_ms: i64,
    /// Its sub-directories (not links), before any skip rule.
    pub children: Vec<String>,
}

/// The (mtime, size) of a file, or None when it was missing.
pub type Stamp = Option<(i64, u64)>;

/// A repo the scan read from its files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedRepo {
    /// Every path the read looked at, with what it was then.
    pub fingerprint: Vec<(String, Stamp)>,
    pub read_at_ms: i64,
    pub facts: RepoFacts,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanCache {
    pub dirs: BTreeMap<String, CachedDir>,
    pub repos: BTreeMap<String, CachedRepo>,
}

pub fn stamp(m: Option<Meta>) -> Stamp {
    m.map(|m| (m.mtime_ms, m.len))
}

impl CachedDir {
    /// The children, when `now` (the folder's lstat) shows it unchanged since it was listed.
    pub fn reuse(&self, now: &Meta) -> Option<&[String]> {
        (now.mtime_ms == self.mtime_ms && self.mtime_ms + RACY_MS < self.listed_at_ms)
            .then_some(self.children.as_slice())
    }
}

impl CachedRepo {
    /// The facts, when every file the read looked at is as it was (and none changed just before).
    pub fn reuse(&self, fs: &dyn ScanFs) -> Option<&RepoFacts> {
        for (p, was) in &self.fingerprint {
            let now = stamp(fs.lstat(Path::new(p)).ok());
            if now != *was {
                return None;
            }
            if let Some((mtime, _)) = now
                && mtime + RACY_MS >= self.read_at_ms
            {
                return None;
            }
        }
        Some(&self.facts)
    }

    pub fn new(fs: &dyn ScanFs, touched: &[PathBuf], read_at_ms: i64, facts: RepoFacts) -> Self {
        let mut fingerprint: Vec<(String, Stamp)> = Vec::new();
        for p in touched {
            let key = p.to_string_lossy().into_owned();
            if fingerprint.iter().any(|(k, _)| *k == key) {
                continue;
            }
            fingerprint.push((key, stamp(fs.lstat(p).ok())));
        }
        CachedRepo {
            fingerprint,
            read_at_ms,
            facts,
        }
    }
}

/// The file on disk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PersistedInventory {
    pub version: u32,
    pub scanned_at_ms: i64,
    pub payload: Option<InventoryPayload>,
    #[serde(default)]
    pub scan: ScanCache,
}

pub fn cache_path(root: &Path) -> PathBuf {
    root.join("state").join("inventory.json")
}

/// The persisted inventory, or None (missing, unreadable, another version). `Err` carries why a
/// file that exists was ignored, for one log line.
pub fn load(root: &Path) -> Result<Option<PersistedInventory>, String> {
    let path = cache_path(root);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let p: PersistedInventory = serde_json::from_str(&text).map_err(|e| {
        format!(
            "{} is not a valid inventory cache ({e}); ignored",
            path.display()
        )
    })?;
    if p.version != CACHE_VERSION {
        return Ok(None);
    }
    Ok(Some(p))
}

/// Write it atomically (a temp file, then rename).
pub fn save(root: &Path, p: &PersistedInventory) -> std::io::Result<()> {
    let path = cache_path(root);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let json = serde_json::to_vec(p).map_err(std::io::Error::other)?;
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_inventory_loads_back_and_a_bad_file_is_ignored_with_a_reason() {
        let t = tempfile::tempdir().unwrap();
        assert_eq!(load(t.path()), Ok(None));
        let mut scan = ScanCache::default();
        scan.dirs.insert(
            "/a".into(),
            CachedDir {
                mtime_ms: 1,
                listed_at_ms: 9_000,
                children: vec!["b".into()],
            },
        );
        let p = PersistedInventory {
            version: CACHE_VERSION,
            scanned_at_ms: 42,
            payload: None,
            scan,
        };
        save(t.path(), &p).unwrap();
        assert_eq!(load(t.path()), Ok(Some(p.clone())));
        std::fs::write(cache_path(t.path()), "{not json").unwrap();
        assert!(load(t.path()).unwrap_err().contains("ignored"));
        let old = PersistedInventory { version: 0, ..p };
        save(t.path(), &old).unwrap();
        assert_eq!(load(t.path()), Ok(None));
    }

    #[test]
    fn a_dir_is_reused_only_when_its_mtime_is_unchanged_and_old_enough() {
        let d = CachedDir {
            mtime_ms: 1_000,
            listed_at_ms: 10_000,
            children: vec!["x".into()],
        };
        let meta = |mtime_ms| Meta {
            kind: crate::inventory::gitfiles::Kind::Dir,
            mtime_ms,
            len: 0,
        };
        assert_eq!(d.reuse(&meta(1_000)), Some(&["x".to_string()][..]));
        assert_eq!(d.reuse(&meta(1_001)), None);
        let racy = CachedDir {
            listed_at_ms: 2_500,
            ..d
        };
        assert_eq!(racy.reuse(&meta(1_000)), None);
    }
}
