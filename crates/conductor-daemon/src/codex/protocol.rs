//! ADR-0050: the `codex app-server` protocol, as far as the daemon uses it (tested against
//! codex-cli 0.178.0). Newline-delimited JSON-RPC 2.0 *without* the `jsonrpc` member: requests
//! `{id, method, params}`, responses `{id, result}` / `{id, error: {code, message}}`,
//! notifications `{method, params}`. Both sides send requests: the server asks for approvals.
//!
//! Everything here is pure (lines in, values and [`DriverEvent`]s out), so the mapping is tested
//! without a process; `codex::driver` does the I/O. Lenient like `stream_parser`: an unknown or
//! malformed message never panics, it becomes debug output.

use serde_json::{Map, Value, json};

use crate::claude::driver::{DriverEvent, OutputStream, UsageStatus, UsageWindow};
use crate::claude::stream_parser::{js_stringify, unix_iso};
use crate::codex::pricing::Tokens;

/// One message from the server.
#[derive(Clone, Debug, PartialEq)]
pub enum Incoming {
    /// A response to one of our requests (`Err`: the error's message).
    Response {
        id: i64,
        result: Result<Value, String>,
    },
    /// The server asks us something (an approval); answer with [`response_line`].
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
}

/// Parse one stdout line (None: blank or not a JSON-RPC message).
pub fn parse_line(line: &str) -> Option<Incoming> {
    let Ok(Value::Object(m)) = serde_json::from_str::<Value>(line.trim()) else {
        return None;
    };
    let params = m.get("params").cloned().unwrap_or(Value::Null);
    match (m.get("id"), m.get("method").and_then(Value::as_str)) {
        (Some(id), Some(method)) => Some(Incoming::Request {
            id: id.clone(),
            method: method.to_string(),
            params,
        }),
        (None, Some(method)) => Some(Incoming::Notification {
            method: method.to_string(),
            params,
        }),
        (Some(id), None) => {
            let id = id.as_i64()?;
            let result = match m.get("error") {
                Some(e) => Err(e
                    .get("message")
                    .and_then(Value::as_str)
                    .map_or_else(|| js_stringify(e), String::from)),
                None => Ok(m.get("result").cloned().unwrap_or(Value::Null)),
            };
            Some(Incoming::Response { id, result })
        }
        (None, None) => None,
    }
}

/// A request line (with its trailing newline).
pub fn request_line(id: i64, method: &str, params: Value) -> String {
    format!(
        "{}\n",
        json!({ "id": id, "method": method, "params": params })
    )
}

/// A notification line.
pub fn notification_line(method: &str) -> String {
    format!("{}\n", json!({ "method": method }))
}

/// The answer to a server request.
pub fn response_line(id: &Value, result: Value) -> String {
    format!("{}\n", json!({ "id": id, "result": result }))
}

/// An error answer to a server request we don't handle.
pub fn error_response_line(id: &Value, code: i64, message: &str) -> String {
    format!(
        "{}\n",
        json!({ "id": id, "error": { "code": code, "message": message } })
    )
}

/// `initialize` params.
pub fn initialize_params(version: &str) -> Value {
    json!({
        "clientInfo": { "name": "conductor", "title": "conductor daemon", "version": version },
        "capabilities": null,
    })
}

/// A text user turn (`turn/start` / `turn/steer` `input`).
pub fn user_input(text: &str) -> Value {
    json!([{ "type": "text", "text": text, "text_elements": [] }])
}

/// What a `thread/start` / `thread/resume` sets.
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadConfig {
    pub cwd: String,
    pub model: Option<String>,
    pub sandbox: &'static str,
    pub approval_policy: &'static str,
    /// The outcome server's per-session MCP URL (conductor's tools).
    pub mcp_url: String,
    /// Conductor's instructions (the Claude `--append-system-prompt`).
    pub developer_instructions: Option<String>,
}

/// `thread/start` params (`thread/resume` adds `threadId`).
pub fn thread_params(c: &ThreadConfig, resume: Option<&str>) -> Value {
    let mut p = Map::new();
    if let Some(id) = resume {
        p.insert("threadId".into(), json!(id));
    }
    p.insert("cwd".into(), json!(c.cwd));
    if let Some(m) = &c.model {
        p.insert("model".into(), json!(m));
    }
    p.insert("sandbox".into(), json!(c.sandbox));
    p.insert("approvalPolicy".into(), json!(c.approval_policy));
    p.insert(
        "config".into(),
        json!({ "mcp_servers": { "conductor": { "url": c.mcp_url } } }),
    );
    if let Some(d) = &c.developer_instructions {
        p.insert("developerInstructions".into(), json!(d));
    }
    Value::Object(p)
}

/// `start_session.model` → (the Codex model, the reasoning effort). Workflows name Claude models
/// (`opus`, `sonnet`, `haiku`, `claude-…`): those keep Codex's own default model and map to an
/// effort (opus → high, sonnet → medium, haiku → low). An OpenAI model name passes through.
pub fn model_choice(model: Option<&str>) -> (Option<String>, Option<&'static str>) {
    let Some(m) = model.map(str::trim).filter(|m| !m.is_empty()) else {
        return (None, None);
    };
    let l = m.to_ascii_lowercase();
    if l.contains("opus") {
        return (None, Some("high"));
    }
    if l.contains("sonnet") || l.starts_with("claude") {
        return (None, Some("medium"));
    }
    if l.contains("haiku") {
        return (None, Some("low"));
    }
    let openai = l.starts_with("gpt-")
        || l.contains("codex")
        || (l.starts_with('o') && l[1..].starts_with(|c: char| c.is_ascii_digit()));
    if openai {
        (Some(m.to_string()), None)
    } else {
        (None, None)
    }
}

/// Longest tool output shown per item (the output ring keeps less anyway).
pub const TOOL_OUTPUT_CHARS: usize = 4_000;

fn clip(s: &str) -> String {
    if s.chars().count() <= TOOL_OUTPUT_CHARS {
        return s.to_string();
    }
    let mut out: String = s.chars().take(TOOL_OUTPUT_CHARS).collect();
    out.push('…');
    out
}

fn out(stream: OutputStream, text: String) -> DriverEvent {
    DriverEvent::Output { stream, text }
}

fn str_at<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

/// Is `item` a tool call (counted against `max_turns`)?
pub fn is_tool_item(item: &Value) -> bool {
    matches!(
        str_at(item, "type"),
        Some("commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" | "webSearch")
    )
}

/// The output of an `item/started` (`started`) or `item/completed` notification's item.
pub fn item_events(item: &Value, started: bool) -> Vec<DriverEvent> {
    let kind = str_at(item, "type").unwrap_or("");
    match (kind, started) {
        ("agentMessage", false) => str_at(item, "text")
            .filter(|t| !t.is_empty())
            .map(|t| vec![out(OutputStream::Assistant, t.to_string())])
            .unwrap_or_default(),
        ("commandExecution", true) => {
            let cmd = str_at(item, "command").unwrap_or("?");
            vec![out(
                OutputStream::ToolUse,
                format!("Bash {}", json!({ "command": cmd })),
            )]
        }
        ("commandExecution", false) => {
            let text = str_at(item, "aggregatedOutput").unwrap_or("");
            let code = item.get("exitCode").and_then(Value::as_i64);
            let tail = match code {
                Some(0) | None => String::new(),
                Some(c) => format!("\n(exit code {c})"),
            };
            vec![out(
                OutputStream::ToolResult,
                format!("{}{tail}", clip(text)),
            )]
        }
        ("fileChange", false) => {
            let paths: Vec<String> = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|cs| {
                    cs.iter()
                        .filter_map(|c| str_at(c, "path").map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let status = str_at(item, "status").unwrap_or("");
            vec![out(
                OutputStream::ToolUse,
                format!("Edit {} ({status})", json!({ "paths": paths })),
            )]
        }
        ("mcpToolCall", true) => {
            let server = str_at(item, "server").unwrap_or("?");
            let tool = str_at(item, "tool").unwrap_or("?");
            let args = item
                .get("arguments")
                .map_or_else(|| "{}".into(), js_stringify);
            vec![out(
                OutputStream::ToolUse,
                format!("mcp__{server}__{tool} {args}"),
            )]
        }
        ("mcpToolCall", false) => {
            let text = match (item.get("error"), item.get("result")) {
                (Some(e), _) if !e.is_null() => format!("error: {}", js_stringify(e)),
                (_, Some(r)) if !r.is_null() => js_stringify(r),
                _ => String::new(),
            };
            vec![out(OutputStream::ToolResult, clip(&text))]
        }
        _ => Vec::new(),
    }
}

/// A Codex window's name from its length: 300 min → `five_hour`, 10080 → `seven_day`, else `<n>m`.
pub fn window_name(mins: Option<i64>, fallback: &str) -> String {
    match mins {
        Some(300) => "five_hour".into(),
        Some(10_080) => "seven_day".into(),
        Some(n) if n > 0 => format!("{n}m"),
        _ => fallback.into(),
    }
}

fn window_of(w: &Value, fallback: &str) -> Option<UsageWindow> {
    if !w.is_object() {
        return None;
    }
    let used = w
        .get("usedPercent")
        .and_then(Value::as_f64)
        .filter(|x| x.is_finite() && *x >= 0.0);
    let status = match used {
        Some(u) if u >= 100.0 => UsageStatus::Rejected,
        Some(u) if u >= 90.0 => UsageStatus::Warning,
        Some(_) => UsageStatus::Allowed,
        None => UsageStatus::Unknown,
    };
    Some(UsageWindow {
        window: window_name(
            w.get("windowDurationMins").and_then(Value::as_i64),
            fallback,
        ),
        used_percent: used.map(|u| u.min(1000.0)),
        status,
        resets_at: unix_iso(w.get("resetsAt")),
    })
}

/// `account/rateLimits/updated` (or an `account/rateLimits/read` result) → a usage report.
/// `rateLimitReachedType` set, or a window at 100%, means requests are refused.
pub fn rate_limit_event(params: &Value) -> Option<DriverEvent> {
    let rl = params.get("rateLimits").unwrap_or(params);
    if !rl.is_object() {
        return None;
    }
    let windows: Vec<UsageWindow> = [("primary", "primary"), ("secondary", "secondary")]
        .iter()
        .filter_map(|(k, name)| rl.get(*k).and_then(|w| window_of(w, name)))
        .collect();
    let reached = rl.get("rateLimitReachedType").is_some_and(|v| !v.is_null());
    let rejected = reached || windows.iter().any(|w| w.status == UsageStatus::Rejected);
    let resets_at = windows
        .iter()
        .filter(|w| w.status == UsageStatus::Rejected)
        .filter_map(|w| w.resets_at.clone())
        .min();
    if windows.is_empty() && !rejected {
        return None;
    }
    Some(DriverEvent::RateLimit {
        windows,
        rejected,
        resets_at,
    })
}

/// `thread/tokenUsage/updated` → (the thread's cumulative tokens, the last turn's).
pub fn token_usage(params: &Value) -> Option<(Tokens, Tokens)> {
    let u = params.get("tokenUsage")?;
    let t = |v: &Value| Tokens {
        input: v.get("inputTokens").and_then(Value::as_u64).unwrap_or(0),
        cached_input: v
            .get("cachedInputTokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        output: v.get("outputTokens").and_then(Value::as_u64).unwrap_or(0),
    };
    Some((t(u.get("total")?), u.get("last").map(t).unwrap_or_default()))
}

/// How a turn ended (`turn/completed`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnEnded {
    pub turn_id: Option<String>,
    /// `completed`, `interrupted`, `failed`.
    pub status: String,
    /// The subscription usage limit stopped it (`codexErrorInfo` `usageLimitExceeded`, or an
    /// error saying so).
    pub usage_limit: bool,
    pub error: Option<String>,
}

/// `turn/completed` params.
pub fn turn_completed(params: &Value) -> TurnEnded {
    let turn = params.get("turn").unwrap_or(&Value::Null);
    let err = turn.get("error").filter(|e| e.is_object());
    let info = err.and_then(|e| e.get("codexErrorInfo"));
    let info_name = match info {
        Some(Value::String(s)) => Some(s.as_str()),
        Some(Value::Object(m)) => m.keys().next().map(String::as_str),
        _ => None,
    };
    let message = err.and_then(|e| str_at(e, "message")).map(String::from);
    let usage_limit = info_name == Some("usageLimitExceeded")
        || message
            .as_deref()
            .is_some_and(|m| m.to_ascii_lowercase().contains("usage limit"));
    TurnEnded {
        turn_id: str_at(turn, "id").map(String::from),
        status: str_at(turn, "status").unwrap_or("completed").to_string(),
        usage_limit,
        error: message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_responses_requests_and_notifications() {
        assert_eq!(
            parse_line(r#"{"id":1,"result":{"userAgent":"x"}}"#),
            Some(Incoming::Response {
                id: 1,
                result: Ok(json!({"userAgent":"x"}))
            })
        );
        assert_eq!(
            parse_line(r#"{"id":2,"error":{"code":-32600,"message":"no such thread"}}"#),
            Some(Incoming::Response {
                id: 2,
                result: Err("no such thread".into())
            })
        );
        assert_eq!(
            parse_line(
                r#"{"id":"a7","method":"item/fileChange/requestApproval","params":{"itemId":"i"}}"#
            ),
            Some(Incoming::Request {
                id: json!("a7"),
                method: "item/fileChange/requestApproval".into(),
                params: json!({"itemId":"i"})
            })
        );
        assert_eq!(
            parse_line(r#"{"method":"turn/started","params":{"turn":{"id":"t"}}}"#),
            Some(Incoming::Notification {
                method: "turn/started".into(),
                params: json!({"turn":{"id":"t"}})
            })
        );
        assert_eq!(parse_line("not json"), None);
        assert_eq!(parse_line("[]"), None);
        assert_eq!(parse_line(r#"{"x":1}"#), None);
    }

    #[test]
    fn writes_lines_without_a_jsonrpc_member() {
        assert_eq!(
            request_line(3, "turn/interrupt", json!({"threadId":"th","turnId":"tu"})),
            "{\"id\":3,\"method\":\"turn/interrupt\",\"params\":{\"threadId\":\"th\",\"turnId\":\"tu\"}}\n"
        );
        assert_eq!(
            notification_line("initialized"),
            "{\"method\":\"initialized\"}\n"
        );
        assert_eq!(
            response_line(&json!(9), json!({"decision":"accept"})),
            "{\"id\":9,\"result\":{\"decision\":\"accept\"}}\n"
        );
    }

    #[test]
    fn builds_thread_params_with_conductors_mcp_server() {
        let c = ThreadConfig {
            cwd: "/wt".into(),
            model: None,
            sandbox: "workspace-write",
            approval_policy: "on-request",
            mcp_url: "http://127.0.0.1:9/mcp/tok".into(),
            developer_instructions: Some("finish with complete_state".into()),
        };
        let p = thread_params(&c, Some("th-1"));
        assert_eq!(p["threadId"], "th-1");
        assert_eq!(p["sandbox"], "workspace-write");
        assert_eq!(
            p["config"]["mcp_servers"]["conductor"]["url"],
            "http://127.0.0.1:9/mcp/tok"
        );
        assert_eq!(p["developerInstructions"], "finish with complete_state");
        assert!(p.get("model").is_none());
        assert!(thread_params(&c, None).get("threadId").is_none());
    }

    #[test]
    fn maps_claude_model_names_to_an_effort() {
        assert_eq!(model_choice(Some("opus")), (None, Some("high")));
        assert_eq!(
            model_choice(Some("claude-sonnet-5-5")),
            (None, Some("medium"))
        );
        assert_eq!(model_choice(Some("haiku")), (None, Some("low")));
        assert_eq!(
            model_choice(Some("gpt-5-codex")),
            (Some("gpt-5-codex".into()), None)
        );
        assert_eq!(model_choice(Some("o3")), (Some("o3".into()), None));
        assert_eq!(model_choice(Some("mystery")), (None, None));
        assert_eq!(model_choice(None), (None, None));
    }

    #[test]
    fn maps_items_to_output() {
        let msg = json!({"type":"agentMessage","id":"m","text":"Done."});
        assert_eq!(
            item_events(&msg, false),
            vec![out(OutputStream::Assistant, "Done.".into())]
        );
        assert!(item_events(&msg, true).is_empty());
        let cmd = json!({"type":"commandExecution","command":"pnpm test","aggregatedOutput":"ok","exitCode":1});
        assert_eq!(
            item_events(&cmd, true),
            vec![out(
                OutputStream::ToolUse,
                r#"Bash {"command":"pnpm test"}"#.into()
            )]
        );
        assert_eq!(
            item_events(&cmd, false),
            vec![out(OutputStream::ToolResult, "ok\n(exit code 1)".into())]
        );
        let mcp = json!({"type":"mcpToolCall","server":"conductor","tool":"complete_state","arguments":{"a":1},"result":null,"error":null});
        assert_eq!(
            item_events(&mcp, true),
            vec![out(
                OutputStream::ToolUse,
                r#"mcp__conductor__complete_state {"a":1}"#.into()
            )]
        );
        assert!(is_tool_item(&cmd) && is_tool_item(&mcp) && !is_tool_item(&msg));
        let fc = json!({"type":"fileChange","changes":[{"path":"a.rs"}],"status":"completed"});
        assert_eq!(
            item_events(&fc, false),
            vec![out(
                OutputStream::ToolUse,
                r#"Edit {"paths":["a.rs"]} (completed)"#.into()
            )]
        );
        assert!(item_events(&json!({"type":"reasoning"}), false).is_empty());
    }

    #[test]
    fn maps_rate_limits_to_usage_windows() {
        let params = json!({"rateLimits":{
            "limitId":"codex","primary":{"usedPercent":42.5,"windowDurationMins":300,"resetsAt":1767243600},
            "secondary":{"usedPercent":100,"windowDurationMins":10080,"resetsAt":1767830400},
            "rateLimitReachedType":null}});
        let Some(DriverEvent::RateLimit {
            windows,
            rejected,
            resets_at,
        }) = rate_limit_event(&params)
        else {
            panic!("no event");
        };
        assert_eq!(windows[0].window, "five_hour");
        assert_eq!(windows[0].used_percent, Some(42.5));
        assert_eq!(windows[0].status, UsageStatus::Allowed);
        assert_eq!(
            windows[0].resets_at.as_deref(),
            Some("2026-01-01T05:00:00.000Z")
        );
        assert_eq!(windows[1].window, "seven_day");
        assert_eq!(windows[1].status, UsageStatus::Rejected);
        assert!(rejected);
        assert_eq!(resets_at.as_deref(), Some("2026-01-08T00:00:00.000Z"));
        let reached = json!({"rateLimits":{"primary":null,"secondary":null,"rateLimitReachedType":"rate_limit_reached"}});
        assert!(matches!(
            rate_limit_event(&reached),
            Some(DriverEvent::RateLimit { rejected: true, .. })
        ));
        assert_eq!(
            rate_limit_event(&json!({"rateLimits":{"primary":null}})),
            None
        );
        assert_eq!(window_name(Some(60), "primary"), "60m");
    }

    #[test]
    fn reads_token_usage_and_turn_results() {
        let p = json!({"threadId":"t","turnId":"u","tokenUsage":{
            "total":{"totalTokens":10,"inputTokens":8,"cachedInputTokens":3,"outputTokens":2,"reasoningOutputTokens":1},
            "last":{"totalTokens":5,"inputTokens":4,"cachedInputTokens":0,"outputTokens":1,"reasoningOutputTokens":0},
            "modelContextWindow":1000}});
        let (total, last) = token_usage(&p).unwrap();
        assert_eq!(
            total,
            Tokens {
                input: 8,
                cached_input: 3,
                output: 2
            }
        );
        assert_eq!(last.input, 4);
        assert_eq!(token_usage(&json!({})), None);

        let done = turn_completed(&json!({"turn":{"id":"u","status":"completed","error":null}}));
        assert_eq!(
            (done.status.as_str(), done.usage_limit),
            ("completed", false)
        );
        let limited = turn_completed(&json!({"turn":{"id":"u","status":"failed",
            "error":{"message":"You've hit your usage limit.","codexErrorInfo":"usageLimitExceeded","additionalDetails":null}}}));
        assert!(limited.usage_limit);
        assert_eq!(limited.status, "failed");
        let other = turn_completed(
            &json!({"turn":{"status":"failed","error":{"message":"boom","codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":502}}}}}),
        );
        assert!(!other.usage_limit);
        assert_eq!(other.error.as_deref(), Some("boom"));
    }
}
