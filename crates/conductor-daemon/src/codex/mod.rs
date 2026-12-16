//! ADR-0050: OpenAI Codex as a second agent runtime. `codex app-server` runs behind the same
//! driver contract as Claude Code (`claude::driver`), so the daemon core treats both alike.
//!
//! - `protocol`: the app-server's JSON-RPC messages ↔ values and driver events (pure).
//! - `policy`: approval decisions from the state's tool policy, and the sandbox per session kind.
//! - `pricing`: the USD estimate of the tokens Codex reports.
//! - `driver`: the [`driver::CodexDriver`] process wrapper.
//!
//! Codex runs on macOS and Linux only (the Windows daemon never advertises it; TD in ADR-0050).

use std::path::{Path, PathBuf};

pub mod driver;
pub mod policy;
pub mod pricing;
pub mod protocol;

/// Overrides the Codex executable the daemon runs.
pub const CODEX_BIN_ENV: &str = "CONDUCTOR_CODEX_BIN";

/// $CONDUCTOR_CODEX_BIN, else `codex`.
pub fn default_codex_bin() -> String {
    std::env::var(CODEX_BIN_ENV).unwrap_or_else(|_| "codex".to_string())
}

/// Codex's home: `$CODEX_HOME`, else `~/.codex`.
pub fn codex_home(env: &[(String, String)]) -> PathBuf {
    env.iter()
        .find(|(k, v)| k == "CODEX_HOME" && !v.is_empty())
        .map(|(_, v)| PathBuf::from(v))
        .unwrap_or_else(|| crate::platform::machine::home_dir().join(".codex"))
}

/// Whether thread `id` is stored under `home` (`sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`), so
/// `thread/resume` can find it. The id must be UUID-shaped (no path tricks); the walk is bounded
/// to the dated layout's depth.
pub fn has_thread(home: &Path, id: &str) -> bool {
    if !crate::orphan::is_claude_session_id(id) {
        return false;
    }
    let suffix = format!("-{}.jsonl", id.to_ascii_lowercase());
    fn walk(dir: &Path, depth: u32, suffix: &str) -> bool {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return false;
        };
        for e in entries.flatten() {
            let path = e.path();
            let name = e.file_name().to_string_lossy().to_ascii_lowercase();
            let is_dir = e.file_type().is_ok_and(|t| t.is_dir());
            if is_dir && depth > 0 {
                if walk(&path, depth - 1, suffix) {
                    return true;
                }
            } else if !is_dir && name.starts_with("rollout-") && name.ends_with(suffix) {
                return true;
            }
        }
        false
    }
    walk(&home.join("sessions"), 3, &suffix)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "019b2c3d-4e5f-7a8b-9c0d-1e2f3a4b5c6d";

    #[test]
    fn finds_a_stored_thread_by_its_rollout_file() {
        let home = tempfile::tempdir().unwrap();
        assert!(!has_thread(home.path(), ID));
        let day = home.path().join("sessions/2026/12/15");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(
            day.join(format!("rollout-2026-12-15T10-00-00-{ID}.jsonl")),
            "{}",
        )
        .unwrap();
        assert!(has_thread(home.path(), ID));
        assert!(!has_thread(
            home.path(),
            "019b2c3d-4e5f-7a8b-9c0d-000000000000"
        ));
        assert!(!has_thread(home.path(), "../../etc/passwd"));
    }

    #[test]
    fn codex_home_prefers_the_env() {
        let env = vec![("CODEX_HOME".to_string(), "/x/codex".to_string())];
        assert_eq!(codex_home(&env), PathBuf::from("/x/codex"));
        assert!(codex_home(&[]).ends_with(".codex"));
    }
}
