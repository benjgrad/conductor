//! `<root>/state/phase.json`: what the running daemon is doing, for `service status`.
//!
//! starting (opening the root) → connecting (no `registered` yet) → scanning (registered, this
//! start's first inventory scan still running) → ready. Back to connecting when the link drops.
//! Best effort: a write that fails is ignored. No OS `cfg` here (tests/seam.rs).

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Starting,
    Connecting,
    Scanning,
    Ready,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Starting => "starting",
            Phase::Connecting => "connecting",
            Phase::Scanning => "scanning",
            Phase::Ready => "ready",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhaseFile {
    pub pid: u32,
    pub phase: Phase,
    /// When this phase began, ms since the epoch.
    pub since_ms: i64,
}

pub fn phase_path(root: &Path) -> PathBuf {
    root.join("state").join("phase.json")
}

/// Record `phase` for this process (best effort).
pub fn write_phase(root: &Path, phase: Phase) {
    write_phase_file(
        root,
        &PhaseFile {
            pid: std::process::id(),
            phase,
            since_ms: crate::inventory::cache::now_ms(),
        },
    );
}

pub fn write_phase_file(root: &Path, f: &PhaseFile) {
    let path = phase_path(root);
    if let Some(dir) = path.parent()
        && std::fs::create_dir_all(dir).is_err()
    {
        return;
    }
    let Ok(json) = serde_json::to_vec(f) else {
        return;
    };
    let tmp = path.with_extension(format!("json.{}.tmp", f.pid));
    if std::fs::write(&tmp, json).is_ok() && std::fs::rename(&tmp, &path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

pub fn read_phase(root: &Path) -> Option<PhaseFile> {
    serde_json::from_str(&std::fs::read_to_string(phase_path(root)).ok()?).ok()
}

/// The `service status` line for the daemon running as `pid`, or None when the file is another
/// (older) process's or missing.
pub fn status_line(f: Option<&PhaseFile>, pid: Option<u32>, now_ms: i64) -> Option<String> {
    let f = f?;
    if pid.is_some_and(|p| p != f.pid) {
        return None;
    }
    let secs = (now_ms - f.since_ms).max(0) / 1000;
    let took = if secs < 120 {
        format!("{secs} s")
    } else if secs < 7200 {
        format!("{} min", secs / 60)
    } else {
        format!("{} h", secs / 3600)
    };
    Some(format!("phase: {} (for {took})", f.phase.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_phase_round_trips_and_names_this_process() {
        let t = tempfile::tempdir().unwrap();
        assert_eq!(read_phase(t.path()), None);
        write_phase(t.path(), Phase::Scanning);
        let f = read_phase(t.path()).unwrap();
        assert_eq!((f.pid, f.phase), (std::process::id(), Phase::Scanning));
        write_phase(t.path(), Phase::Ready);
        assert_eq!(read_phase(t.path()).unwrap().phase, Phase::Ready);
    }

    #[test]
    fn the_status_line_shows_the_phase_only_for_the_running_pid() {
        let f = PhaseFile {
            pid: 7,
            phase: Phase::Scanning,
            since_ms: 1_000,
        };
        assert_eq!(
            status_line(Some(&f), Some(7), 32_000).as_deref(),
            Some("phase: scanning (for 31 s)")
        );
        // A file left by an earlier daemon says nothing about this one.
        assert_eq!(status_line(Some(&f), Some(8), 32_000), None);
        // No pid to compare (systemd without MainPID): shown.
        assert_eq!(
            status_line(Some(&f), None, 1_000 + 600_000).as_deref(),
            Some("phase: scanning (for 10 min)")
        );
        assert_eq!(status_line(None, Some(7), 0), None);
    }
}
