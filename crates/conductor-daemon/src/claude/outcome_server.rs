//! Port of `packages/daemon/src/claude/outcome-server.ts` (MR-T08): the daemon-hosted MCP outcome
//! server (ADR-0005 §Decision › Outcome server).
//!
//! One streamable-HTTP listener per daemon, bound to 127.0.0.1 (`rmcp` behind `axum`, ADR-0026
//! §5). Each driver session registers a random 128-bit path token (`/mcp/<32 hex>`), which
//! attributes every tool call to exactly one session; the token is dropped when the session's
//! process exits. The server is stateless: no session id, JSON replies, no GET SSE stream.
//!
//! Tools: `complete_state({transition?, reason?, result})` and `ask_user({question, options?,
//! multi_select?})`. Both return
//! immediately with the ADR's texts. Guards live here, per registration, so a refused call never
//! reaches the driver:
//!   - complete_state while a question is pending → corrective text, not emitted
//!   - complete_state a second time → corrective text, not emitted
//!   - ADR-0011: complete_state naming a transition outside the registration's list (absent =
//!     `done`) → corrective text listing the allowed names, not emitted, ONCE; a second unknown
//!     name is emitted as is and the engine routes it to a human. No list = any name passes.
//!   - ask_user after complete_state, or while a question is already pending → corrective text
//!
//! The driver clears the pending question when it delivers the answer (`answered()`).
//! Questions UX: ask_user's `options` are bounded (`bounded_question_options`); an invalid list is
//! dropped and the question is still sent.
//!
//! 06 §Attachments (Rust only): a fourth tool, `attach_file({path, caption?})`, is listed only
//! when the registration has an `on_attach_file` handler (the daemon gives every worker one). The
//! call waits for the upload and returns its outcome, so the agent knows whether the human can see
//! the file. Refused after complete_state, like ask_user; allowed while a question is pending.
//!
//! ADR-0038 (Rust only): `publish_page({title, html, ttl_days?, share?})` is listed only when the
//! registration has an `on_publish_page` handler (the daemon gives one to a state with the `pages`
//! tool alias). Its bounds are checked here; the call waits for the orchestrator and returns the
//! page URL. Refused after complete_state, like attach_file.
//!
//! ADR-0047 (Rust only): `save_memory({name, description, body})` is listed only when the
//! registration has an `on_save_memory` handler (the daemon gives one to a state with the `memory`
//! tool alias). Its bounds are checked here; the call waits for the orchestrator, which stores it
//! for the session's user. Refused after complete_state, like publish_page.
//!
//! R4 (Rust only): `run_gate({transition})` is listed only when the registration has an
//! `on_run_gate` handler (the daemon gives one to a working agent) and at least one allowed
//! transition runs checks (`AgentTransitionOption.checks`). The call waits for the checks (the
//! handler's own budget) and returns their outcome. Refused after complete_state, and while another
//! run_gate of the registration is running.
//!
//! 10-contracts §Set branch (Rust only): `set_branch({name})` is listed only when the registration
//! has an `on_set_branch` handler (the daemon gives one to a working agent). The call waits for the
//! daemon to rename the session's branch and the orchestrator to record it, and returns the outcome.
//! Refused after complete_state, like run_gate; allowed while a question is pending.
//!
//! ADR-0023: a third tool, `permission`, is Claude's `--permission-prompt-tool`
//! (`mcp__conductor__permission`). The call is HELD: the registration hands the request to the
//! driver (`on_permission_request`, which the daemon sends as a durable `permission_request`) and
//! the tool returns only when the request is resolved: `resolve_permission` (a human's decision,
//! at most once), `deny_permission`, the timeout (default 30 min, = `expires_at`), or
//! `unregister()` / `close()`, which deny every held call. Input over PERMISSION_INPUT_MAX_BYTES is
//! denied at once and never sent (U-101); suggestions over their bounds are dropped.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Request, State};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use conductor_protocol::json::json_byte_length;
use conductor_protocol::{
    ASK_USER_OPTION_DESCRIPTION_MAX, ASK_USER_OPTION_LABEL_MAX, ASK_USER_OPTIONS_MAX,
    ASK_USER_OPTIONS_MIN, AgentTransitionOption, DEFAULT_PERMISSION_TIMEOUT_MS, JsonObject,
    PERMISSION_INPUT_MAX_BYTES, PERMISSION_MESSAGE_MAX, PERMISSION_SUGGESTIONS_MAX,
    PERMISSION_SUGGESTIONS_MAX_BYTES, PERMISSION_TOOL_MAX, TRANSITION_NAME_MAX,
    TRANSITION_REASON_MAX,
};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListToolsResult, MetaObject, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::RequestContext;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ErrorData, RoleServer, ServerHandler};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;
use tower::ServiceExt;

use crate::claude::driver::{PermissionDecision, PermissionResolution, QuestionOptions};
use conductor_protocol::{PermissionBehavior, PermissionScope};

// ---- Pure helpers (MR-T06; MR-T08 adds the server below) ----

pub const OUTCOME_SERVER_NAME: &str = "conductor";
pub const COMPLETE_STATE_TOOL: &str = "mcp__conductor__complete_state";
pub const ASK_USER_TOOL: &str = "mcp__conductor__ask_user";
/// ADR-0023: the `--permission-prompt-tool`. Not in OUTCOME_TOOL_NAMES: Claude's permission system
/// calls it, the model never needs to.
pub const PERMISSION_TOOL: &str = "mcp__conductor__permission";
/// The `--allowedTools` entries the driver always adds to the state's allow-list.
pub const OUTCOME_TOOL_NAMES: [&str; 2] = [COMPLETE_STATE_TOOL, ASK_USER_TOOL];
/// 06 §Attachments: added to `--allowedTools` when the session has an attach target.
pub const ATTACH_FILE_TOOL: &str = "mcp__conductor__attach_file";
/// ADR-0038: added to `--allowedTools` when the session's state has the `pages` tool alias.
pub const PUBLISH_PAGE_TOOL: &str = "mcp__conductor__publish_page";
/// ADR-0047: added to `--allowedTools` when the session's state has the `memory` tool alias.
pub const SAVE_MEMORY_TOOL: &str = "mcp__conductor__save_memory";
/// R4: added to `--allowedTools` when the session gets `run_gate`.
pub const RUN_GATE_TOOL: &str = "mcp__conductor__run_gate";
/// 10-contracts §Set branch: added to `--allowedTools` when the session gets `set_branch`.
pub const SET_BRANCH_TOOL: &str = "mcp__conductor__set_branch";

/// The transition `complete_state` takes when it names none (old prompts, ADR-0011).
pub const DEFAULT_TRANSITION: &str = "done";

/// A deny without a note. The decision frame names no user, so "a human" (10-contracts).
pub const PERMISSION_DENIED_ON_BOARD: &str = "Permission denied by a human on the board.";
/// The agent's process went away while the call was held (unregister).
pub const PERMISSION_SESSION_ENDED: &str = "Permission denied: the agent session ended.";
/// An old conductor server answered the request with `protocol_error`.
pub const PERMISSION_UNSUPPORTED_SERVER: &str =
    "Permission denied: this conductor server can't show permission prompts.";
/// The daemon can't forward prompts at all (no handler wired, or forwarding failed).
pub const PERMISSION_NO_HANDLER: &str =
    "Permission denied: this conductor daemon can't show permission prompts.";
/// The daemon is shutting down (close).
pub const PERMISSION_SHUTDOWN: &str = "Permission denied: the conductor daemon is shutting down.";

/// `PERMISSION_TOOL_NAME_TOO_LONG`.
pub fn permission_tool_name_too_long() -> String {
    format!("Permission denied: the tool name is longer than {PERMISSION_TOOL_MAX} characters")
}

/// No human answered before `expires_at`.
pub fn permission_timeout_text(timeout: Duration) -> String {
    // JS Math.max(1, Math.round(ms / 60_000)).
    let min = ((timeout.as_millis() as f64 / 60_000.0) + 0.5)
        .floor()
        .max(1.0);
    format!(
        "Permission denied: no human answered within {min} min. If you still need this, call ask_user to ask a human, then end your turn."
    )
}

/// U-101: the input is over PERMISSION_INPUT_MAX_BYTES; nothing was sent to the board.
pub fn permission_too_large_text(bytes: usize) -> String {
    format!("Permission denied: input too large to review ({bytes} bytes)")
}

// Return texts (ADR-0005), worded as the spike ran them against the real CLI.
pub const COMPLETE_STATE_RETURN: &str =
    "Recorded. Stop now: do not call any other tool and end your turn.";
pub const ASK_USER_RETURN: &str = "Your question was sent to a human. End your turn now without calling more tools. The answer will arrive as the next user message.";
pub const COMPLETE_STATE_PENDING_QUESTION: &str = "Not recorded: a question to the human is still pending. End your turn now and wait for the answer, which arrives as the next user message.";
pub const COMPLETE_STATE_DUPLICATE: &str =
    "Not recorded: complete_state was already recorded for this state. End your turn now.";
pub const ASK_USER_PENDING_QUESTION: &str = "Not sent: a question to the human is already pending. End your turn now and wait for the answer.";
pub const ASK_USER_AFTER_COMPLETE: &str =
    "Not sent: complete_state was already recorded for this state. End your turn now.";

const COMPLETE_STATE_BASE: &str = "Call exactly once when the current workflow state's work is finished. `result` holds the keys the state asked for. Write any answer the human asked for as a chat message before this call: nothing you write after it reaches them. After calling it, stop: do not call any other tool and end your turn.";
/// ask_user's `proposed_checks` parameter (the TS outcome server's `.describe`).
pub const PROPOSED_CHECKS_DESCRIPTION: &str = "Only when a check or its setup fails because of conductor's check config, not your branch: the repo's full corrected checks ({setup?, checks: [{name, cmd, timeout?}]}; null = the workflow's checks), a title and why. Ben applies it; you never change the checks yourself.";

/// At most this many checks (REPO_CHECKS_MAX).
const REPO_CHECKS_MAX: usize = 20;

fn is_duration(s: &str) -> bool {
    let digits = s.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    let unit = &s[digits.len()..];
    !digits.is_empty()
        && digits.chars().all(|c| c.is_ascii_digit())
        && matches!(unit, "ms" | "s" | "m" | "h" | "d")
        && digits.parse::<u64>().is_ok_and(|n| n > 0)
}

/// `ProposedChecksSchema` (shared `workflow/repo-checks.ts`): Ok(the value, strings trimmed as
/// zod's `.trim()` does) or Err(the first problem).
pub fn validate_proposed_checks(v: &Value) -> Result<Value, String> {
    let o = v.as_object().ok_or("expected an object")?;
    let text = |k: &str, max: usize| -> Result<String, String> {
        let t = o
            .get(k)
            .and_then(Value::as_str)
            .ok_or(format!("{k}: expected a string"))?
            .trim();
        if t.is_empty() || t.chars().count() > max {
            return Err(format!("{k}: 1..{max} characters"));
        }
        Ok(t.to_string())
    };
    let title = text("title", 120)?;
    let rationale = text("rationale", 1_000)?;
    let checks = match o.get("checks") {
        Some(Value::Null) => Value::Null,
        Some(Value::Object(c)) => {
            if let Some(k) = c.keys().find(|k| *k != "setup" && *k != "checks") {
                return Err(format!("checks.{k}: unknown key"));
            }
            let mut out = Map::new();
            match c.get("setup") {
                None => {}
                Some(Value::String(s)) if s.chars().count() <= 2_000 => {
                    out.insert("setup".into(), json!(s));
                }
                Some(_) => return Err("checks.setup: a string of at most 2000 characters".into()),
            }
            let list = c
                .get("checks")
                .and_then(Value::as_array)
                .ok_or("checks.checks: expected an array")?;
            if list.is_empty() || list.len() > REPO_CHECKS_MAX {
                return Err(format!("checks.checks: 1..{REPO_CHECKS_MAX} checks"));
            }
            let mut seen = Vec::new();
            let mut items = Vec::new();
            for (i, e) in list.iter().enumerate() {
                let e = e
                    .as_object()
                    .ok_or(format!("checks.checks.{i}: expected an object"))?;
                if let Some(k) = e
                    .keys()
                    .find(|k| !matches!(k.as_str(), "name" | "cmd" | "timeout"))
                {
                    return Err(format!("checks.checks.{i}.{k}: unknown key"));
                }
                let name = e.get("name").and_then(Value::as_str).unwrap_or("").trim();
                if name.is_empty() || name.chars().count() > 200 {
                    return Err(format!("checks.checks.{i}.name: 1..200 characters"));
                }
                if seen.contains(&name) {
                    return Err(format!(
                        "checks.checks.{i}.name: check \"{name}\" is listed twice"
                    ));
                }
                seen.push(name);
                let cmd = e.get("cmd").and_then(Value::as_str).unwrap_or("");
                if cmd.trim().is_empty() {
                    return Err(format!("checks.checks.{i}.cmd: empty command"));
                }
                let mut item = json!({ "name": name, "cmd": cmd });
                match e.get("timeout") {
                    None => {}
                    Some(Value::String(t)) if is_duration(t) => item["timeout"] = json!(t),
                    Some(_) => {
                        return Err(format!(
                            "checks.checks.{i}.timeout: expected <int><ms|s|m|h|d>, e.g. \"30m\""
                        ));
                    }
                }
                items.push(item);
            }
            out.insert("checks".into(), Value::Array(items));
            Value::Object(out)
        }
        _ => return Err("checks: expected an object or null".into()),
    };
    Ok(json!({ "title": title, "rationale": rationale, "checks": checks }))
}

/// The ask_user tool description (Questions UX: when to list options).
pub fn ask_user_description() -> String {
    format!(
        "Ask the human operator one clear question when you cannot proceed without a decision. The call returns at once; then end your turn. The answer arrives as the next user message. If the answer is one of a few choices, list them in `options` ({ASK_USER_OPTIONS_MIN}-{ASK_USER_OPTIONS_MAX}, short labels, the recommended one first): the human clicks one and its label is the answer. Set `multi_select` when several may be chosen (the answer is the labels joined with \", \"). The human can still type a different answer."
    )
}
pub const ATTACH_FILE_AFTER_COMPLETE: &str = "Not attached: complete_state was already recorded for this state. Attach files before you call complete_state. End your turn now.";
const ATTACH_FILE_DESCRIPTION: &str = "Attach a screenshot, GIF or short screen recording you captured to the ticket, so the human sees it on the board (e.g. before/after evidence of a UI change, or images the human asked for). A file you only save to disk is not visible to the human. The file must be inside your worktree or the system temp directory (copy it there first otherwise). PNG, JPEG, GIF, WebP, MP4 or WebM; images up to 10 MB, videos up to 50 MB. Give a caption saying what it shows (e.g. \"Before: delete is blocked\"). Returns whether the upload worked.";
pub const RUN_GATE_AFTER_COMPLETE: &str =
    "Not run: complete_state was already recorded for this state. End your turn now.";
pub const RUN_GATE_ALREADY_RUNNING: &str =
    "Not run: a run_gate is already running for you. Wait for its result.";

pub const SET_BRANCH_AFTER_COMPLETE: &str =
    "Not renamed: complete_state was already recorded for this state. End your turn now.";
const SET_BRANCH_DESCRIPTION: &str = "Rename this session's git branch to `name`, exactly as given (e.g. \"feature/login-fix\"). Use it only when the ticket or the human asks for a branch name; otherwise keep the branch conductor gave you. Conductor then pushes and opens the pull request from the new name. Allowed until conductor opens a pull request; refused for a name that already exists locally or on origin, or another session's branch. Your worktree must be on the session branch. Returns whether the rename worked.";
/// The longest name `set_branch` takes (the shared `BRANCH_NAME_MAX`).
pub const BRANCH_NAME_MAX: usize = 200;

/// The run_gate tool description, naming the transitions that run checks.
pub fn run_gate_description(checked: &[&str]) -> String {
    format!(
        "Run the checks conductor runs when you take a transition (the repo's setup, then each check, in a fresh checkout of your last commit, the way the gate does), and get pass/fail per check with the output of what failed. Commit first: uncommitted changes are refused. Call it with the transition you intend to take and fix what fails (commit each fix) until it passes, then take the transition. It can take several minutes. Transitions that run checks: {}.",
        checked.join(", ")
    )
}

/// The transitions of `transitions` that run checks (`AgentTransitionOption.checks`).
pub fn checked_transitions(transitions: Option<&[AgentTransitionOption]>) -> Vec<&str> {
    transitions
        .unwrap_or(&[])
        .iter()
        .filter(|t| t.checks == Some(true))
        .map(|t| t.name.as_str())
        .collect()
}

pub const PUBLISH_PAGE_AFTER_COMPLETE: &str = "Not published: complete_state was already recorded for this state. Publish pages before you call complete_state. End your turn now.";
pub const SAVE_MEMORY_AFTER_COMPLETE: &str = "Not saved: complete_state was already recorded for this state. Save memories before you call complete_state. End your turn now.";
const SAVE_MEMORY_DESCRIPTION: &str = "Save something this user wants every future agent of theirs to know (how their environment works, a preference, a convention), at user level: any repo, any machine, never shared with other users or committed to the repository. Use this instead of writing memory files: files outside your worktree are refused. A later agent gets it in its prompt. The same `name` again replaces that memory, so keep names stable. Don't save secrets, credentials or details that only matter to this ticket.";
const PUBLISH_PAGE_DESCRIPTION: &str = "Publish one rendered HTML page (a mockup, a diagram, a data walkthrough) for the human, hosted by conductor; it is never committed to the repository. `html` is one self-contained document: inline <style> and <script> only, images as data: URLs; anything external (scripts, stylesheets, fonts, fetch) is blocked. At most 2 MB. It expires after `ttl_days` (default 7, at most 30). `share: true` also returns a link that opens without signing in (off by default). Returns the page URL: add it to your result's `pages` so the human can open it from the card.";
const PERMISSION_DESCRIPTION: &str = "Conductor's permission prompt tool: Claude Code calls it when a tool call needs a human's approval. Do not call it yourself.";

fn when_suffix(t: &AgentTransitionOption) -> String {
    t.when
        .as_deref()
        .map(|w| format!(": {w}"))
        .unwrap_or_default()
}

/// ADR-0011 "one corrective nudge": the tool result for a name outside the allowed list.
pub fn unknown_transition_text(
    name: Option<&str>,
    transitions: &[AgentTransitionOption],
) -> String {
    let named = match name {
        None => format!(
            "complete_state named no transition (that means \"{DEFAULT_TRANSITION}\"), which is not allowed here"
        ),
        Some(n) => format!("\"{n}\" is not a transition you can take here"),
    };
    let list: Vec<String> = transitions
        .iter()
        .map(|t| format!("- {}{}", t.name.as_str(), when_suffix(t)))
        .collect();
    format!(
        "Not recorded: {named}. Call complete_state again with `transition` set to exactly one of:\n{}",
        list.join("\n")
    )
}

/// The complete_state tool description, listing the allowed transitions when there are any.
pub fn complete_state_description(transitions: Option<&[AgentTransitionOption]>) -> String {
    let Some(transitions) = transitions.filter(|t| !t.is_empty()) else {
        return COMPLETE_STATE_BASE.to_string();
    };
    let list: Vec<String> = transitions
        .iter()
        .map(|t| {
            format!(
                "- {}{}{}",
                t.name.as_str(),
                when_suffix(t),
                if t.question {
                    " (a question: `reason` is the question for the human)"
                } else {
                    ""
                }
            )
        })
        .collect();
    format!(
        "{COMPLETE_STATE_BASE}\nSet `transition` to the move you take and `reason` to why. Allowed transitions:\n{}",
        list.join("\n")
    )
}

/// Claude's suggestions within PERMISSION_SUGGESTIONS_MAX / _MAX_BYTES, else None (dropped).
pub fn bounded_suggestions(v: Option<&Value>) -> Option<Vec<JsonObject>> {
    let items = v?.as_array()?;
    if items.is_empty() || items.len() > PERMISSION_SUGGESTIONS_MAX {
        return None;
    }
    if json_byte_length(v?) > PERMISSION_SUGGESTIONS_MAX_BYTES {
        return None;
    }
    items
        .iter()
        .map(|x| x.as_object().map(|o| JsonObject(o.clone())))
        .collect()
}

/// Questions UX: what `ask_user` received as `options` / `multi_select`, bounded: the options when
/// they are valid (labels trimmed, empty descriptions left out), else None. Never fails: a bad
/// option list is dropped and the question is still sent (like `bounded_suggestions`).
pub fn bounded_question_options(
    options: Option<&Value>,
    multi_select: Option<&Value>,
) -> Option<QuestionOptions> {
    let raw = options?.as_array()?;
    if raw.len() < ASK_USER_OPTIONS_MIN || raw.len() > ASK_USER_OPTIONS_MAX {
        return None;
    }
    let mut items = Vec::with_capacity(raw.len());
    let mut seen = HashSet::new();
    for o in raw {
        let o = o.as_object()?;
        let label = o.get("label")?.as_str()?.trim().to_string();
        let n = label.chars().count();
        if n == 0 || n > ASK_USER_OPTION_LABEL_MAX || !seen.insert(label.clone()) {
            return None;
        }
        let mut item = json!({ "label": label });
        if let Some(Value::String(d)) = o.get("description") {
            let d = d.trim();
            if d.chars().count() > ASK_USER_OPTION_DESCRIPTION_MAX {
                return None;
            }
            if !d.is_empty() {
                item["description"] = json!(d);
            }
        }
        items.push(item);
    }
    let multi = matches!(multi_select, Some(Value::Bool(true)));
    serde_json::from_value(json!({ "multi_select": multi, "items": items })).ok()
}

/// ADR-0011: whether `complete_state` naming `name` is refused with the corrective text. Only the
/// first unknown name is refused (`nudged` false); no list (old workflows, reviewers) accepts any.
pub fn refuse_transition(
    transitions: Option<&[AgentTransitionOption]>,
    name: Option<&str>,
    nudged: bool,
) -> bool {
    let Some(transitions) = transitions else {
        return false;
    };
    if transitions.is_empty() || nudged {
        return false;
    }
    let effective = name.unwrap_or(DEFAULT_TRANSITION);
    !transitions.iter().any(|t| t.name.as_str() == effective)
}

/// One rule of a permission reply's `updatedPermissions`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    pub tool_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_content: Option<String>,
}

/// `{type: 'addRules', rules, behavior: 'allow', destination: 'session'}`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PermissionUpdate {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub rules: Vec<PermissionRule>,
    pub behavior: &'static str,
    pub destination: &'static str,
}

/// The permission-prompt-tool reply Claude reads (the tool's text content, as JSON).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "behavior", rename_all = "lowercase")]
pub enum PermissionReply {
    Allow {
        #[serde(rename = "updatedInput")]
        updated_input: JsonObject,
        #[serde(rename = "updatedPermissions", skip_serializing_if = "Option::is_none")]
        updated_permissions: Option<Vec<PermissionUpdate>>,
    },
    Deny {
        message: String,
    },
}

/// `Bash(pnpm exec tsc -b)` → `{toolName: 'Bash', ruleContent: 'pnpm exec tsc -b'}`; `Read` →
/// `{toolName: 'Read'}` (the TS regex `^([^()]+)\(([\s\S]*)\)$`).
pub fn parse_permission_rule(rule: &str) -> PermissionRule {
    let whole = || PermissionRule {
        tool_name: rule.to_string(),
        rule_content: None,
    };
    let Some(open) = rule.find('(') else {
        return whole();
    };
    let name = &rule[..open];
    if name.is_empty() || name.contains(')') || !rule.ends_with(')') || rule.len() < open + 2 {
        return whole();
    }
    PermissionRule {
        tool_name: name.to_string(),
        rule_content: Some(rule[open + 1..rule.len() - 1].to_string()),
    }
}

/// JS `String.prototype.trim` (Unicode white space plus U+FEFF).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
}

/// JS `s.slice(0, max)`: the first `max` UTF-16 code units. A surrogate pair cut in half is
/// dropped (JS would keep a lone surrogate, which Rust strings can't hold).
pub(crate) fn js_slice_utf16(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

/// The reply for a human's decision on `input` (10-contracts §Permission prompts).
pub fn permission_reply(input: &JsonObject, d: &PermissionDecision) -> PermissionReply {
    if d.behavior == PermissionBehavior::Deny {
        let note = d
            .message
            .as_deref()
            .map(|m| js_slice_utf16(js_trim(m), PERMISSION_MESSAGE_MAX));
        return PermissionReply::Deny {
            message: match note {
                Some(n) if !n.is_empty() => {
                    format!("Permission denied by a human on the board: {n}")
                }
                _ => PERMISSION_DENIED_ON_BOARD.to_string(),
            },
        };
    }
    let updated_permissions = match (&d.scope, &d.rule) {
        (PermissionScope::Always, Some(rule)) => Some(vec![PermissionUpdate {
            kind: "addRules",
            rules: vec![parse_permission_rule(rule)],
            behavior: "allow",
            destination: "session",
        }]),
        _ => None,
    };
    PermissionReply::Allow {
        updated_input: input.clone(),
        updated_permissions,
    }
}

/// JS `new Date(t).toISOString()`: `YYYY-MM-DDTHH:MM:SS.mmmZ` (UTC, milliseconds). Times before
/// 1970 are clamped to the epoch.
pub fn iso_string(t: SystemTime) -> String {
    let ms = t
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let (secs, millis) = ((ms / 1000) as i64, (ms % 1000) as u32);
    let (days, sod) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

// ---- The server (MR-T08) ----

/// ADR-0011: what the agent named in complete_state (absent fields were not given).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CompleteStateMeta {
    pub transition: Option<String>,
    pub reason: Option<String>,
}

/// A held permission prompt, handed to the driver (the daemon sends it as `permission_request`).
#[derive(Clone, Debug, PartialEq)]
pub struct PermissionPrompt {
    /// Fresh uuid: the idempotency key of the request and its decision.
    pub request_id: String,
    pub tool: String,
    /// At most PERMISSION_INPUT_MAX_BYTES of JSON (larger ones are denied before this).
    pub input: JsonObject,
    /// Claude's `permission_suggestions`; None when absent or over their bounds.
    pub suggestions: Option<Vec<JsonObject>>,
    pub tool_use_id: Option<String>,
    /// ISO time the call is denied if nobody answers.
    pub expires_at: String,
}

pub type CompleteStateHandler = Arc<dyn Fn(Map<String, Value>, CompleteStateMeta) + Send + Sync>;
/// The question and its bounded options (None when absent or invalid).
/// Also the agent's proposed repo checks, validated (None when absent).
pub type AskUserHandler = Arc<dyn Fn(String, Option<QuestionOptions>, Option<Value>) + Send + Sync>;
/// 06 §Attachments: what `attach_file` was called with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachFileRequest {
    pub path: String,
    pub caption: Option<String>,
}
/// Uploads the file: Ok(text for the agent) or Err(why it wasn't attached).
pub type AttachFileHandler = Arc<
    dyn Fn(
            AttachFileRequest,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;
/// ADR-0038: publishes a page: Ok(text for the agent) or Err(why it wasn't published).
pub type PublishPageHandler = Arc<
    dyn Fn(
            crate::attachments::pages::PublishPageRequest,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;
/// ADR-0047: saves a memory: Ok(text for the agent) or Err(why it wasn't saved).
pub type SaveMemoryHandler = Arc<
    dyn Fn(
            crate::attachments::memory::SaveMemoryRequest,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;
/// R4: what `run_gate` was called with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunGateRequest {
    pub transition: String,
}
/// 10-contracts §Set branch: what `set_branch` was called with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SetBranchRequest {
    pub name: String,
}
/// Renames the branch: Ok(text for the agent) or Err(why it wasn't renamed).
pub type SetBranchHandler = Arc<
    dyn Fn(
            SetBranchRequest,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;
/// Runs the checks: Ok(the outcome text for the agent, pass or fail) or Err(why nothing ran).
pub type RunGateHandler = Arc<
    dyn Fn(
            RunGateRequest,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;
/// Err = the prompt could not be forwarded (the TS handler threw): the call is denied at once.
pub type PermissionHandler = Arc<dyn Fn(PermissionPrompt) -> Result<(), String> + Send + Sync>;

/// What a registration reports to its driver. Handlers are called with no lock held and must not
/// block.
#[derive(Clone)]
pub struct OutcomeHandlers {
    pub on_complete_state: CompleteStateHandler,
    pub on_ask_user: AskUserHandler,
    /// ADR-0023: a permission prompt is now held. None → every prompt is denied at once
    /// (PERMISSION_NO_HANDLER).
    pub on_permission_request: Option<PermissionHandler>,
    /// 06 §Attachments: uploads an `attach_file`. None → the tool isn't listed.
    pub on_attach_file: Option<AttachFileHandler>,
    /// ADR-0038: publishes a `publish_page`. None → the tool isn't listed.
    pub on_publish_page: Option<PublishPageHandler>,
    /// ADR-0047: saves a `save_memory`. None → the tool isn't listed.
    pub on_save_memory: Option<SaveMemoryHandler>,
    /// R4: runs a `run_gate`. None (or no transition with checks) → the tool isn't listed.
    pub on_run_gate: Option<RunGateHandler>,
    /// 10-contracts §Set branch: renames the session branch. None → the tool isn't listed.
    pub on_set_branch: Option<SetBranchHandler>,
}

/// `register` options.
#[derive(Clone, Debug, Default)]
pub struct OutcomeRegisterOptions {
    pub verdict_only: bool,
    /// ADR-0011 `start_session.transitions`; None or empty = any name passes.
    pub transitions: Option<Vec<AgentTransitionOption>>,
}

/// `start_outcome_server` options.
#[derive(Clone, Debug, Default)]
pub struct OutcomeServerOptions {
    /// Default 0 (an ephemeral port).
    pub port: Option<u16>,
    /// ADR-0023: deny a held permission prompt after this long. Default
    /// DEFAULT_PERMISSION_TIMEOUT_MS.
    pub permission_timeout: Option<Duration>,
}

/// How many decided request ids a registration remembers (for the `duplicate` ack).
const DECIDED_MAX: usize = 1_000;
/// close(): how long the deny replies of held calls get to flush before the sockets close.
const CLOSE_FLUSH: Duration = Duration::from_millis(200);
/// close(): how long in-flight requests get after that before the listener task is aborted.
const CLOSE_GRACE: Duration = Duration::from_secs(2);

struct Held {
    input: JsonObject,
    tx: oneshot::Sender<PermissionReply>,
}

struct Entry {
    verdict_only: bool,
    handlers: OutcomeHandlers,
    question_pending: bool,
    completed: bool,
    transitions: Option<Vec<AgentTransitionOption>>,
    /// The one corrective nudge for an unknown transition was given.
    nudged: bool,
    /// ADR-0023: permission prompts held open, by request id.
    held: HashMap<String, Held>,
    /// Request ids a human decision resolved (oldest first, capped at DECIDED_MAX).
    decided_order: VecDeque<String>,
    decided: HashSet<String>,
    /// Unregistered: a new prompt is denied at once.
    closed: bool,
    /// R4: a run_gate is running (one at a time).
    gate_running: bool,
}

type SharedEntry = Arc<Mutex<Entry>>;

fn lock(e: &SharedEntry) -> MutexGuard<'_, Entry> {
    e.lock().unwrap_or_else(|p| p.into_inner())
}

fn deny(message: impl Into<String>) -> PermissionReply {
    PermissionReply::Deny {
        message: message.into(),
    }
}

/// Settle a held prompt (under the entry lock). False when it isn't held.
fn settle_held(entry: &mut Entry, request_id: &str, reply: PermissionReply) -> bool {
    match entry.held.remove(request_id) {
        Some(h) => {
            let _ = h.tx.send(reply);
            true
        }
        None => false,
    }
}

fn deny_all(entry: &mut Entry, message: &str) -> usize {
    let ids: Vec<String> = entry.held.keys().cloned().collect();
    for id in &ids {
        settle_held(entry, id, deny(message));
    }
    ids.len()
}

/// The MCP handler of one registration (a fresh clone serves each request).
#[derive(Clone)]
struct Outcome {
    entry: SharedEntry,
    timeout: Duration,
}

fn text(t: impl Into<String>) -> CallToolResult {
    CallToolResult::success(vec![ContentBlock::text(t)])
}

fn invalid(why: impl std::fmt::Display) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(format!(
        "Input validation error: {why}"
    ))])
}

fn always_load() -> MetaObject {
    let mut m = Map::new();
    m.insert("anthropic/alwaysLoad".into(), Value::Bool(true));
    MetaObject(m)
}

fn schema(v: Value) -> Arc<Map<String, Value>> {
    match v {
        Value::Object(m) => Arc::new(m),
        _ => Arc::new(Map::new()),
    }
}

/// `COMPLETE_STATE_INPUT_SHAPE`, from the emitted zod schema (MR-T03), minus `$schema`.
fn complete_state_schema() -> Arc<Map<String, Value>> {
    let mut v: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/shared/protocol-json/schemas/CompleteStateInput.json"
    )))
    .unwrap_or_else(|_| json!({"type": "object"}));
    if let Some(o) = v.as_object_mut() {
        o.remove("$schema");
    }
    schema(v)
}

/// JS `s.length` (UTF-16 code units), what zod's min/max count.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// An optional string argument with zod's `.min(min).max(max)`.
fn opt_string(
    args: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<Option<String>, String> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(s)) if (min..=max).contains(&js_len(s)) => Ok(Some(s.clone())),
        Some(Value::String(_)) => Err(format!("{key}: must be {min}..={max} characters")),
        Some(_) => Err(format!("{key}: expected string")),
    }
}

impl Outcome {
    fn complete_state(&self, args: &Map<String, Value>) -> CallToolResult {
        let result = match args.get("result") {
            Some(Value::Object(r)) => r.clone(),
            _ => return invalid("result: expected object"),
        };
        let transition = match opt_string(args, "transition", 1, TRANSITION_NAME_MAX) {
            Ok(t) => t,
            Err(e) => return invalid(e),
        };
        let reason = match opt_string(args, "reason", 0, TRANSITION_REASON_MAX) {
            Ok(r) => r,
            Err(e) => return invalid(e),
        };
        let handler = {
            let mut e = lock(&self.entry);
            if e.question_pending {
                return text(COMPLETE_STATE_PENDING_QUESTION);
            }
            if e.completed {
                return text(COMPLETE_STATE_DUPLICATE);
            }
            if refuse_transition(e.transitions.as_deref(), transition.as_deref(), e.nudged) {
                e.nudged = true;
                return text(unknown_transition_text(
                    transition.as_deref(),
                    e.transitions.as_deref().unwrap_or(&[]),
                ));
            }
            e.completed = true;
            e.handlers.on_complete_state.clone()
        };
        handler(result, CompleteStateMeta { transition, reason });
        text(COMPLETE_STATE_RETURN)
    }

    fn ask_user(&self, args: &Map<String, Value>) -> CallToolResult {
        let question = match args.get("question") {
            Some(Value::String(q)) if !q.is_empty() => q.clone(),
            _ => return invalid("question: expected a non-empty string"),
        };
        let options = bounded_question_options(args.get("options"), args.get("multi_select"));
        let handler = {
            let e = lock(&self.entry);
            if e.completed {
                return text(ASK_USER_AFTER_COMPLETE);
            }
            if e.question_pending {
                return text(ASK_USER_PENDING_QUESTION);
            }
            e.handlers.on_ask_user.clone()
        };
        // Refused, not asked: the agent fixes the proposal (or asks without it) and calls again.
        let proposed = match args.get("proposed_checks") {
            None | Some(Value::Null) => None,
            Some(v) => match validate_proposed_checks(v) {
                Ok(v) => Some(v),
                Err(why) => {
                    return text(format!(
                        "Not asked: proposed_checks is invalid ({why}). Fix it, or ask without it."
                    ));
                }
            },
        };
        {
            let mut e = lock(&self.entry);
            if e.completed {
                return text(ASK_USER_AFTER_COMPLETE);
            }
            if e.question_pending {
                return text(ASK_USER_PENDING_QUESTION);
            }
            e.question_pending = true;
        }
        handler(question, options, proposed);
        text(ASK_USER_RETURN)
    }

    async fn attach_file(&self, args: &Map<String, Value>) -> CallToolResult {
        let path = match args.get("path") {
            Some(Value::String(p)) if !p.trim().is_empty() => p.trim().to_string(),
            _ => return invalid("path: expected a non-empty string"),
        };
        let caption = match args.get("caption") {
            None | Some(Value::Null) => None,
            Some(Value::String(c)) => Some(c.clone()),
            Some(_) => return invalid("caption: expected string"),
        };
        let handler = {
            let e = lock(&self.entry);
            if e.completed {
                return text(ATTACH_FILE_AFTER_COMPLETE);
            }
            match e.handlers.on_attach_file.clone() {
                Some(h) => h,
                None => {
                    return CallToolResult::error(vec![ContentBlock::text(
                        "Not attached: this conductor daemon can't attach files.",
                    )]);
                }
            }
        };
        match handler(AttachFileRequest { path, caption }).await {
            Ok(t) => text(t),
            Err(why) => {
                CallToolResult::error(vec![ContentBlock::text(format!("Not attached: {why}"))])
            }
        }
    }

    async fn publish_page(&self, args: &Map<String, Value>) -> CallToolResult {
        let title = match args.get("title") {
            Some(Value::String(t)) => t.clone(),
            _ => return invalid("title: expected a string"),
        };
        let html = match args.get("html") {
            Some(Value::String(h)) => h.clone(),
            _ => return invalid("html: expected a string"),
        };
        let ttl_days = match args.get("ttl_days") {
            None | Some(Value::Null) => None,
            Some(Value::Number(n)) => match n.as_u64().and_then(|d| u32::try_from(d).ok()) {
                Some(d) => Some(d),
                None => return invalid("ttl_days: expected a whole number of days"),
            },
            Some(_) => return invalid("ttl_days: expected a number"),
        };
        let share = match args.get("share") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => return invalid("share: expected a boolean"),
        };
        let req = crate::attachments::pages::PublishPageRequest {
            title,
            html,
            ttl_days,
            share,
        };
        if let Err(why) = crate::attachments::pages::check(&req) {
            return invalid(why);
        }
        let handler = {
            let e = lock(&self.entry);
            if e.completed {
                return text(PUBLISH_PAGE_AFTER_COMPLETE);
            }
            match e.handlers.on_publish_page.clone() {
                Some(h) => h,
                None => {
                    return CallToolResult::error(vec![ContentBlock::text(
                        "Not published: this step can't publish pages.",
                    )]);
                }
            }
        };
        match handler(req).await {
            Ok(t) => text(t),
            Err(why) => {
                CallToolResult::error(vec![ContentBlock::text(format!("Not published: {why}"))])
            }
        }
    }

    async fn save_memory(&self, args: &Map<String, Value>) -> CallToolResult {
        let field = |k: &str| match args.get(k) {
            Some(Value::String(v)) => Ok(v.clone()),
            _ => Err(invalid(format!("{k}: expected a string"))),
        };
        let req = match (field("name"), field("description"), field("body")) {
            (Ok(name), Ok(description), Ok(body)) => {
                crate::attachments::memory::SaveMemoryRequest {
                    name,
                    description,
                    body,
                }
            }
            (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => return e,
        };
        if let Err(why) = crate::attachments::memory::check(&req) {
            return invalid(why);
        }
        let handler = {
            let e = lock(&self.entry);
            if e.completed {
                return text(SAVE_MEMORY_AFTER_COMPLETE);
            }
            match e.handlers.on_save_memory.clone() {
                Some(h) => h,
                None => {
                    return CallToolResult::error(vec![ContentBlock::text(
                        "Not saved: this step can't save memories.",
                    )]);
                }
            }
        };
        match handler(req).await {
            Ok(t) => text(t),
            Err(why) => {
                CallToolResult::error(vec![ContentBlock::text(format!("Not saved: {why}"))])
            }
        }
    }

    async fn run_gate(&self, args: &Map<String, Value>) -> CallToolResult {
        let transition = match args.get("transition") {
            Some(Value::String(t)) if (1..=TRANSITION_NAME_MAX).contains(&js_len(t.trim())) => {
                t.trim().to_string()
            }
            _ => {
                return invalid(format!(
                    "transition: expected the name of a transition (1..={TRANSITION_NAME_MAX} characters)"
                ));
            }
        };
        let handler = {
            let mut e = lock(&self.entry);
            if e.completed {
                return text(RUN_GATE_AFTER_COMPLETE);
            }
            if e.gate_running {
                return text(RUN_GATE_ALREADY_RUNNING);
            }
            let Some(h) = e.handlers.on_run_gate.clone() else {
                return CallToolResult::error(vec![ContentBlock::text(
                    "Not run: this conductor daemon can't run gates for you.",
                )]);
            };
            e.gate_running = true;
            h
        };
        /// Clears `gate_running` however the call ends (a dropped request included).
        struct Running(SharedEntry);
        impl Drop for Running {
            fn drop(&mut self) {
                lock(&self.0).gate_running = false;
            }
        }
        let _running = Running(self.entry.clone());
        match handler(RunGateRequest { transition }).await {
            Ok(t) => text(t),
            Err(why) => CallToolResult::error(vec![ContentBlock::text(format!("Not run: {why}"))]),
        }
    }

    async fn set_branch(&self, args: &Map<String, Value>) -> CallToolResult {
        let name = match args.get("name") {
            Some(Value::String(n)) if (1..=BRANCH_NAME_MAX).contains(&n.trim().len()) => {
                n.trim().to_string()
            }
            _ => {
                return invalid(format!(
                    "name: expected a branch name (1..={BRANCH_NAME_MAX} characters)"
                ));
            }
        };
        let handler = {
            let e = lock(&self.entry);
            if e.completed {
                return text(SET_BRANCH_AFTER_COMPLETE);
            }
            match e.handlers.on_set_branch.clone() {
                Some(h) => h,
                None => {
                    return CallToolResult::error(vec![ContentBlock::text(
                        "Not renamed: this step can't rename its branch.",
                    )]);
                }
            }
        };
        match handler(SetBranchRequest { name }).await {
            Ok(t) => text(t),
            Err(why) => {
                CallToolResult::error(vec![ContentBlock::text(format!("Not renamed: {why}"))])
            }
        }
    }

    async fn permission(&self, args: &Map<String, Value>) -> CallToolResult {
        let tool = match args.get("tool_name") {
            Some(Value::String(t)) if !t.is_empty() => t.clone(),
            _ => return invalid("tool_name: expected a non-empty string"),
        };
        let input = match args.get("input") {
            Some(Value::Object(i)) => JsonObject(i.clone()),
            _ => return invalid("input: expected object"),
        };
        let tool_use_id = match args.get("tool_use_id") {
            None => None,
            Some(Value::String(t)) => Some(t.clone()),
            Some(_) => return invalid("tool_use_id: expected string"),
        };
        let suggestions_arg = match args.get("permission_suggestions") {
            None => None,
            Some(v @ Value::Array(_)) => Some(v),
            Some(_) => return invalid("permission_suggestions: expected array"),
        };
        let reply = self.hold(tool, input, tool_use_id, suggestions_arg).await;
        text(serde_json::to_string(&reply).unwrap_or_default())
    }

    /// Hold the call until a decision, a deny, the timeout or shutdown.
    async fn hold(
        &self,
        tool: String,
        input: JsonObject,
        tool_use_id: Option<String>,
        suggestions: Option<&Value>,
    ) -> PermissionReply {
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        let (handler, prompt) = {
            let mut e = lock(&self.entry);
            let Some(handler) = e.handlers.on_permission_request.clone() else {
                return deny(PERMISSION_NO_HANDLER);
            };
            if e.closed {
                return deny(PERMISSION_SESSION_ENDED);
            }
            if js_len(&tool) > PERMISSION_TOOL_MAX {
                return deny(permission_tool_name_too_long());
            }
            // U-101: over the bound the daemon denies the call itself and sends nothing.
            let bytes = json_byte_length(&Value::Object(input.0.clone()));
            if bytes > PERMISSION_INPUT_MAX_BYTES {
                return deny(permission_too_large_text(bytes));
            }
            let prompt = PermissionPrompt {
                request_id: request_id.clone(),
                tool,
                input: input.clone(),
                suggestions: bounded_suggestions(suggestions),
                tool_use_id: tool_use_id.filter(|t| (1..=200).contains(&js_len(t))),
                expires_at: iso_string(SystemTime::now() + self.timeout),
            };
            e.held.insert(request_id.clone(), Held { input, tx });
            (handler, prompt)
        };
        if handler(prompt).is_err() {
            // The request could not be forwarded: never strand the agent.
            settle_held(
                &mut lock(&self.entry),
                &request_id,
                deny(PERMISSION_NO_HANDLER),
            );
        }
        let mut rx = rx;
        match tokio::time::timeout(self.timeout, &mut rx).await {
            Ok(reply) => reply.unwrap_or_else(|_| deny(PERMISSION_SESSION_ENDED)),
            Err(_) => {
                // Whoever removes the prompt wins: a decision that got in first is honoured.
                let removed = lock(&self.entry).held.remove(&request_id).is_some();
                if removed {
                    deny(permission_timeout_text(self.timeout))
                } else {
                    rx.try_recv()
                        .unwrap_or_else(|_| deny(permission_timeout_text(self.timeout)))
                }
            }
        }
    }
}

impl ServerHandler for Outcome {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(OUTCOME_SERVER_NAME, "0.0.0"))
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let (description, can_attach, can_publish, can_remember, can_rename, gate) = {
            let e = lock(&self.entry);
            let checked = checked_transitions(e.transitions.as_deref());
            (
                complete_state_description(e.transitions.as_deref()),
                e.handlers.on_attach_file.is_some(),
                e.handlers.on_publish_page.is_some(),
                e.handlers.on_save_memory.is_some(),
                e.handlers.on_set_branch.is_some(),
                (e.handlers.on_run_gate.is_some() && !checked.is_empty()).then(|| {
                    (
                        run_gate_description(&checked),
                        checked.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
                    )
                }),
            )
        };
        let mut tools = vec![
            Tool::new("complete_state", description, complete_state_schema())
                .with_meta(always_load()),
            Tool::new(
                "ask_user",
                ask_user_description(),
                schema(json!({
                    "type": "object",
                    "properties": {
                        "question": {
                            "type": "string", "minLength": 1,
                            "description": "One clear question for the human"
                        },
                        "options": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "label": {"type": "string", "description": format!("The choice, at most {ASK_USER_OPTION_LABEL_MAX} characters; the answer you get")},
                                    "description": {"type": "string", "description": format!("What it means, at most {ASK_USER_OPTION_DESCRIPTION_MAX} characters")},
                                },
                                "required": ["label"],
                            },
                            "description": format!("Optional: {ASK_USER_OPTIONS_MIN}-{ASK_USER_OPTIONS_MAX} choices shown as buttons, the recommended one first"),
                        },
                        "multi_select": {"type": "boolean", "description": "The human may choose several options"},
                        "proposed_checks": {
                            "type": "object",
                            "properties": {
                                "title": {"type": "string"},
                                "rationale": {"type": "string"},
                                "checks": {
                                    "type": ["object", "null"],
                                    "properties": {
                                        "setup": {"type": "string"},
                                        "checks": {
                                            "type": "array",
                                            "items": {
                                                "type": "object",
                                                "properties": {
                                                    "name": {"type": "string"},
                                                    "cmd": {"type": "string"},
                                                    "timeout": {"type": "string"},
                                                },
                                                "required": ["name", "cmd"],
                                            },
                                        },
                                    },
                                    "required": ["checks"],
                                },
                            },
                            "required": ["title", "rationale", "checks"],
                            "description": PROPOSED_CHECKS_DESCRIPTION,
                        },
                    },
                    "required": ["question"],
                })),
            )
            .with_meta(always_load()),
            // ADR-0023: Claude's --permission-prompt-tool. Not always-loaded: the model never
            // calls it.
            Tool::new(
                "permission",
                PERMISSION_DESCRIPTION,
                schema(json!({
                    "type": "object",
                    "properties": {
                        "tool_name": {"type": "string", "minLength": 1, "description": "The tool Claude wants to run"},
                        "input": {"type": "object", "propertyNames": {"type": "string"}, "additionalProperties": {}, "description": "The input it wants to run it with"},
                        "tool_use_id": {"type": "string"},
                        "permission_suggestions": {"type": "array", "items": {}},
                    },
                    "required": ["tool_name", "input"],
                })),
            ),
        ];
        if can_attach {
            tools.push(
                Tool::new(
                    "attach_file",
                    ATTACH_FILE_DESCRIPTION,
                    schema(json!({
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "minLength": 1, "description": "The file's absolute path"},
                            "caption": {"type": "string", "maxLength": conductor_protocol::ATTACHMENT_CAPTION_MAX, "description": "What it shows, e.g. \"After: the control deletes\""},
                        },
                        "required": ["path"],
                    })),
                )
                .with_meta(always_load()),
            );
        }
        if can_publish {
            tools.push(
                Tool::new(
                    "publish_page",
                    PUBLISH_PAGE_DESCRIPTION,
                    schema(json!({
                        "type": "object",
                        "properties": {
                            "title": {"type": "string", "minLength": 1, "maxLength": conductor_protocol::PAGE_TITLE_MAX, "description": "What the page shows, e.g. \"Mockup: the new filter bar\""},
                            "html": {"type": "string", "minLength": 1, "description": "One self-contained HTML document (inline CSS/JS, data: images)"},
                            "ttl_days": {"type": "integer", "minimum": 1, "maximum": conductor_protocol::PAGE_TTL_MAX_DAYS, "description": "Days until it expires (default 7)"},
                            "share": {"type": "boolean", "description": "Also return a link that opens without signing in (default false)"},
                        },
                        "required": ["title", "html"],
                    })),
                )
                .with_meta(always_load()),
            );
        }
        if can_remember {
            tools.push(
                Tool::new(
                    "save_memory",
                    SAVE_MEMORY_DESCRIPTION,
                    schema(json!({
                        "type": "object",
                        "properties": {
                            "name": {"type": "string", "minLength": 1, "maxLength": conductor_protocol::MEMORY_NAME_MAX, "pattern": "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$", "description": "A stable slug, e.g. \"local-feature-flags\"; the same name replaces the memory"},
                            "description": {"type": "string", "minLength": 1, "maxLength": conductor_protocol::MEMORY_DESCRIPTION_MAX, "description": "One line: what it is about"},
                            "body": {"type": "string", "minLength": 1, "description": "What to remember, in Markdown (at most 8 KB)"},
                        },
                        "required": ["name", "description", "body"],
                    })),
                )
                .with_meta(always_load()),
            );
        }
        if can_rename {
            tools.push(
                Tool::new(
                    "set_branch",
                    SET_BRANCH_DESCRIPTION,
                    schema(json!({
                        "type": "object",
                        "properties": {
                            "name": {"type": "string", "minLength": 1, "maxLength": BRANCH_NAME_MAX, "description": "The branch name the ticket or the human asked for, exactly as given"},
                        },
                        "required": ["name"],
                    })),
                )
                .with_meta(always_load()),
            );
        }
        if let Some((description, names)) = gate {
            tools.push(
                Tool::new(
                    "run_gate",
                    description,
                    schema(json!({
                        "type": "object",
                        "properties": {
                            "transition": {
                                "type": "string", "minLength": 1, "maxLength": TRANSITION_NAME_MAX,
                                "description": format!("The transition you intend to take: one of {}", names.join(", ")),
                            },
                        },
                        "required": ["transition"],
                    })),
                )
                .with_meta(always_load()),
            );
        }
        if lock(&self.entry).verdict_only {
            tools.retain(|t| t.name == "complete_state");
        }
        Ok(ListToolsResult::with_all_items(tools))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        if lock(&self.entry).verdict_only && request.name != "complete_state" {
            return Err(ErrorData::invalid_params(
                "reviewers may only call complete_state",
                None,
            ));
        }
        let args = request.arguments.unwrap_or_default();
        let result = match request.name.as_ref() {
            "complete_state" => self.complete_state(&args),
            "ask_user" => self.ask_user(&args),
            "permission" => self.permission(&args).await,
            "attach_file" => self.attach_file(&args).await,
            "publish_page" => self.publish_page(&args).await,
            "save_memory" => self.save_memory(&args).await,
            "run_gate" => self.run_gate(&args).await,
            "set_branch" => self.set_branch(&args).await,
            other => {
                return Err(ErrorData::invalid_params(
                    Cow::Owned(format!("Tool {other} not found")),
                    None,
                ));
            }
        };
        Ok(result.into())
    }
}

type Svc = StreamableHttpService<Outcome, NeverSessionManager>;

#[derive(Clone)]
struct Live {
    entry: SharedEntry,
    svc: Svc,
}

type Registry = Arc<Mutex<HashMap<String, Live>>>;

fn registry_lock(r: &Registry) -> MutexGuard<'_, HashMap<String, Live>> {
    r.lock().unwrap_or_else(|p| p.into_inner())
}

fn is_token(t: &str) -> bool {
    t.len() == 32 && t.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

async fn route(
    State(reg): State<Registry>,
    Path(token): Path<String>,
    req: Request<Body>,
) -> Response {
    let live = is_token(&token)
        .then(|| registry_lock(&reg).get(&token).cloned())
        .flatten();
    match live {
        None => http::StatusCode::NOT_FOUND.into_response(),
        // rmcp checks the Host header (403: DNS rebinding) and refuses GET/DELETE (405).
        Some(live) => match live.svc.oneshot(req).await {
            Ok(r) => r.into_response(),
            Err(never) => match never {},
        },
    }
}

/// A session's registration on the outcome server.
#[derive(Clone)]
pub struct OutcomeRegistration {
    token: String,
    url: String,
    mcp_config: String,
    entry: SharedEntry,
    registry: Registry,
}

impl std::fmt::Debug for OutcomeRegistration {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutcomeRegistration")
            .field("url", &self.url)
            .finish()
    }
}

impl OutcomeRegistration {
    /// 32 lowercase hex chars (128 bits).
    pub fn token(&self) -> &str {
        &self.token
    }
    /// `http://127.0.0.1:<port>/mcp/<token>`
    pub fn url(&self) -> &str {
        &self.url
    }
    /// The `--mcp-config` JSON for this session.
    pub fn mcp_config(&self) -> &str {
        &self.mcp_config
    }
    pub fn question_pending(&self) -> bool {
        lock(&self.entry).question_pending
    }
    pub fn completed(&self) -> bool {
        lock(&self.entry).completed
    }
    /// The pending question was answered (the answer is being delivered as a user message).
    pub fn answered(&self) {
        lock(&self.entry).question_pending = false;
    }
    /// Number of held permission prompts.
    pub fn pending_permissions(&self) -> usize {
        lock(&self.entry).held.len()
    }
    /// A human's decision for a held prompt. Resolves it at most once: `Duplicate` when a decision
    /// already resolved it, `Unknown` when it isn't held (timed out, denied, never existed).
    pub fn resolve_permission(
        &self,
        request_id: &str,
        decision: &PermissionDecision,
    ) -> PermissionResolution {
        let mut e = lock(&self.entry);
        let Some(input) = e.held.get(request_id).map(|h| h.input.clone()) else {
            return if e.decided.contains(request_id) {
                PermissionResolution::Duplicate
            } else {
                PermissionResolution::Unknown
            };
        };
        e.decided.insert(request_id.to_string());
        e.decided_order.push_back(request_id.to_string());
        if e.decided_order.len() > DECIDED_MAX
            && let Some(oldest) = e.decided_order.pop_front()
        {
            e.decided.remove(&oldest);
        }
        settle_held(&mut e, request_id, permission_reply(&input, decision));
        PermissionResolution::Resolved
    }
    /// Deny a held prompt with `message` (e.g. an old server's protocol_error). False if not held.
    pub fn deny_permission(&self, request_id: &str, message: &str) -> bool {
        settle_held(&mut lock(&self.entry), request_id, deny(message))
    }
    /// Drop the token: later calls on it get 404, held prompts are denied. Idempotent.
    pub fn unregister(&self) {
        registry_lock(&self.registry).remove(&self.token);
        let mut e = lock(&self.entry);
        e.closed = true;
        deny_all(&mut e, PERMISSION_SESSION_ENDED);
    }
}

/// The daemon's outcome server (one per daemon).
pub struct OutcomeServer {
    port: u16,
    timeout: Duration,
    registry: Registry,
    shutdown: Arc<tokio::sync::Notify>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl OutcomeServer {
    pub fn host(&self) -> &'static str {
        "127.0.0.1"
    }
    pub fn port(&self) -> u16 {
        self.port
    }
    /// Number of live tokens (for tests / diagnostics).
    pub fn size(&self) -> usize {
        registry_lock(&self.registry).len()
    }

    pub fn register(
        &self,
        handlers: OutcomeHandlers,
        opts: OutcomeRegisterOptions,
    ) -> OutcomeRegistration {
        let token = hex::encode(rand::random::<[u8; 16]>());
        let entry: SharedEntry = Arc::new(Mutex::new(Entry {
            handlers,
            question_pending: false,
            completed: false,
            verdict_only: opts.verdict_only,
            transitions: opts.transitions,
            nudged: false,
            held: HashMap::new(),
            decided_order: VecDeque::new(),
            decided: HashSet::new(),
            closed: false,
            gate_running: false,
        }));
        let config = StreamableHttpServerConfig::default()
            // Stateless + JSON replies, as the TS server (`enableJsonResponse`, no session id).
            .with_legacy_session_mode(false)
            .with_json_response(true)
            // DNS-rebinding guard: only loopback Host headers (the token already makes the path
            // unguessable).
            .with_allowed_hosts([
                format!("127.0.0.1:{}", self.port),
                format!("localhost:{}", self.port),
            ]);
        let outcome = Outcome {
            entry: entry.clone(),
            timeout: self.timeout,
        };
        let svc = StreamableHttpService::new(
            move || Ok(outcome.clone()),
            Arc::new(NeverSessionManager::default()),
            config,
        );
        registry_lock(&self.registry).insert(
            token.clone(),
            Live {
                entry: entry.clone(),
                svc,
            },
        );
        let url = format!("http://127.0.0.1:{}/mcp/{token}", self.port);
        let mcp_config =
            json!({"mcpServers": {OUTCOME_SERVER_NAME: {"type": "http", "url": url}}}).to_string();
        OutcomeRegistration {
            token,
            url,
            mcp_config,
            entry,
            registry: self.registry.clone(),
        }
    }

    /// Deny every held call (PERMISSION_SHUTDOWN), let the replies flush, then stop listening.
    pub async fn close(&self) {
        let entries: Vec<SharedEntry> = registry_lock(&self.registry)
            .drain()
            .map(|(_, l)| l.entry)
            .collect();
        let mut denied = 0;
        for e in &entries {
            let mut e = lock(e);
            e.closed = true;
            denied += deny_all(&mut e, PERMISSION_SHUTDOWN);
        }
        if denied > 0 {
            tokio::time::sleep(CLOSE_FLUSH).await;
        }
        self.shutdown.notify_one();
        let task = self.task.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(mut task) = task
            && tokio::time::timeout(CLOSE_GRACE, &mut task).await.is_err()
        {
            task.abort();
        }
    }
}

/// Start the outcome server on 127.0.0.1 (`opts.port`, default ephemeral).
pub async fn start_outcome_server(opts: OutcomeServerOptions) -> std::io::Result<OutcomeServer> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", opts.port.unwrap_or(0))).await?;
    let port = listener.local_addr()?.port();
    let registry: Registry = Arc::default();
    let app = Router::new()
        .route("/mcp/{token}", any(route))
        .fallback(|| async { http::StatusCode::NOT_FOUND })
        .with_state(registry.clone());
    let shutdown = Arc::new(tokio::sync::Notify::new());
    let signal = shutdown.clone();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move { signal.notified().await })
            .await;
    });
    Ok(OutcomeServer {
        port,
        timeout: opts
            .permission_timeout
            .unwrap_or(Duration::from_millis(DEFAULT_PERMISSION_TIMEOUT_MS)),
        registry,
        shutdown,
        task: Mutex::new(Some(task)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn transitions(names: &[&str]) -> Vec<AgentTransitionOption> {
        names
            .iter()
            .map(|n| {
                serde_json::from_value(
                    serde_json::json!({"name": n, "when": null, "question": false}),
                )
                .unwrap()
            })
            .collect()
    }

    #[test]
    fn parses_exact_rules_into_tool_name_rule_content() {
        let r = |t: &str, c: Option<&str>| PermissionRule {
            tool_name: t.into(),
            rule_content: c.map(String::from),
        };
        assert_eq!(
            parse_permission_rule("Bash(git status)"),
            r("Bash", Some("git status"))
        );
        assert_eq!(
            parse_permission_rule("Bash(echo (a))"),
            r("Bash", Some("echo (a)"))
        );
        assert_eq!(parse_permission_rule("WebFetch"), r("WebFetch", None));
        assert_eq!(parse_permission_rule("(x)"), r("(x)", None));
        assert_eq!(parse_permission_rule("Bash(x"), r("Bash(x", None));
        assert_eq!(parse_permission_rule("Bash()"), r("Bash", Some("")));
    }

    #[test]
    fn refuse_transition_refuses_an_unknown_name_once_and_never_without_a_list() {
        let t = transitions(&["plan_ready", "done"]);
        assert!(!refuse_transition(None, Some("x"), false));
        assert!(!refuse_transition(Some(&[]), Some("x"), false));
        assert!(refuse_transition(Some(&t), Some("x"), false));
        assert!(!refuse_transition(Some(&t), Some("x"), true));
        assert!(!refuse_transition(Some(&t), Some("plan_ready"), false));
        assert!(!refuse_transition(Some(&t), None, false));
        let no_done = transitions(&["plan_ready"]);
        assert!(refuse_transition(Some(&no_done), None, false));
    }

    #[test]
    fn permission_reply_serialises_as_claude_reads_it() {
        let input: JsonObject =
            serde_json::from_value(serde_json::json!({"command": "ls"})).unwrap();
        let allow_always = PermissionDecision {
            behavior: PermissionBehavior::Allow,
            scope: PermissionScope::Always,
            message: None,
            rule: Some("Bash(ls)".into()),
        };
        assert_eq!(
            serde_json::to_value(permission_reply(&input, &allow_always)).unwrap(),
            serde_json::json!({
                "behavior": "allow",
                "updatedInput": {"command": "ls"},
                "updatedPermissions": [{
                    "type": "addRules",
                    "rules": [{"toolName": "Bash", "ruleContent": "ls"}],
                    "behavior": "allow",
                    "destination": "session"
                }]
            })
        );
        let allow_once = PermissionDecision {
            scope: PermissionScope::Once,
            ..allow_always.clone()
        };
        assert_eq!(
            serde_json::to_value(permission_reply(&input, &allow_once)).unwrap(),
            serde_json::json!({"behavior": "allow", "updatedInput": {"command": "ls"}})
        );
        let deny = |m: Option<&str>| PermissionDecision {
            behavior: PermissionBehavior::Deny,
            scope: PermissionScope::Once,
            message: m.map(String::from),
            rule: None,
        };
        assert_eq!(
            serde_json::to_value(permission_reply(&input, &deny(Some("  not now \n")))).unwrap(),
            serde_json::json!({"behavior": "deny", "message": "Permission denied by a human on the board: not now"})
        );
        for m in [None, Some("   ")] {
            assert_eq!(
                permission_reply(&input, &deny(m)),
                PermissionReply::Deny {
                    message: PERMISSION_DENIED_ON_BOARD.into()
                }
            );
        }
        let long = "é".repeat(PERMISSION_MESSAGE_MAX + 5);
        let PermissionReply::Deny { message } = permission_reply(&input, &deny(Some(&long))) else {
            panic!("deny expected")
        };
        assert!(message.ends_with(&"é".repeat(PERMISSION_MESSAGE_MAX)));
        assert!(!message.ends_with(&"é".repeat(PERMISSION_MESSAGE_MAX + 1)));
    }

    #[test]
    fn iso_string_matches_js_to_iso_string() {
        assert_eq!(iso_string(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            iso_string(UNIX_EPOCH + Duration::from_millis(1_700_000_000_123)),
            "2023-11-14T22:13:20.123Z"
        );
        assert_eq!(
            iso_string(UNIX_EPOCH + Duration::from_millis(951_782_400_000)),
            "2000-02-29T00:00:00.000Z"
        );
    }

    // ---- The server (MR-T08): replays the raw JSON-RPC posts of outcome-server.test.ts ----

    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[derive(Clone, Debug, PartialEq)]
    enum Call {
        Ask(String),
        AskWith(String, QuestionOptions),
        AskProposing(String, Value),
        Done(Value, Option<String>, Option<String>),
    }

    type Calls = Arc<Mutex<Vec<Call>>>;
    type Prompts = Arc<Mutex<Vec<PermissionPrompt>>>;

    fn handlers(calls: &Calls, prompts: Option<&Prompts>) -> OutcomeHandlers {
        let (a, d) = (calls.clone(), calls.clone());
        OutcomeHandlers {
            on_ask_user: Arc::new(move |q, o, p| {
                a.lock().unwrap().push(match (o, p) {
                    (_, Some(p)) => Call::AskProposing(q, p),
                    (Some(o), None) => Call::AskWith(q, o),
                    (None, None) => Call::Ask(q),
                })
            }),
            on_complete_state: Arc::new(move |r, m| {
                d.lock()
                    .unwrap()
                    .push(Call::Done(Value::Object(r), m.transition, m.reason))
            }),
            on_permission_request: prompts.map(|p| {
                let p = p.clone();
                Arc::new(move |prompt| {
                    p.lock().unwrap().push(prompt);
                    Ok(())
                }) as PermissionHandler
            }),
            on_attach_file: None,
            on_publish_page: None,
            on_save_memory: None,
            on_run_gate: None,
            on_set_branch: None,
        }
    }

    async fn server() -> OutcomeServer {
        start_outcome_server(OutcomeServerOptions::default())
            .await
            .unwrap()
    }

    fn register(
        s: &OutcomeServer,
        transitions: Option<Vec<AgentTransitionOption>>,
    ) -> (OutcomeRegistration, Calls) {
        let calls = Calls::default();
        let reg = s.register(
            handlers(&calls, None),
            OutcomeRegisterOptions {
                transitions,
                ..Default::default()
            },
        );
        (reg, calls)
    }

    static RPC_ID: AtomicU64 = AtomicU64::new(0);

    /// A minimal MCP client over plain JSON-RPC POSTs, the TS test's headers and bodies.
    struct Client {
        http: reqwest::Client,
        url: String,
    }

    impl Client {
        async fn rpc(&self, method: &str, params: Option<Value>) -> Value {
            let mut body = json!({"jsonrpc": "2.0", "id": RPC_ID.fetch_add(1, Ordering::Relaxed) + 1, "method": method});
            if let Some(p) = params {
                body["params"] = p;
            }
            let res = self
                .http
                .post(&self.url)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .body(body.to_string())
                .send()
                .await
                .unwrap();
            assert_eq!(res.status().as_u16(), 200, "{method}");
            res.json().await.unwrap()
        }
        async fn list_tools(&self) -> Vec<Value> {
            let r = self.rpc("tools/list", None).await;
            r["result"]["tools"].as_array().cloned().unwrap_or_default()
        }
        /// (text, is_error), a JSON-RPC error counting as an error result.
        async fn call(&self, name: &str, args: Value) -> (String, bool) {
            let r = self
                .rpc("tools/call", Some(json!({"name": name, "arguments": args})))
                .await;
            if let Some(e) = r.get("error") {
                return (e["message"].as_str().unwrap_or("").into(), true);
            }
            let text = r["result"]["content"]
                .as_array()
                .map(|c| {
                    c.iter()
                        .filter_map(|x| x["text"].as_str())
                        .collect::<String>()
                })
                .unwrap_or_default();
            (text, r["result"]["isError"] == json!(true))
        }
        async fn text(&self, name: &str, args: Value) -> String {
            let (t, err) = self.call(name, args).await;
            assert!(!err, "{name}: {t}");
            t
        }
    }

    async fn connect(url: &str) -> Client {
        let c = Client {
            http: reqwest::Client::new(),
            url: url.to_string(),
        };
        let init = c
            .rpc(
                "initialize",
                Some(json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0.0.0"}})),
            )
            .await;
        assert!(init.get("error").is_none(), "{init}");
        c
    }

    /// A raw HTTP/1.1 request (reqwest won't send a foreign Host header): the status code.
    async fn raw(port: u16, method: &str, path: &str, host: Option<&str>, body: &str) -> u16 {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let host = host.map_or(format!("127.0.0.1:{port}"), String::from);
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut buf = vec![0u8; 64];
        let n = s.read(&mut buf).await.unwrap();
        let line = String::from_utf8_lossy(&buf[..n]).into_owned();
        line.split(' ')
            .nth(1)
            .and_then(|c| c.parse().ok())
            .unwrap_or(0)
    }

    fn opt(name: &str, when: &str, question: bool) -> AgentTransitionOption {
        serde_json::from_value(json!({"name": name, "when": when, "question": question})).unwrap()
    }

    fn two_transitions() -> Vec<AgentTransitionOption> {
        vec![
            opt("plan_ready", "The plan is complete.", false),
            opt("scope_changed", "The scope changed.", true),
        ]
    }

    fn done(result: Value, t: Option<&str>, r: Option<&str>) -> Call {
        Call::Done(result, t.map(String::from), r.map(String::from))
    }

    #[tokio::test]
    async fn binds_127_0_0_1_and_issues_a_128_bit_path_token_per_session() {
        let s = server().await;
        let (a, _) = register(&s, None);
        let (b, _) = register(&s, None);
        assert_eq!(s.host(), "127.0.0.1");
        assert!(is_token(a.token()));
        assert_ne!(a.token(), b.token());
        assert_eq!(
            a.url(),
            format!("http://127.0.0.1:{}/mcp/{}", s.port(), a.token())
        );
        assert_eq!(
            serde_json::from_str::<Value>(a.mcp_config()).unwrap(),
            json!({"mcpServers": {"conductor": {"type": "http", "url": a.url()}}})
        );
        s.close().await;
    }

    #[tokio::test]
    async fn reviewer_only_lists_and_accepts_complete_state() {
        let s = server().await;
        let reg = s.register(
            handlers(&Calls::default(), None),
            OutcomeRegisterOptions {
                verdict_only: true,
                ..Default::default()
            },
        );
        let c = connect(reg.url()).await;
        let tools = c.list_tools().await;
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "complete_state");
        assert!(c.call("ask_user", json!({"question":"allowed?"})).await.1);
        assert!(
            !c.call("complete_state", json!({"result":{"verdict":[]}}))
                .await
                .1
        );
    }

    #[tokio::test]
    async fn lists_exactly_complete_state_ask_user_and_permission() {
        let s = server().await;
        let c = connect(register(&s, None).0.url()).await;
        let tools = c.list_tools().await;
        let mut names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        names.sort();
        assert_eq!(names, ["ask_user", "complete_state", "permission"]);
        let by = |n: &str| tools.iter().find(|t| t["name"] == n).unwrap().clone();
        assert_eq!(
            by("complete_state")["_meta"],
            json!({"anthropic/alwaysLoad": true})
        );
        assert_eq!(
            by("ask_user")["_meta"],
            json!({"anthropic/alwaysLoad": true})
        );
        assert!(by("permission").get("_meta").is_none());
        assert_eq!(
            by("complete_state")["inputSchema"]["required"],
            json!(["result"])
        );
        s.close().await;
    }

    #[tokio::test]
    async fn publish_page_is_listed_with_a_handler_checks_bounds_and_is_refused_after_complete_state()
     {
        use crate::attachments::pages::PublishPageRequest;
        let s = server().await;
        let c0 = connect(register(&s, None).0.url()).await;
        assert!(
            !c0.list_tools()
                .await
                .iter()
                .any(|t| t["name"] == "publish_page")
        );

        let seen: Arc<Mutex<Vec<PublishPageRequest>>> = Arc::default();
        let calls = Calls::default();
        let mut h = handlers(&calls, None);
        let log = seen.clone();
        h.on_publish_page = Some(Arc::new(move |req: PublishPageRequest| {
            log.lock().unwrap().push(req.clone());
            Box::pin(async move { Ok("Published https://c.example/p/1".to_string()) })
        }));
        let reg = s.register(h, OutcomeRegisterOptions::default());
        let c = connect(reg.url()).await;
        let tools = c.list_tools().await;
        let tool = tools.iter().find(|t| t["name"] == "publish_page").unwrap();
        assert_eq!(tool["inputSchema"]["required"], json!(["title", "html"]));

        assert_eq!(
            c.text(
                "publish_page",
                json!({"title": "Mockup", "html": "<p>x</p>", "ttl_days": 3, "share": true})
            )
            .await,
            "Published https://c.example/p/1"
        );
        // Bounds are checked before the handler runs.
        assert!(c.call("publish_page", json!({"title": "t"})).await.1);
        assert!(
            c.call(
                "publish_page",
                json!({"title": "t", "html": "<p>x</p>", "ttl_days": 31})
            )
            .await
            .1
        );
        c.text("complete_state", json!({"result": {}})).await;
        assert_eq!(
            c.text("publish_page", json!({"title": "t", "html": "<p>y</p>"}))
                .await,
            PUBLISH_PAGE_AFTER_COMPLETE
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec![PublishPageRequest {
                title: "Mockup".into(),
                html: "<p>x</p>".into(),
                ttl_days: Some(3),
                share: true,
            }]
        );
        s.close().await;
    }

    #[tokio::test]
    async fn save_memory_is_listed_with_a_handler_checks_bounds_and_is_refused_after_complete_state()
     {
        use crate::attachments::memory::SaveMemoryRequest;
        let s = server().await;
        let c0 = connect(register(&s, None).0.url()).await;
        assert!(
            !c0.list_tools()
                .await
                .iter()
                .any(|t| t["name"] == "save_memory")
        );

        let seen: Arc<Mutex<Vec<SaveMemoryRequest>>> = Arc::default();
        let calls = Calls::default();
        let mut h = handlers(&calls, None);
        let log = seen.clone();
        h.on_save_memory = Some(Arc::new(move |req: SaveMemoryRequest| {
            log.lock().unwrap().push(req.clone());
            Box::pin(async move { Ok("Saved memory \"flags\".".to_string()) })
        }));
        let reg = s.register(h, OutcomeRegisterOptions::default());
        let c = connect(reg.url()).await;
        let tools = c.list_tools().await;
        let tool = tools.iter().find(|t| t["name"] == "save_memory").unwrap();
        assert_eq!(
            tool["inputSchema"]["required"],
            json!(["name", "description", "body"])
        );

        let ok = json!({"name": "flags", "description": "Feature flags", "body": "Set locally."});
        assert_eq!(
            c.text("save_memory", ok.clone()).await,
            "Saved memory \"flags\"."
        );
        // Bounds are checked before the handler runs.
        assert!(c.call("save_memory", json!({"name": "flags"})).await.1);
        assert!(
            c.call(
                "save_memory",
                json!({"name": "Not A Slug", "description": "d", "body": "b"})
            )
            .await
            .1
        );
        c.text("complete_state", json!({"result": {}})).await;
        assert_eq!(c.text("save_memory", ok).await, SAVE_MEMORY_AFTER_COMPLETE);
        assert_eq!(
            *seen.lock().unwrap(),
            vec![SaveMemoryRequest {
                name: "flags".into(),
                description: "Feature flags".into(),
                body: "Set locally.".into(),
            }]
        );
        s.close().await;
    }

    #[tokio::test]
    async fn attach_file_is_listed_with_a_handler_waits_for_it_and_is_refused_after_complete_state()
    {
        let s = server().await;
        // Without a handler the tool isn't listed.
        let c0 = connect(register(&s, None).0.url()).await;
        assert!(
            !c0.list_tools()
                .await
                .iter()
                .any(|t| t["name"] == "attach_file")
        );

        let seen: Arc<Mutex<Vec<AttachFileRequest>>> = Arc::default();
        let calls = Calls::default();
        let mut h = handlers(&calls, None);
        let log = seen.clone();
        h.on_attach_file = Some(Arc::new(move |req: AttachFileRequest| {
            log.lock().unwrap().push(req.clone());
            Box::pin(async move {
                if req.path.ends_with(".txt") {
                    Err("not a PNG".to_string())
                } else {
                    Ok(format!("Attached {}", req.path))
                }
            })
        }));
        let reg = s.register(h, OutcomeRegisterOptions::default());
        let c = connect(reg.url()).await;
        let tools = c.list_tools().await;
        let tool = tools.iter().find(|t| t["name"] == "attach_file").unwrap();
        assert_eq!(tool["_meta"], json!({"anthropic/alwaysLoad": true}));
        assert_eq!(tool["inputSchema"]["required"], json!(["path"]));

        assert_eq!(
            c.text(
                "attach_file",
                json!({"path": "/tmp/before.gif", "caption": "Before"})
            )
            .await,
            "Attached /tmp/before.gif"
        );
        assert_eq!(
            c.call("attach_file", json!({"path": "/tmp/notes.txt"}))
                .await,
            ("Not attached: not a PNG".to_string(), true)
        );
        assert!(c.call("attach_file", json!({})).await.1);
        // Allowed while a question is pending.
        c.text("ask_user", json!({"question": "Ok?"})).await;
        assert_eq!(
            c.text("attach_file", json!({"path": "/tmp/after.gif"}))
                .await,
            "Attached /tmp/after.gif"
        );
        reg.answered();
        c.text("complete_state", json!({"result": {}})).await;
        assert_eq!(
            c.text("attach_file", json!({"path": "/tmp/late.gif"}))
                .await,
            ATTACH_FILE_AFTER_COMPLETE
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                AttachFileRequest {
                    path: "/tmp/before.gif".into(),
                    caption: Some("Before".into())
                },
                AttachFileRequest {
                    path: "/tmp/notes.txt".into(),
                    caption: None
                },
                AttachFileRequest {
                    path: "/tmp/after.gif".into(),
                    caption: None
                },
            ]
        );
        s.close().await;
    }

    fn gated(names: &[(&str, bool)]) -> Vec<AgentTransitionOption> {
        names
            .iter()
            .map(|(n, checks)| {
                let mut v = json!({"name": n, "when": null, "question": false});
                if *checks {
                    v["checks"] = json!(true);
                }
                serde_json::from_value(v).unwrap()
            })
            .collect()
    }

    #[tokio::test]
    async fn run_gate_is_listed_with_a_handler_and_a_checked_transition_one_call_at_a_time() {
        let s = server().await;
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        // The first call waits on `release` so a second one can arrive while it runs.
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let release = Arc::new(Mutex::new(Some(rx)));
        let handler: RunGateHandler = {
            let (seen, release) = (seen.clone(), release.clone());
            Arc::new(move |req: RunGateRequest| {
                seen.lock().unwrap().push(req.transition.clone());
                let wait = release.lock().unwrap().take();
                Box::pin(async move {
                    if let Some(rx) = wait {
                        let _ = rx.await;
                    }
                    if req.transition == "boom" {
                        Err("the conductor server is down".to_string())
                    } else {
                        Ok(format!("run_gate {}: PASSED", req.transition))
                    }
                })
            })
        };
        let reg_with = |transitions: Vec<AgentTransitionOption>, h: Option<RunGateHandler>| {
            let calls = Calls::default();
            let mut hs = handlers(&calls, None);
            hs.on_run_gate = h;
            s.register(
                hs,
                OutcomeRegisterOptions {
                    transitions: Some(transitions),
                    ..Default::default()
                },
            )
        };
        // No handler, or no transition with checks: not listed.
        let none = connect(reg_with(gated(&[("ship", true)]), None).url()).await;
        assert!(
            !none
                .list_tools()
                .await
                .iter()
                .any(|t| t["name"] == "run_gate")
        );
        let unchecked = reg_with(gated(&[("done", false)]), Some(handler.clone()));
        let unchecked = connect(unchecked.url()).await;
        assert!(
            !unchecked
                .list_tools()
                .await
                .iter()
                .any(|t| t["name"] == "run_gate")
        );

        let reg = reg_with(
            gated(&[("ship", true), ("boom", true), ("ask_user", false)]),
            Some(handler),
        );
        let c = Arc::new(connect(reg.url()).await);
        let tools = c.list_tools().await;
        let tool = tools.iter().find(|t| t["name"] == "run_gate").unwrap();
        assert_eq!(tool["_meta"], json!({"anthropic/alwaysLoad": true}));
        assert_eq!(tool["inputSchema"]["required"], json!(["transition"]));
        let d = tool["description"].as_str().unwrap();
        assert!(
            d.contains("Transitions that run checks: ship, boom."),
            "{d}"
        );
        assert!(d.contains("Commit first"));

        // Invalid input is refused before the handler.
        assert!(c.call("run_gate", json!({})).await.1);
        assert!(c.call("run_gate", json!({"transition": ""})).await.1);

        // One at a time: a second call while the first runs is refused.
        let first = {
            let c = c.clone();
            tokio::spawn(async move { c.text("run_gate", json!({"transition": "ship"})).await })
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            while seen.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            c.text("run_gate", json!({"transition": "ship"})).await,
            RUN_GATE_ALREADY_RUNNING
        );
        tx.send(()).unwrap();
        assert_eq!(first.await.unwrap(), "run_gate ship: PASSED");
        // An error result frees it too.
        assert_eq!(
            c.call("run_gate", json!({"transition": "boom"})).await,
            ("Not run: the conductor server is down".to_string(), true)
        );
        assert_eq!(
            c.text("run_gate", json!({"transition": " ship "})).await,
            "run_gate ship: PASSED"
        );
        c.text(
            "complete_state",
            json!({"result": {}, "transition": "ship"}),
        )
        .await;
        assert_eq!(
            c.text("run_gate", json!({"transition": "ship"})).await,
            RUN_GATE_AFTER_COMPLETE
        );
        assert_eq!(*seen.lock().unwrap(), vec!["ship", "boom", "ship"]);
        s.close().await;
    }

    #[tokio::test]
    async fn set_branch_is_listed_with_a_handler_and_refused_after_complete_state() {
        let s = server().await;
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let handler: SetBranchHandler = {
            let seen = seen.clone();
            Arc::new(move |req: SetBranchRequest| {
                seen.lock().unwrap().push(req.name.clone());
                Box::pin(async move {
                    if req.name == "taken" {
                        Err("taken already exists on origin".to_string())
                    } else {
                        Ok(format!("The branch is now {}.", req.name))
                    }
                })
            })
        };
        let reg_with = |h: Option<SetBranchHandler>| {
            let calls = Calls::default();
            let mut hs = handlers(&calls, None);
            hs.on_set_branch = h;
            s.register(hs, OutcomeRegisterOptions::default())
        };
        let none = connect(reg_with(None).url()).await;
        assert!(
            !none
                .list_tools()
                .await
                .iter()
                .any(|t| t["name"] == "set_branch")
        );
        assert!(none.call("set_branch", json!({"name": "x"})).await.1);

        let reg = reg_with(Some(handler));
        let c = connect(reg.url()).await;
        let tools = c.list_tools().await;
        let tool = tools.iter().find(|t| t["name"] == "set_branch").unwrap();
        assert_eq!(tool["_meta"], json!({"anthropic/alwaysLoad": true}));
        assert_eq!(tool["inputSchema"]["required"], json!(["name"]));
        // Invalid input is refused before the handler.
        assert!(c.call("set_branch", json!({})).await.1);
        assert!(c.call("set_branch", json!({"name": "  "})).await.1);
        let long = "a".repeat(BRANCH_NAME_MAX + 1);
        assert!(c.call("set_branch", json!({ "name": long })).await.1);
        assert_eq!(
            c.text("set_branch", json!({"name": " feature/x "})).await,
            "The branch is now feature/x."
        );
        assert_eq!(
            c.call("set_branch", json!({"name": "taken"})).await,
            (
                "Not renamed: taken already exists on origin".to_string(),
                true
            )
        );
        c.text("complete_state", json!({"result": {}})).await;
        assert_eq!(
            c.text("set_branch", json!({"name": "later"})).await,
            SET_BRANCH_AFTER_COMPLETE
        );
        assert_eq!(*seen.lock().unwrap(), vec!["feature/x", "taken"]);
        s.close().await;
    }

    #[tokio::test]
    async fn ask_user_forwards_valid_options_and_drops_an_invalid_list() {
        let s = server().await;
        let (reg, calls) = register(&s, None);
        let c = connect(reg.url()).await;
        assert_eq!(
            c.text(
                "ask_user",
                json!({"question": "Which DB?", "options": [{"label": "Postgres"}, {"label": "SQLite"}]})
            )
            .await,
            ASK_USER_RETURN
        );
        let opts: QuestionOptions = serde_json::from_value(
            json!({"multi_select": false, "items": [{"label": "Postgres"}, {"label": "SQLite"}]}),
        )
        .unwrap();
        assert_eq!(
            *calls.lock().unwrap(),
            vec![Call::AskWith("Which DB?".into(), opts)]
        );

        let (reg2, calls2) = register(&s, None);
        let c2 = connect(reg2.url()).await;
        assert_eq!(
            c2.text(
                "ask_user",
                json!({"question": "Sure?", "options": [{"label": "Yes"}]})
            )
            .await,
            ASK_USER_RETURN
        );
        assert_eq!(*calls2.lock().unwrap(), vec![Call::Ask("Sure?".into())]);
    }

    #[tokio::test]
    async fn ask_user_forwards_valid_proposed_checks_invalid_ones_refuse_the_call_not_asked() {
        let s = server().await;
        let (reg, calls) = register(&s, None);
        let c = connect(reg.url()).await;
        let proposed = json!({
            "title": "Drop the origin fetch",
            "rationale": "The fresh checkout has no origin remote.",
            "checks": {"setup": "", "checks": [{"name": "Build", "cmd": "npm run build"}]},
        });
        assert_eq!(
            c.text(
                "ask_user",
                json!({"question": "Apply my fix?", "proposed_checks": proposed})
            )
            .await,
            ASK_USER_RETURN
        );
        assert_eq!(
            *calls.lock().unwrap(),
            vec![Call::AskProposing("Apply my fix?".into(), proposed.clone())]
        );

        let (reg2, calls2) = register(&s, None);
        let c2 = connect(reg2.url()).await;
        let mut bad = proposed.clone();
        bad["checks"] = json!({"checks": []});
        let refused = c2
            .text(
                "ask_user",
                json!({"question": "Apply?", "proposed_checks": bad}),
            )
            .await;
        assert!(
            refused.starts_with("Not asked: proposed_checks is invalid (checks.checks"),
            "{refused}"
        );
        assert!(calls2.lock().unwrap().is_empty());
        // Not pending: the agent can ask again.
        assert_eq!(
            c2.text("ask_user", json!({"question": "Apply?"})).await,
            ASK_USER_RETURN
        );
    }

    #[test]
    fn validate_proposed_checks_mirrors_the_zod_schema() {
        let ok = validate_proposed_checks(&json!({
            "title": "  T  ", "rationale": "r",
            "checks": {"checks": [{"name": " a ", "cmd": "x", "timeout": "10m"}]},
        }))
        .unwrap();
        assert_eq!(
            ok,
            json!({"title": "T", "rationale": "r", "checks": {"checks": [{"name": "a", "cmd": "x", "timeout": "10m"}]}})
        );
        assert!(
            validate_proposed_checks(&json!({"title": "T", "rationale": "r", "checks": null}))
                .is_ok()
        );
        for bad in [
            json!({"title": "", "rationale": "r", "checks": null}),
            json!({"title": "T", "rationale": "r"}),
            json!({"title": "T", "rationale": "r", "checks": {"checks": [{"name": "a", "cmd": " "}]}}),
            json!({"title": "T", "rationale": "r", "checks": {"checks": [{"name": "a", "cmd": "x"}, {"name": "a", "cmd": "y"}]}}),
            json!({"title": "T", "rationale": "r", "checks": {"checks": [{"name": "a", "cmd": "x", "timeout": "soon"}]}}),
            json!({"title": "T", "rationale": "r", "checks": {"extra": 1, "checks": [{"name": "a", "cmd": "x"}]}}),
        ] {
            assert!(validate_proposed_checks(&bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn ask_user_returns_at_once_and_complete_state_after_the_answer_records() {
        let s = server().await;
        let (reg, calls) = register(&s, None);
        let c = connect(reg.url()).await;
        assert_eq!(
            c.text("ask_user", json!({"question": "Which?"})).await,
            ASK_USER_RETURN
        );
        assert!(reg.question_pending());
        assert_eq!(*calls.lock().unwrap(), vec![Call::Ask("Which?".into())]);

        assert_eq!(
            c.text("complete_state", json!({"result": {"x": 1}})).await,
            COMPLETE_STATE_PENDING_QUESTION
        );
        assert_eq!(
            c.text("ask_user", json!({"question": "Again?"})).await,
            ASK_USER_PENDING_QUESTION
        );
        assert_eq!(calls.lock().unwrap().len(), 1);

        reg.answered();
        assert_eq!(
            c.text("complete_state", json!({"result": {"x": 1}})).await,
            COMPLETE_STATE_RETURN
        );
        assert!(reg.completed());
        assert_eq!(
            *calls.lock().unwrap(),
            vec![
                Call::Ask("Which?".into()),
                done(json!({"x": 1}), None, None)
            ]
        );

        assert_eq!(
            c.text("complete_state", json!({"result": {"x": 2}})).await,
            COMPLETE_STATE_DUPLICATE
        );
        assert_eq!(
            c.text("ask_user", json!({"question": "Late?"})).await,
            ASK_USER_AFTER_COMPLETE
        );
        assert_eq!(calls.lock().unwrap().len(), 2);
        s.close().await;
    }

    #[tokio::test]
    async fn attributes_calls_to_the_session_that_owns_the_token() {
        let s = server().await;
        let (_a, a_calls) = register(&s, None);
        let (b, b_calls) = register(&s, None);
        connect(b.url())
            .await
            .text("complete_state", json!({"result": {"who": "b"}}))
            .await;
        assert!(a_calls.lock().unwrap().is_empty());
        assert_eq!(
            *b_calls.lock().unwrap(),
            vec![done(json!({"who": "b"}), None, None)]
        );
        s.close().await;
    }

    #[tokio::test]
    async fn rejects_invalid_arguments_without_emitting() {
        let s = server().await;
        let (reg, calls) = register(&s, None);
        let c = connect(reg.url()).await;
        assert!(c.call("ask_user", json!({"question": ""})).await.1);
        assert!(c.call("complete_state", json!({"result": "nope"})).await.1);
        assert!(c.call("complete_state", json!({})).await.1);
        assert!(
            c.call("complete_state", json!({"result": {}, "reason": 5}))
                .await
                .1
        );
        assert!(c.call("nope", json!({})).await.1);
        assert!(calls.lock().unwrap().is_empty());
        assert!(!reg.completed());
        s.close().await;
    }

    #[tokio::test]
    async fn status_404_405_403_and_unregister() {
        let s = server().await;
        let (reg, _) = register(&s, None);
        let port = s.port();
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).to_string();
        let path = format!("/mcp/{}", reg.token());
        assert_eq!(
            raw(
                port,
                "POST",
                &format!("/mcp/{}", "0".repeat(32)),
                None,
                &body
            )
            .await,
            404
        );
        assert_eq!(
            raw(port, "POST", "/mcp/not-a-token", None, &body).await,
            404
        );
        assert_eq!(raw(port, "POST", "/", None, &body).await, 404);
        assert_eq!(raw(port, "GET", &path, None, "").await, 405);
        assert_eq!(
            raw(
                port,
                "POST",
                &path,
                Some(&format!("evil.example:{port}")),
                &body
            )
            .await,
            403
        );
        assert_eq!(
            raw(
                port,
                "POST",
                &path,
                Some(&format!("localhost:{port}")),
                &body
            )
            .await,
            200
        );

        assert_eq!(s.size(), 1);
        reg.unregister();
        reg.unregister(); // idempotent
        assert_eq!(s.size(), 0);
        assert_eq!(raw(port, "POST", &path, None, &body).await, 404);
        s.close().await;
    }

    #[tokio::test]
    async fn adr_0011_emits_a_valid_name_with_its_reason() {
        let s = server().await;
        let (reg, calls) = register(&s, Some(two_transitions()));
        let c = connect(reg.url()).await;
        assert_eq!(
            c.text("complete_state", json!({"transition": "scope_changed", "reason": "Is the new dependency OK?", "result": {}})).await,
            COMPLETE_STATE_RETURN
        );
        assert_eq!(
            *calls.lock().unwrap(),
            vec![done(
                json!({}),
                Some("scope_changed"),
                Some("Is the new dependency OK?")
            )]
        );
        s.close().await;
    }

    #[tokio::test]
    async fn adr_0011_refuses_an_unknown_name_once_then_emits_the_next_as_is() {
        let s = server().await;
        let (reg, calls) = register(&s, Some(two_transitions()));
        let c = connect(reg.url()).await;
        let nudge = c
            .text(
                "complete_state",
                json!({"transition": "shipit", "result": {}}),
            )
            .await;
        assert_eq!(
            nudge,
            unknown_transition_text(Some("shipit"), &two_transitions())
        );
        assert!(nudge.contains("- plan_ready: The plan is complete."));
        assert!(nudge.contains("- scope_changed: The scope changed."));
        assert!(calls.lock().unwrap().is_empty());
        assert!(!reg.completed());
        assert_eq!(
            c.text(
                "complete_state",
                json!({"transition": "yolo", "reason": "r", "result": {}})
            )
            .await,
            COMPLETE_STATE_RETURN
        );
        assert_eq!(
            *calls.lock().unwrap(),
            vec![done(json!({}), Some("yolo"), Some("r"))]
        );
        s.close().await;
    }

    #[tokio::test]
    async fn adr_0011_a_missing_transition_means_done() {
        let s = server().await;
        let (reg, calls) = register(&s, Some(two_transitions()));
        let c = connect(reg.url()).await;
        assert!(
            c.text("complete_state", json!({"result": {}}))
                .await
                .contains("named no transition")
        );
        assert_eq!(
            c.text(
                "complete_state",
                json!({"transition": "plan_ready", "result": {}})
            )
            .await,
            COMPLETE_STATE_RETURN
        );
        assert_eq!(
            *calls.lock().unwrap(),
            vec![done(json!({}), Some("plan_ready"), None)]
        );
        s.close().await;
    }

    #[tokio::test]
    async fn adr_0011_no_list_any_name_passes() {
        let s = server().await;
        for transitions in [None, Some(vec![])] {
            let (reg, calls) = register(&s, transitions);
            let c = connect(reg.url()).await;
            assert_eq!(
                c.text(
                    "complete_state",
                    json!({"transition": "anything", "result": {"a": 1}})
                )
                .await,
                COMPLETE_STATE_RETURN
            );
            assert_eq!(
                *calls.lock().unwrap(),
                vec![done(json!({"a": 1}), Some("anything"), None)]
            );
        }
        s.close().await;
    }

    #[tokio::test]
    async fn adr_0011_the_tool_description_lists_the_transitions() {
        let s = server().await;
        let c = connect(register(&s, Some(two_transitions())).0.url()).await;
        let tools = c.list_tools().await;
        let d = tools
            .iter()
            .find(|t| t["name"] == "complete_state")
            .unwrap()["description"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(d.contains("- plan_ready: The plan is complete."));
        assert!(d.contains("- scope_changed: The scope changed. (a question"));
        let plain = connect(register(&s, None).0.url()).await;
        let tools = plain.list_tools().await;
        let d2 = tools
            .iter()
            .find(|t| t["name"] == "complete_state")
            .unwrap()["description"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(!d2.contains("Allowed transitions"));
        s.close().await;
    }

    #[tokio::test]
    async fn adr_0011_caps_transition_and_reason_at_the_tool_call() {
        let s = server().await;
        let (reg, calls) = register(&s, Some(two_transitions()));
        let c = connect(reg.url()).await;
        assert!(
            c.call(
                "complete_state",
                json!({"transition": "x".repeat(101), "result": {}})
            )
            .await
            .1
        );
        assert!(
            c.call("complete_state", json!({"transition": "", "result": {}}))
                .await
                .1
        );
        assert!(
            c.call(
                "complete_state",
                json!({"reason": "x".repeat(4001), "transition": "plan_ready", "result": {}})
            )
            .await
            .1
        );
        assert!(calls.lock().unwrap().is_empty());
        s.close().await;
    }

    // ---- ADR-0023 permission tool ----

    struct Perm {
        server: OutcomeServer,
        reg: OutcomeRegistration,
        prompts: Prompts,
        client: Arc<Client>,
    }

    async fn perm_setup(timeout: Option<Duration>, no_handler: bool) -> Perm {
        let server = start_outcome_server(OutcomeServerOptions {
            port: None,
            permission_timeout: timeout,
        })
        .await
        .unwrap();
        let prompts = Prompts::default();
        let calls = Calls::default();
        let reg = server.register(
            handlers(&calls, (!no_handler).then_some(&prompts)),
            OutcomeRegisterOptions::default(),
        );
        let client = Arc::new(connect(reg.url()).await);
        Perm {
            server,
            reg,
            prompts,
            client,
        }
    }

    impl Perm {
        /// Start a held call; resolves with the parsed reply when it returns.
        fn ask(&self, args: Value) -> tokio::task::JoinHandle<Value> {
            let c = self.client.clone();
            tokio::spawn(async move {
                let t = c.text("permission", args).await;
                serde_json::from_str(&t).unwrap()
            })
        }
        async fn next_prompt(&self, n: usize) -> PermissionPrompt {
            for _ in 0..200 {
                if self.prompts.lock().unwrap().len() >= n {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let p = self.prompts.lock().unwrap();
            assert!(p.len() >= n, "{} prompts", p.len());
            p[n - 1].clone()
        }
    }

    fn bash() -> Value {
        json!({"tool_name": "Bash", "input": {"command": "pnpm exec tsc -b"}, "tool_use_id": "toolu_1"})
    }

    fn decision(behavior: PermissionBehavior, scope: PermissionScope) -> PermissionDecision {
        PermissionDecision {
            behavior,
            scope,
            message: None,
            rule: None,
        }
    }

    #[tokio::test]
    async fn holds_the_call_until_allow_once_and_claude_gets_the_input_back() {
        let t = perm_setup(None, false).await;
        let t0 = SystemTime::now();
        let reply = t.ask(bash());
        let p = t.next_prompt(1).await;
        assert_eq!(p.tool, "Bash");
        assert_eq!(
            Value::Object(p.input.0.clone()),
            json!({"command": "pnpm exec tsc -b"})
        );
        assert_eq!(p.tool_use_id.as_deref(), Some("toolu_1"));
        assert!(uuid::Uuid::parse_str(&p.request_id).is_ok());
        // expires_at = now + the default 30 min
        let exp = crate::claude::transcript::parse_js_date(&p.expires_at).unwrap();
        let ahead = exp.duration_since(t0).unwrap();
        assert!(ahead > Duration::from_secs(29 * 60));
        assert!(ahead <= Duration::from_secs(30 * 60 + 5));
        assert_eq!(t.reg.pending_permissions(), 1);
        assert_eq!(
            t.reg.resolve_permission(
                &p.request_id,
                &decision(PermissionBehavior::Allow, PermissionScope::Once)
            ),
            PermissionResolution::Resolved
        );
        assert_eq!(
            reply.await.unwrap(),
            json!({"behavior": "allow", "updatedInput": {"command": "pnpm exec tsc -b"}})
        );
        assert_eq!(t.reg.pending_permissions(), 0);
        assert_eq!(
            t.reg.resolve_permission(
                &p.request_id,
                &decision(PermissionBehavior::Deny, PermissionScope::Once)
            ),
            PermissionResolution::Duplicate
        );
        assert_eq!(
            t.reg.resolve_permission(
                "00000000-0000-4000-8000-000000000000",
                &decision(PermissionBehavior::Allow, PermissionScope::Once)
            ),
            PermissionResolution::Unknown
        );
        t.server.close().await;
    }

    #[tokio::test]
    async fn allow_always_with_a_rule_adds_a_session_rule() {
        let t = perm_setup(None, false).await;
        let reply = t.ask(bash());
        let p = t.next_prompt(1).await;
        t.reg.resolve_permission(
            &p.request_id,
            &PermissionDecision {
                rule: Some("Bash(pnpm exec tsc -b)".into()),
                ..decision(PermissionBehavior::Allow, PermissionScope::Always)
            },
        );
        assert_eq!(
            reply.await.unwrap(),
            json!({
                "behavior": "allow",
                "updatedInput": {"command": "pnpm exec tsc -b"},
                "updatedPermissions": [{
                    "type": "addRules",
                    "rules": [{"toolName": "Bash", "ruleContent": "pnpm exec tsc -b"}],
                    "behavior": "allow",
                    "destination": "session"
                }]
            })
        );
        t.server.close().await;
    }

    #[tokio::test]
    async fn deny_the_human_note_or_the_default_text() {
        let t = perm_setup(None, false).await;
        let r1 = t.ask(bash());
        let p1 = t.next_prompt(1).await;
        t.reg.resolve_permission(
            &p1.request_id,
            &PermissionDecision {
                message: Some("  use pnpm typecheck  ".into()),
                ..decision(PermissionBehavior::Deny, PermissionScope::Once)
            },
        );
        assert_eq!(
            r1.await.unwrap(),
            json!({"behavior": "deny", "message": "Permission denied by a human on the board: use pnpm typecheck"})
        );
        let r2 = t.ask(bash());
        let p2 = t.next_prompt(2).await;
        t.reg.resolve_permission(
            &p2.request_id,
            &decision(PermissionBehavior::Deny, PermissionScope::Once),
        );
        assert_eq!(
            r2.await.unwrap(),
            json!({"behavior": "deny", "message": PERMISSION_DENIED_ON_BOARD})
        );
        t.server.close().await;
    }

    #[tokio::test]
    async fn denies_itself_at_the_timeout_and_a_later_decision_is_unknown() {
        let timeout = Duration::from_millis(150);
        let t = perm_setup(Some(timeout), false).await;
        let reply = t.ask(bash());
        let p = t.next_prompt(1).await;
        assert_eq!(
            reply.await.unwrap(),
            json!({"behavior": "deny", "message": permission_timeout_text(timeout)})
        );
        assert!(permission_timeout_text(timeout).contains("within 1 min"));
        assert!(
            permission_timeout_text(Duration::from_secs(30 * 60))
                .contains("no human answered within 30 min")
        );
        assert!(permission_timeout_text(Duration::from_secs(90)).contains("within 2 min"));
        assert_eq!(
            t.reg.resolve_permission(
                &p.request_id,
                &decision(PermissionBehavior::Allow, PermissionScope::Once)
            ),
            PermissionResolution::Unknown
        );
        t.server.close().await;
    }

    #[tokio::test]
    async fn u101_input_over_64_kib_is_denied_at_once_and_never_sent() {
        let t = perm_setup(None, false).await;
        let input = json!({"content": "x".repeat(PERMISSION_INPUT_MAX_BYTES)});
        let bytes = input.to_string().len();
        assert_eq!(
            t.ask(json!({"tool_name": "Write", "input": input}))
                .await
                .unwrap(),
            json!({"behavior": "deny", "message": permission_too_large_text(bytes)})
        );
        assert!(
            permission_too_large_text(bytes)
                .contains(&format!("input too large to review ({bytes} bytes)"))
        );
        assert!(t.prompts.lock().unwrap().is_empty());
        // A tool name over PERMISSION_TOOL_MAX is denied too.
        assert_eq!(
            t.ask(json!({"tool_name": "x".repeat(201), "input": {}}))
                .await
                .unwrap(),
            json!({"behavior": "deny", "message": permission_tool_name_too_long()})
        );
        t.server.close().await;
    }

    #[tokio::test]
    async fn passes_suggestions_within_bounds_and_drops_them_over_the_bounds() {
        let t = perm_setup(None, false).await;
        let one =
            json!([{"type": "addRules", "rules": [{"toolName": "Bash"}], "behavior": "allow"}]);
        let with = |s: Value| {
            let mut a = bash();
            a["permission_suggestions"] = s;
            a
        };
        let allow = decision(PermissionBehavior::Allow, PermissionScope::Once);
        let r1 = t.ask(with(one.clone()));
        let p1 = t.next_prompt(1).await;
        assert_eq!(
            p1.suggestions.as_ref().map(|s| s
                .iter()
                .map(|o| Value::Object(o.0.clone()))
                .collect::<Vec<_>>()),
            Some(one.as_array().unwrap().clone())
        );
        t.reg.resolve_permission(&p1.request_id, &allow);
        r1.await.unwrap();
        let many = Value::Array(vec![one[0].clone(); PERMISSION_SUGGESTIONS_MAX + 1]);
        let r2 = t.ask(with(many));
        let p2 = t.next_prompt(2).await;
        assert_eq!(p2.suggestions, None);
        let big = json!([{"type": "x", "pad": "y".repeat(17 * 1024)}]);
        let r3 = t.ask(with(big));
        let p3 = t.next_prompt(3).await;
        assert_eq!(p3.suggestions, None);
        t.reg.resolve_permission(&p2.request_id, &allow);
        t.reg.resolve_permission(&p3.request_id, &allow);
        r2.await.unwrap();
        r3.await.unwrap();
        t.server.close().await;
    }

    #[tokio::test]
    async fn deny_permission_from_an_old_server_denies_the_held_call_at_once() {
        let t = perm_setup(None, false).await;
        let reply = t.ask(bash());
        let p = t.next_prompt(1).await;
        assert!(
            t.reg
                .deny_permission(&p.request_id, PERMISSION_UNSUPPORTED_SERVER)
        );
        assert_eq!(
            reply.await.unwrap(),
            json!({"behavior": "deny", "message": PERMISSION_UNSUPPORTED_SERVER})
        );
        assert!(!t.reg.deny_permission(&p.request_id, "again"));
        t.server.close().await;
    }

    #[tokio::test]
    async fn unregister_denies_every_held_call_and_later_prompts() {
        let t = perm_setup(None, false).await;
        let a = t.ask(bash());
        let mut second = bash();
        second["tool_use_id"] = json!("toolu_2");
        let b = t.ask(second);
        t.next_prompt(2).await;
        // The registration is gone, but the in-flight HTTP responses still carry the deny.
        t.reg.unregister();
        let want = json!({"behavior": "deny", "message": PERMISSION_SESSION_ENDED});
        assert_eq!(a.await.unwrap(), want);
        assert_eq!(b.await.unwrap(), want);
        t.server.close().await;
    }

    #[tokio::test]
    async fn close_denies_every_held_call() {
        let t = perm_setup(None, false).await;
        let a = t.ask(bash());
        t.next_prompt(1).await;
        let closing = tokio::spawn(async move { t.server.close().await });
        assert_eq!(
            a.await.unwrap(),
            json!({"behavior": "deny", "message": PERMISSION_SHUTDOWN})
        );
        closing.await.unwrap();
    }

    #[tokio::test]
    async fn no_handler_denied_at_once() {
        let t = perm_setup(None, true).await;
        assert_eq!(
            t.ask(bash()).await.unwrap(),
            json!({"behavior": "deny", "message": PERMISSION_NO_HANDLER})
        );
        t.server.close().await;
    }

    #[tokio::test]
    async fn a_failing_handler_denies_and_a_call_during_a_held_call_answers_at_once() {
        // Forwarding failed (the TS handler threw): the call is denied, never stranded.
        let s = server().await;
        let calls = Calls::default();
        let mut h = handlers(&calls, None);
        h.on_permission_request = Some(Arc::new(|_| Err("socket gone".into())));
        let reg = s.register(h, OutcomeRegisterOptions::default());
        let c = connect(reg.url()).await;
        assert_eq!(
            serde_json::from_str::<Value>(&c.text("permission", bash()).await).unwrap(),
            json!({"behavior": "deny", "message": PERMISSION_NO_HANDLER})
        );
        assert_eq!(reg.pending_permissions(), 0);
        s.close().await;

        // The spike's check: other calls on the same token are not blocked by a held one.
        let t = perm_setup(None, false).await;
        let held = t.ask(bash());
        let p = t.next_prompt(1).await;
        let started = std::time::Instant::now();
        assert_eq!(
            t.client
                .text("ask_user", json!({"question": "concurrent?"}))
                .await,
            ASK_USER_RETURN
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        t.reg.resolve_permission(
            &p.request_id,
            &decision(PermissionBehavior::Allow, PermissionScope::Once),
        );
        held.await.unwrap();
        t.server.close().await;
    }

    #[test]
    fn bounded_question_options_keeps_valid_lists_and_drops_the_rest() {
        let ok = bounded_question_options(
            Some(&json!([{"label": " Postgres ", "description": "recommended"}, {"label": "SQLite", "description": " "}])),
            Some(&json!(true)),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&ok).unwrap(),
            json!({"multi_select": true, "items": [{"label": "Postgres", "description": "recommended"}, {"label": "SQLite"}]})
        );
        // multi_select absent or not true → false
        let one = bounded_question_options(Some(&json!([{"label": "a"}, {"label": "b"}])), None);
        assert!(!one.unwrap().multi_select);
        // dropped: absent, one option, seven, a duplicate, an empty or long label, a non-object
        assert_eq!(bounded_question_options(None, None), None);
        assert_eq!(
            bounded_question_options(Some(&json!([{"label": "a"}])), None),
            None
        );
        let seven: Vec<Value> = (0..7).map(|i| json!({"label": format!("o{i}")})).collect();
        assert_eq!(bounded_question_options(Some(&json!(seven)), None), None);
        assert_eq!(
            bounded_question_options(Some(&json!([{"label": "a"}, {"label": " a"}])), None),
            None
        );
        assert_eq!(
            bounded_question_options(Some(&json!([{"label": "a"}, {"label": "  "}])), None),
            None
        );
        let long = "x".repeat(ASK_USER_OPTION_LABEL_MAX + 1);
        assert_eq!(
            bounded_question_options(Some(&json!([{"label": "a"}, {"label": long}])), None),
            None
        );
        assert_eq!(
            bounded_question_options(Some(&json!(["a", "b"])), None),
            None
        );
    }

    #[test]
    fn bounded_suggestions_and_texts() {
        assert_eq!(bounded_suggestions(None), None);
        assert_eq!(bounded_suggestions(Some(&json!([]))), None);
        assert_eq!(bounded_suggestions(Some(&json!([1]))), None);
        assert_eq!(bounded_suggestions(Some(&json!({"a": 1}))), None);
        assert_eq!(
            bounded_suggestions(Some(&json!([{"a": 1}]))).map(|v| v.len()),
            Some(1)
        );
        assert_eq!(
            OUTCOME_TOOL_NAMES,
            ["mcp__conductor__complete_state", "mcp__conductor__ask_user"]
        );
        assert_eq!(PERMISSION_TOOL, "mcp__conductor__permission");
        assert_eq!(
            permission_tool_name_too_long(),
            "Permission denied: the tool name is longer than 200 characters"
        );
        assert_eq!(
            unknown_transition_text(None, &[opt("a", "x", false)]),
            "Not recorded: complete_state named no transition (that means \"done\"), which is not allowed here. Call complete_state again with `transition` set to exactly one of:\n- a: x"
        );
        assert_eq!(complete_state_description(Some(&[])), COMPLETE_STATE_BASE);
        // The agent's answer must be chat text written before the call (06 §Chat answers).
        assert!(COMPLETE_STATE_BASE.contains("as a chat message before this call"));
    }
}
