//! ADR-0050, Rust only: a schedule's pre-check (`precheck_job`). The orchestrator sends it when a
//! schedule that has one is due; the daemon runs the command with no model and replies with one
//! durable `precheck_result`.
//!
//! - `sh -c <cmd>` through a [`CommandRunner`] (Git Bash on Windows, its own process group or job,
//!   killed at `timeout_ms`). The daemon gives pre-checks a runner of their own (one slot), so a
//!   pre-check never waits behind builds and a build never waits behind it.
//! - cwd: a fresh private directory under the daemon root (`exec::private_dir`), removed after.
//!   The command gets the daemon's environment (so `gh` and the like find their logins) plus the
//!   job's `CONDUCTOR_*` variables.
//! - stdout is the findings, at most [`PRECHECK_OUTPUT_MAX`] bytes: past that the command is
//!   cancelled and the result is `output_too_large`. stderr keeps a [`PRECHECK_DETAIL_MAX`]-char
//!   tail. The orchestrator decides what the exit code and output mean.

use crate::commands::runner::{
    CancelToken, CommandOutputChunk, CommandRunner, OutputStreamKind, RunCommandOptions,
};
use crate::exec::{private_dir, private_error_text, tail};
pub use conductor_protocol::{PRECHECK_DETAIL_MAX, PRECHECK_OUTPUT_MAX};
use conductor_protocol::{PrecheckJobPayload, PrecheckResultPayload};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Capture {
    stdout: String,
    stderr: String,
    too_large: bool,
}

/// Run one pre-check to its result. Never fails: every outcome is a `precheck_result` payload.
pub async fn run_precheck(
    runner: Arc<dyn CommandRunner>,
    root: &Path,
    job: &PrecheckJobPayload,
) -> PrecheckResultPayload {
    let started = Instant::now();
    let base = json!({ "job_id": job.job_id, "command_id": job.command_id });
    let finish = |mut v: Value| -> PrecheckResultPayload {
        for (k, x) in base.as_object().expect("an object") {
            v[k] = x.clone();
        }
        v["duration_ms"] = json!(started.elapsed().as_millis() as u64);
        serde_json::from_value(v).expect("a precheck_result payload")
    };
    let error = |kind: &str, detail: &str| {
        let mut v = json!({ "error": kind });
        let d = tail(detail, PRECHECK_DETAIL_MAX);
        if !d.is_empty() {
            v["detail"] = json!(d);
        }
        finish(v)
    };

    let cwd = match private_dir(root, "precheck-") {
        Ok(d) => d,
        Err(e) => return error("spawn_failed", &private_error_text(&e)),
    };
    let mut env = BTreeMap::new();
    env.insert(
        "CONDUCTOR_SCHEDULE_ID".to_string(),
        job.env.conductor_schedule_id.to_string(),
    );
    env.insert(
        "CONDUCTOR_SCHEDULED_FOR".to_string(),
        job.env.conductor_scheduled_for.clone(),
    );
    if let Some(at) = &job.env.conductor_last_run_at {
        env.insert("CONDUCTOR_LAST_RUN_AT".to_string(), at.clone());
    }

    let capture = Arc::new(Mutex::new(Capture::default()));
    let cancel = CancelToken::new();
    let on_output = {
        let capture = capture.clone();
        let cancel = cancel.clone();
        Arc::new(move |c: CommandOutputChunk| {
            let mut cap = capture.lock().unwrap_or_else(|e| e.into_inner());
            match c.stream {
                OutputStreamKind::Stdout => {
                    if cap.too_large {
                        return;
                    }
                    cap.stdout.push_str(&c.text);
                    if cap.stdout.len() > PRECHECK_OUTPUT_MAX {
                        cap.too_large = true;
                        cap.stdout.clear();
                        cancel.cancel();
                    }
                }
                OutputStreamKind::Stderr => {
                    cap.stderr.push_str(&c.text);
                    // Keep a bounded buffer: the tail is all that is sent.
                    if cap.stderr.len() > 8 * PRECHECK_DETAIL_MAX {
                        cap.stderr = tail(&cap.stderr, PRECHECK_DETAIL_MAX);
                    }
                }
            }
        })
    };
    let mut opts =
        RunCommandOptions::new(job.command_id, uuid::Uuid::nil(), job.cmd.to_string(), &cwd);
    opts.timeout = Some(Duration::from_millis(job.timeout_ms.get()));
    opts.env = env;
    opts.tail_bytes = Some(1024);
    opts.on_output = Some(on_output);
    opts.cancel = Some(cancel);

    let res = runner.run(opts).await;
    let _ = std::fs::remove_dir_all(&cwd);
    let cap = std::mem::take(&mut *capture.lock().unwrap_or_else(|e| e.into_inner()));
    let res = match res {
        Ok(r) => r,
        Err(e) => return error("spawn_failed", &e.to_string()),
    };
    if cap.too_large {
        return error(
            "output_too_large",
            &format!("the output went past {PRECHECK_OUTPUT_MAX} bytes"),
        );
    }
    if res.timed_out {
        return error("timeout", &cap.stderr);
    }
    let mut v = json!({ "stdout": cap.stdout });
    match res.exit_code {
        Some(code) => v["exit_code"] = json!(code),
        None => {
            // Killed by a signal it wasn't sent by us: a failure, with the signal as evidence.
            v["exit_code"] = json!(-1);
            let sig = res.signal.unwrap_or_else(|| "a signal".into());
            let msg = format!("killed by {sig}\n{}", cap.stderr);
            v["stderr_tail"] = json!(tail(&msg, PRECHECK_DETAIL_MAX));
            return finish(v);
        }
    }
    let t = tail(&cap.stderr, PRECHECK_DETAIL_MAX);
    if !t.is_empty() {
        v["stderr_tail"] = json!(t);
    }
    finish(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::create_command_runner;
    use crate::platform::Platform;

    fn job(cmd: &str, timeout_ms: u64) -> PrecheckJobPayload {
        serde_json::from_value(json!({
            "command_id": uuid::Uuid::new_v4(),
            "job_id": uuid::Uuid::new_v4(),
            "cmd": cmd,
            "timeout_ms": timeout_ms,
            "env": {
                "CONDUCTOR_SCHEDULE_ID": "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f",
                "CONDUCTOR_SCHEDULED_FOR": "2026-12-15T15:00:00.000Z",
            },
        }))
        .unwrap()
    }

    fn runner() -> Arc<dyn CommandRunner> {
        Arc::from(create_command_runner(1))
    }

    fn as_json(p: &PrecheckResultPayload) -> Value {
        serde_json::to_value(p).unwrap()
    }

    fn leftovers(root: &Path) -> usize {
        std::fs::read_dir(root.join("private"))
            .map(|d| d.count())
            .unwrap_or(0)
    }

    // These spawn a real shell: the process boundary (exit code, pipes, timeout kill, env) is what
    // the pre-check runner is.
    #[tokio::test]
    async fn empty_output_exits_zero_and_the_directory_is_removed() {
        let root = tempfile::tempdir().unwrap();
        let r = as_json(&run_precheck(runner(), root.path(), &job("true", 10_000)).await);
        assert_eq!(
            (r["exit_code"].clone(), r["stdout"].clone()),
            (json!(0), json!(""))
        );
        assert_eq!(leftovers(root.path()), 0);
    }

    #[tokio::test]
    async fn stdout_is_the_findings_and_the_env_is_set() {
        let root = tempfile::tempdir().unwrap();
        let cmd = "echo \"$CONDUCTOR_SCHEDULE_ID $CONDUCTOR_SCHEDULED_FOR ${CONDUCTOR_LAST_RUN_AT:-none}\"";
        let r = as_json(&run_precheck(runner(), root.path(), &job(cmd, 10_000)).await);
        assert_eq!(r["exit_code"], json!(0));
        assert_eq!(
            r["stdout"].as_str().unwrap().trim(),
            "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f 2026-12-15T15:00:00.000Z none"
        );
    }

    #[tokio::test]
    async fn a_non_zero_exit_keeps_the_stderr_tail() {
        let root = tempfile::tempdir().unwrap();
        let r = as_json(
            &run_precheck(
                runner(),
                root.path(),
                &job("echo 'gh: not logged in' >&2; exit 4", 10_000),
            )
            .await,
        );
        assert_eq!(r["exit_code"], json!(4));
        assert_eq!(r["stderr_tail"], json!("gh: not logged in"));
    }

    #[tokio::test]
    async fn a_timeout_is_an_error() {
        let root = tempfile::tempdir().unwrap();
        let r = as_json(&run_precheck(runner(), root.path(), &job("sleep 30", 300)).await);
        assert_eq!(r["error"], json!("timeout"));
        assert!(r.get("exit_code").is_none());
        assert_eq!(leftovers(root.path()), 0);
    }

    #[tokio::test]
    async fn output_past_the_cap_is_an_error() {
        let root = tempfile::tempdir().unwrap();
        // 20 000 bytes of stdout: past PRECHECK_OUTPUT_MAX.
        let cmd = if Platform::current() == Platform::Windows {
            "head -c 20000 /dev/zero | tr '\\0' 'x'"
        } else {
            "head -c 20000 /dev/zero | tr '\\000' 'x'"
        };
        let r = as_json(&run_precheck(runner(), root.path(), &job(cmd, 10_000)).await);
        assert_eq!(r["error"], json!("output_too_large"));
    }
}
