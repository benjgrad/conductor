//! ADR-0051: the agent runtimes' subscription usage on this machine, as their sessions last
//! reported it ([`DriverEvent::RateLimit`](crate::claude::driver::DriverEvent::RateLimit)). The
//! heartbeat carries it (`agent_usage`) and a `usage_limited` event lists the runtimes
//! that could take over (`alternatives`).

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use crate::claude::driver::{AgentRuntime, UsageStatus, UsageWindow};
use crate::claude::outcome_server::iso_string;

/// A rejected window without a reset time stops counting after this long.
pub const REJECTED_UNKNOWN_RESET_TTL: Duration = Duration::from_secs(60 * 60);
/// The most windows kept per runtime (`AGENT_USAGE_WINDOWS_MAX`).
pub const WINDOWS_MAX: usize = 8;

#[derive(Clone, Debug)]
struct Observed {
    windows: Vec<UsageWindow>,
    observed_at: SystemTime,
    /// A turn failed on the limit, until this time (None = not refused).
    refused_until: Option<SystemTime>,
}

/// The per-runtime usage, merged by window name.
#[derive(Debug, Default)]
pub struct UsageTracker {
    by_runtime: Mutex<BTreeMap<AgentRuntime, Observed>>,
}

pub(crate) fn parse_iso(s: &str) -> Option<SystemTime> {
    let t = chrono_like_parse(s)?;
    Some(SystemTime::UNIX_EPOCH + Duration::from_millis(t))
}

/// `YYYY-MM-DDTHH:MM:SS(.mmm)Z` → ms epoch (the only shape `iso_string` writes).
fn chrono_like_parse(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || !s.ends_with('Z') {
        return None;
    }
    let n = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
    let (y, mo, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    let (h, mi, sec) = (n(11, 13)?, n(14, 16)?, n(17, 19)?);
    let ms = if b.get(19) == Some(&b'.') {
        n(20, 23).unwrap_or(0)
    } else {
        0
    };
    // Days from civil (Howard Hinnant).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let total = ((days * 24 + h) * 60 + mi) * 60 + sec;
    u64::try_from(total * 1000 + ms).ok()
}

impl UsageTracker {
    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<AgentRuntime, Observed>> {
        self.by_runtime.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Record a report: `windows` replace the windows of the same name; `rejected` marks the
    /// runtime refused until `resets_at` (or REJECTED_UNKNOWN_RESET_TTL).
    pub fn observe(
        &self,
        runtime: AgentRuntime,
        windows: &[UsageWindow],
        rejected: bool,
        resets_at: Option<&str>,
        now: SystemTime,
    ) {
        let mut map = self.lock();
        let o = map.entry(runtime).or_insert_with(|| Observed {
            windows: Vec::new(),
            observed_at: now,
            refused_until: None,
        });
        for w in windows {
            o.windows.retain(|x| x.window != w.window);
            o.windows.push(w.clone());
        }
        let len = o.windows.len();
        if len > WINDOWS_MAX {
            o.windows.drain(..len - WINDOWS_MAX);
        }
        o.observed_at = now;
        if rejected {
            o.refused_until = Some(
                resets_at
                    .and_then(parse_iso)
                    .filter(|t| *t > now)
                    .unwrap_or(now + REJECTED_UNKNOWN_RESET_TTL),
            );
        } else if windows.iter().all(|w| w.status != UsageStatus::Rejected) && !windows.is_empty() {
            o.refused_until = None;
        }
    }

    /// Whether `runtime` refuses requests now: a recent rejection, or a rejected window that
    /// hasn't reset.
    pub fn limited(&self, runtime: AgentRuntime, now: SystemTime) -> bool {
        let map = self.lock();
        let Some(o) = map.get(&runtime) else {
            return false;
        };
        if o.refused_until.is_some_and(|t| t > now) {
            return true;
        }
        o.windows.iter().any(|w| {
            w.status == UsageStatus::Rejected
                && w.resets_at
                    .as_deref()
                    .and_then(parse_iso)
                    .is_some_and(|t| t > now)
        })
    }

    /// The runtimes other than `runtime` that this machine can run and that aren't limited, in
    /// preference order (`usage_limited.alternatives`).
    pub fn alternatives(
        &self,
        runtime: AgentRuntime,
        installed: impl Fn(AgentRuntime) -> bool,
        now: SystemTime,
    ) -> Vec<AgentRuntime> {
        AgentRuntime::ALL
            .into_iter()
            .filter(|r| *r != runtime && installed(*r) && !self.limited(*r, now))
            .collect()
    }

    /// `heartbeat.agent_usage` (None when nothing was observed).
    pub fn heartbeat_json(&self) -> Option<Value> {
        let map = self.lock();
        if map.is_empty() {
            return None;
        }
        let items: Vec<Value> = map
            .iter()
            .map(|(r, o)| {
                let windows: Vec<Value> = o
                    .windows
                    .iter()
                    .map(|w| {
                        json!({
                            "window": w.window,
                            "used_percent": w.used_percent.map(|p| p.clamp(0.0, 1000.0)),
                            "status": w.status.as_str(),
                            "resets_at": w.resets_at,
                        })
                    })
                    .collect();
                json!({
                    "runtime": r.as_str(),
                    "windows": windows,
                    "observed_at": iso_string(o.observed_at),
                })
            })
            .collect();
        Some(Value::Array(items))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(name: &str, pct: f64, status: UsageStatus, resets: Option<&str>) -> UsageWindow {
        UsageWindow {
            window: name.into(),
            used_percent: Some(pct),
            status,
            resets_at: resets.map(String::from),
        }
    }

    /// 2026-01-01T00:00:00Z
    fn t0() -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_767_225_600)
    }

    #[test]
    fn parses_iso_strings_it_writes() {
        let t = t0() + Duration::from_millis(1_234);
        assert_eq!(parse_iso(&iso_string(t)), Some(t));
        assert_eq!(
            parse_iso("2026-01-01T05:00:00Z"),
            Some(t0() + Duration::from_secs(5 * 3600))
        );
        assert_eq!(parse_iso("tomorrow"), None);
    }

    #[test]
    fn merges_windows_by_name_and_reports_them() {
        let u = UsageTracker::default();
        assert_eq!(u.heartbeat_json(), None);
        u.observe(
            AgentRuntime::Claude,
            &[w("five_hour", 40.0, UsageStatus::Allowed, None)],
            false,
            None,
            t0(),
        );
        u.observe(
            AgentRuntime::Claude,
            &[w("seven_day", 10.0, UsageStatus::Allowed, None)],
            false,
            None,
            t0(),
        );
        u.observe(
            AgentRuntime::Claude,
            &[w("five_hour", 95.0, UsageStatus::Warning, None)],
            false,
            None,
            t0(),
        );
        let j = u.heartbeat_json().unwrap();
        let windows = j[0]["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[1]["window"], "five_hour");
        assert_eq!(windows[1]["used_percent"], 95.0);
        assert_eq!(j[0]["runtime"], "claude");
        assert_eq!(j[0]["observed_at"], "2026-01-01T00:00:00.000Z");
    }

    #[test]
    fn a_rejection_limits_the_runtime_until_it_resets() {
        let u = UsageTracker::default();
        let installed = |_| true;
        assert_eq!(
            u.alternatives(AgentRuntime::Claude, installed, t0()),
            vec![AgentRuntime::Codex]
        );
        u.observe(
            AgentRuntime::Codex,
            &[],
            true,
            Some("2026-01-01T01:00:00.000Z"),
            t0(),
        );
        assert!(u.limited(AgentRuntime::Codex, t0()));
        assert_eq!(
            u.alternatives(AgentRuntime::Claude, installed, t0()),
            vec![]
        );
        assert!(!u.limited(AgentRuntime::Codex, t0() + Duration::from_secs(3601)));
        // Without a reset time, an hour.
        u.observe(AgentRuntime::Claude, &[], true, None, t0());
        assert!(u.limited(AgentRuntime::Claude, t0() + Duration::from_secs(3599)));
        assert!(!u.limited(AgentRuntime::Claude, t0() + Duration::from_secs(3601)));
        // Not installed: no alternative.
        assert_eq!(
            u.alternatives(AgentRuntime::Claude, |r| r == AgentRuntime::Claude, t0()),
            vec![]
        );
    }

    #[test]
    fn a_rejected_window_limits_until_its_reset() {
        let u = UsageTracker::default();
        let reset = "2026-01-01T02:00:00.000Z";
        u.observe(
            AgentRuntime::Claude,
            &[w("five_hour", 100.0, UsageStatus::Rejected, Some(reset))],
            false,
            None,
            t0(),
        );
        assert!(u.limited(AgentRuntime::Claude, t0()));
        assert!(!u.limited(AgentRuntime::Claude, t0() + Duration::from_secs(7201)));
    }
}
