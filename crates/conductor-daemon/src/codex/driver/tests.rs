//! The real CodexDriver and the real outcome server against the process-boundary fake
//! (`e2e/fixtures/fake-codex.mjs` under node): the process boundary (spawn, stdio JSON-RPC, MCP
//! over HTTP, approvals, kill) is what these tests are about, so they spawn processes. The
//! mapping itself is tested without one (`codex::protocol`, `codex::policy`, `codex::pricing`).
//! Codex sessions are macOS / Linux only, so these skip on Windows.

use super::*;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use conductor_protocol::tool_policy::resolve_tool_policy;

use crate::claude::outcome_server::{OutcomeServerOptions, start_outcome_server};
use crate::platform::Platform;

const WAIT: Duration = Duration::from_secs(15);

fn node() -> String {
    static NODE: OnceLock<String> = OnceLock::new();
    NODE.get_or_init(|| {
        let out = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .expect("node on PATH");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    })
    .clone()
}

fn fake_codex() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../e2e/fixtures/fake-codex.mjs")
        .to_string_lossy()
        .into_owned()
}

struct Harness {
    dir: tempfile::TempDir,
    driver: CodexDriver,
}

async fn harness() -> Harness {
    let server = Arc::new(
        start_outcome_server(OutcomeServerOptions::default())
            .await
            .unwrap(),
    );
    let driver = create_codex_driver(CodexDriverOptions {
        codex_bin: Some(node()),
        prefix_args: vec![fake_codex()],
        extra_state_env: Some(Arc::new(|k: &str| k.starts_with("FAKE_CODEX_"))),
        end_grace: Some(Duration::from_secs(5)),
        ..CodexDriverOptions::new(server)
    });
    Harness {
        dir: tempfile::tempdir().unwrap(),
        driver,
    }
}

impl Harness {
    fn log_path(&self) -> PathBuf {
        self.dir.path().join("codex.ndjson")
    }

    fn opts(&self, scenario: Value) -> DriverStartOptions {
        let mut o = DriverStartOptions::new(
            self.dir.path(),
            "Implement the ticket",
            resolve_tool_policy(&["edit", "bash", "git"]).unwrap(),
            "00000000-0000-4000-8000-000000000001",
            false,
        );
        o.env
            .insert("FAKE_CODEX_SCENARIO".into(), scenario.to_string());
        o.env.insert(
            "FAKE_CODEX_LOG".into(),
            self.log_path().to_string_lossy().into_owned(),
        );
        o.append_system_prompt = Some("Finish with complete_state.".into());
        o
    }

    /// Every message the fake received.
    fn received(&self) -> Vec<Value> {
        std::fs::read_to_string(self.log_path())
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }
}

/// A session's events, as they arrive.
#[derive(Clone, Default)]
struct Track(Arc<Mutex<Vec<DriverEvent>>>);

impl Track {
    fn on(s: &CodexDriverSession) -> Track {
        let t = Track::default();
        let e = t.0.clone();
        s.on(Arc::new(move |ev: &DriverEvent| {
            e.lock().unwrap().push(ev.clone())
        }));
        t
    }

    fn events(&self) -> Vec<DriverEvent> {
        self.0.lock().unwrap().clone()
    }

    async fn until(&self, what: &str, pred: impl Fn(&DriverEvent) -> bool) -> DriverEvent {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            if let Some(ev) = self.events().into_iter().find(|e| pred(e)) {
                return ev;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no {what}; events: {:#?}",
                self.events()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn outputs(&self) -> Vec<String> {
        self.events()
            .into_iter()
            .filter_map(|e| match e {
                DriverEvent::Output { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }
}

fn is_turn_end(e: &DriverEvent) -> bool {
    matches!(e, DriverEvent::TurnEnd { .. })
}

#[tokio::test]
async fn runs_a_turn_against_codex_app_server() {
    if Platform::current().is_windows() {
        return;
    }
    let h = harness().await;
    let scenario = json!([[
        { "say": "Working on it." },
        { "exec": "bash -lc 'git status && git push origin HEAD'" },
        { "exec": "pnpm lint" },
        { "exec": "curl https://example.com" },
        { "tokens": { "input": 1_000_000, "cached": 0, "output": 100_000 } },
        { "rate_limits": { "primary": { "usedPercent": 93, "windowDurationMins": 300, "resetsAt": 1767243600 }, "secondary": null, "rateLimitReachedType": null } },
        { "complete_state": { "done": "$input" } }
    ]]);
    let s = h.driver.start_codex(h.opts(scenario)).unwrap();
    let t = Track::on(&s);

    // The thread id is the server's, and is reported once the thread exists.
    let id = t
        .until("claude_session_id", |e| {
            matches!(e, DriverEvent::ClaudeSessionId { .. })
        })
        .await;
    assert_eq!(
        id,
        DriverEvent::ClaudeSessionId {
            id: "019b2c3d-4e5f-7a8b-9c0d-1e2f3a4b5c6d".into()
        }
    );
    assert_eq!(
        s.claude_session_id(),
        "019b2c3d-4e5f-7a8b-9c0d-1e2f3a4b5c6d"
    );

    // `curl` matches no rule: held as a permission request, answered from the board.
    let DriverEvent::PermissionRequest {
        request_id,
        tool,
        input,
        ..
    } = t
        .until("permission_request", |e| {
            matches!(e, DriverEvent::PermissionRequest { .. })
        })
        .await
    else {
        unreachable!()
    };
    assert_eq!(tool, "Bash");
    assert_eq!(input.0["command"], "curl https://example.com");
    assert_eq!(
        s.resolve_permission(
            &request_id,
            PermissionDecision {
                behavior: PermissionBehavior::Allow,
                scope: PermissionScope::Once,
                message: None,
                rule: None,
            }
        ),
        PermissionResolution::Resolved
    );
    assert!(
        !s.deny_permission(&request_id, "late"),
        "a resolved request is no longer held"
    );

    let end = t.until("turn_end", is_turn_end).await;
    assert_eq!(
        end,
        DriverEvent::TurnEnd {
            is_error: false,
            subtype: "success".into(),
            permission_denials: 0
        }
    );
    let events = t.events();
    // complete_state went through the outcome server, with the turn's input.
    assert!(
        events.contains(&DriverEvent::CompleteState {
            result: json!({ "done": "Implement the ticket" })
                .as_object()
                .unwrap()
                .clone(),
            transition: None,
            reason: None,
        })
    );
    assert!(events.contains(&DriverEvent::Output {
        stream: OutputStream::Assistant,
        text: "Working on it.".into()
    }));
    // Spend: 1M input + 100k output of gpt-5-codex = $1.25 + $1.00.
    let spend = events
        .iter()
        .find_map(|e| match e {
            DriverEvent::Spend { total_usd, .. } => Some(*total_usd),
            _ => None,
        })
        .unwrap();
    assert!((spend - 2.25).abs() < 1e-9, "{spend}");
    assert!(events.iter().any(|e| matches!(
        e,
        DriverEvent::RateLimit { rejected: false, windows, .. }
            if windows[0].window == "five_hour" && windows[0].used_percent == Some(93.0)
    )));

    // The decisions the fake got: deny rule, allow rule, the board's answer.
    let outputs = t.outputs().join("\n");
    assert!(outputs.contains("decision=decline"), "{outputs}");
    assert!(outputs.contains("decision=accept"), "{outputs}");
    let received = h.received();
    let decisions: Vec<&Value> = received
        .iter()
        .filter_map(|m| m.pointer("/result/decision"))
        .collect();
    assert_eq!(decisions, vec!["decline", "accept", "accept"]);
    let start = received
        .iter()
        .find(|m| m["method"] == "thread/start")
        .unwrap();
    assert_eq!(start["params"]["sandbox"], "workspace-write");
    assert_eq!(start["params"]["approvalPolicy"], "on-request");
    assert_eq!(
        start["params"]["developerInstructions"],
        "Finish with complete_state."
    );
    assert!(
        start["params"]["config"]["mcp_servers"]["conductor"]["url"]
            .as_str()
            .unwrap()
            .starts_with("http://127.0.0.1:")
    );
    assert!(received.iter().all(|m| m.get("jsonrpc").is_none()));

    // A later input starts a new turn; end closes stdin and the server exits 0.
    s.send_input("thanks").unwrap();
    let ends = || t.events().into_iter().filter(is_turn_end).count();
    let deadline = tokio::time::Instant::now() + WAIT;
    while ends() < 2 {
        assert!(tokio::time::Instant::now() < deadline, "no second turn");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    s.end();
    let exit = t
        .until("exit", |e| matches!(e, DriverEvent::Exit { .. }))
        .await;
    assert_eq!(
        exit,
        DriverEvent::Exit {
            code: Some(0),
            signal: None
        }
    );
}

#[tokio::test]
async fn a_usage_limit_ends_the_turn_with_a_rejected_rate_limit() {
    if Platform::current().is_windows() {
        return;
    }
    let h = harness().await;
    let scenario = json!([[
        { "rate_limits": { "primary": { "usedPercent": 100, "windowDurationMins": 300, "resetsAt": 1767243600 }, "secondary": null, "rateLimitReachedType": "rate_limit_reached" } },
        { "fail": "usageLimitExceeded" }
    ]]);
    let s = h.driver.start_codex(h.opts(scenario)).unwrap();
    let t = Track::on(&s);
    let end = t.until("turn_end", is_turn_end).await;
    assert_eq!(
        end,
        DriverEvent::TurnEnd {
            is_error: true,
            subtype: "error_during_execution".into(),
            permission_denials: 0
        }
    );
    let events = t.events();
    let at = events.iter().position(is_turn_end).unwrap();
    assert!(
        events[..at].iter().any(|e| matches!(
            e,
            DriverEvent::RateLimit { rejected: true, resets_at: Some(r), windows } if windows.is_empty() && r == "2026-01-01T05:00:00.000Z"
        )),
        "{events:#?}"
    );
    s.kill(Some(Duration::from_millis(200)));
    t.until("exit", |e| matches!(e, DriverEvent::Exit { .. }))
        .await;
}

#[tokio::test]
async fn max_turns_interrupts_the_turn_and_a_reviewer_runs_read_only() {
    if Platform::current().is_windows() {
        return;
    }
    let h = harness().await;
    let scenario = json!([[
        { "exec": "pnpm lint" },
        { "exec": "pnpm lint" },
        { "await_interrupt": true }
    ]]);
    let mut o = h.opts(scenario);
    o.max_turns = Some(1);
    o.review = true;
    let s = h.driver.start_codex(o).unwrap();
    let t = Track::on(&s);
    let end = t.until("turn_end", is_turn_end).await;
    assert_eq!(
        end,
        DriverEvent::TurnEnd {
            is_error: true,
            subtype: "error_max_turns".into(),
            permission_denials: 0
        }
    );
    let received = h.received();
    let start = received
        .iter()
        .find(|m| m["method"] == "thread/start")
        .unwrap();
    assert_eq!(start["params"]["sandbox"], "read-only");
    assert_eq!(start["params"]["approvalPolicy"], "never");
    let servers = &start["params"]["config"]["mcp_servers"];
    assert_eq!(servers["other"]["enabled"], false);
    assert_eq!(
        servers["conductor"]["enabled_tools"],
        json!(["complete_state"])
    );
    assert_eq!(
        servers["conductor"]["tools"],
        json!({"complete_state":{"approval_mode":"approve"}})
    );
    // A reviewer declines every request.
    assert!(
        received
            .iter()
            .filter_map(|m| m.pointer("/result/decision"))
            .all(|d| d == "decline")
    );
    assert!(received.iter().any(|m| m["method"] == "turn/interrupt"));
    s.kill(Some(Duration::from_millis(200)));
    t.until("exit", |e| matches!(e, DriverEvent::Exit { .. }))
        .await;
}

#[tokio::test]
async fn reviewer_reports_failed_commands_and_refused_verdicts() {
    if Platform::current().is_windows() {
        return;
    }
    for (kind, reason, item) in [
        (
            "sandbox",
            "bwrap: Creating new namespace failed: Permission denied",
            json!({"type":"commandExecution","exitCode":1,"aggregatedOutput":"bwrap: Creating new namespace failed: Permission denied"}),
        ),
        (
            "submission",
            "approval policy is never",
            json!({"type":"mcpToolCall","server":"conductor","tool":"complete_state","error":{"message":"approval policy is never"}}),
        ),
    ] {
        let h = harness().await;
        let mut o = h.opts(json!([[{"item":item}]]));
        o.review = true;
        let s = h.driver.start_codex(o).unwrap();
        let t = Track::on(&s);
        assert_eq!(
            t.until("failure", |e| matches!(
                e,
                DriverEvent::ReviewFailure { .. }
            ))
            .await,
            DriverEvent::ReviewFailure {
                kind: kind.into(),
                reason: reason.into()
            }
        );
        s.kill(None);
        t.until("exit", |e| matches!(e, DriverEvent::Exit { .. }))
            .await;
    }
}
