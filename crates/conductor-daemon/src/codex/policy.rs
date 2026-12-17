//! ADR-0051 §Permissions: how a state's tool policy (the same `resolve_tool_policy` rules a Claude
//! session gets as `--allowedTools` / `--disallowedTools`) decides a Codex approval request, and
//! which sandbox and approval policy each kind of session runs with.
//!
//! | session | sandbox | approvalPolicy | an approval request |
//! |---|---|---|---|
//! | working agent | `workspace-write` | `on-request` | deny rule → decline; allow rule → accept; else ask on the board |
//! | skip permissions (ADR-0039) | `workspace-write` | `on-request` | deny rule → decline; else accept (never asks) |
//! | reviewer (ADR-0009), `dont_ask` (R7) | `read-only` | `never` | none arrive; one that does is declined |
//!
//! Deny rules always win (`Bash(git push:*)` is declined even with skip permissions), as they do
//! for Claude in every permission mode. A compound command is allowed only when every part is, and
//! denied when any part is.

use conductor_protocol::tool_policy::ToolPolicy;

/// What the daemon answers a Codex approval request with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Approval {
    Accept,
    /// Declined, with the reason shown in the session output.
    Decline(String),
    /// Forwarded to the board as a conductor permission request (ADR-0023).
    Ask,
}

/// The sandbox and approval policy of a session (`thread/start` / `thread/resume`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionMode {
    pub sandbox: &'static str,
    pub approval_policy: &'static str,
    /// Accept every request no deny rule matches (skip permissions).
    pub auto_accept: bool,
    /// Decline every request (reviewer, dont_ask).
    pub decline_all: bool,
}

/// The mode for a session's flags (DriverStartOptions `review`, `dont_ask`, `skip_permissions`).
pub fn session_mode(review: bool, dont_ask: bool, skip_permissions: bool) -> SessionMode {
    if review || dont_ask {
        return SessionMode {
            sandbox: "read-only",
            approval_policy: "never",
            auto_accept: false,
            decline_all: true,
        };
    }
    SessionMode {
        sandbox: "workspace-write",
        approval_policy: "on-request",
        auto_accept: skip_permissions,
        decline_all: false,
    }
}

/// `bash -lc '<cmd>'` / `sh -c "<cmd>"` → `<cmd>`; anything else as is (trimmed).
pub fn unwrap_shell(command: &str) -> String {
    let c = command.trim();
    for shell in [
        "/bin/bash -lc ",
        "/bin/bash -c ",
        "bash -lc ",
        "bash -c ",
        "/bin/zsh -lc ",
        "/bin/zsh -c ",
        "zsh -lc ",
        "zsh -c ",
        "/bin/sh -c ",
        "sh -c ",
    ] {
        if let Some(rest) = c.strip_prefix(shell) {
            let rest = rest.trim();
            for q in ['\'', '"'] {
                if rest.len() >= 2 && rest.starts_with(q) && rest.ends_with(q) {
                    return rest[1..rest.len() - 1].trim().to_string();
                }
            }
            return rest.to_string();
        }
    }
    c.to_string()
}

/// The simple commands of a shell line: split on `&&`, `||`, `;`, `|` and newlines (outside
/// quotes). Not a shell parser: a part it can't see (a `$(…)`) only makes matching stricter, since
/// such a part matches no allow rule exactly.
pub fn split_command(command: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let chars: Vec<char> = command.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match quote {
            Some(q) => {
                cur.push(c);
                if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    cur.push(c);
                }
                ';' | '\n' | '|' | '&' => {
                    // `&&`, `||`, `|`, `;`, newline; a lone `&` (background) splits too.
                    if (c == '&' || c == '|') && chars.get(i + 1) == Some(&c) {
                        i += 1;
                    }
                    parts.push(std::mem::take(&mut cur));
                }
                _ => cur.push(c),
            },
        }
        i += 1;
    }
    parts.push(cur);
    parts
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect()
}

/// Does the rule `Bash(...)` / `Bash` match one simple command? `Bash(<prefix>:*)` matches the
/// prefix followed by nothing or a space; `Bash(<exact>)` only the exact command; `Bash` anything.
pub fn bash_rule_matches(rule: &str, command: &str) -> bool {
    if rule == "Bash" {
        return true;
    }
    let Some(inner) = rule.strip_prefix("Bash(").and_then(|r| r.strip_suffix(')')) else {
        return false;
    };
    let cmd = command.split_whitespace().collect::<Vec<_>>().join(" ");
    match inner.strip_suffix(":*") {
        Some(prefix) => {
            let prefix = prefix.trim();
            // `gh * --web*`-style wildcard rules: match by glob.
            if prefix.contains('*') {
                return glob_match(&format!("{prefix}*"), &cmd);
            }
            cmd == prefix || cmd.starts_with(&format!("{prefix} "))
        }
        None if inner.contains('*') => glob_match(inner, &cmd),
        None => cmd == inner.trim(),
    }
}

/// `*` matches any run of characters (no other metacharacters).
fn glob_match(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let mut rest = text;
    for (i, part) in parts.iter().enumerate() {
        if i == 0 {
            let Some(r) = rest.strip_prefix(part) else {
                return false;
            };
            rest = r;
        } else if i == parts.len() - 1 {
            return rest.ends_with(part);
        } else {
            match rest.find(part) {
                Some(at) => rest = &rest[at + part.len()..],
                None => return false,
            }
        }
    }
    true
}

/// Decide a command-execution approval.
pub fn decide_command(policy: &ToolPolicy, mode: SessionMode, command: &str) -> Approval {
    let parts = split_command(&unwrap_shell(command));
    if let Some(rule) = policy
        .deny
        .iter()
        .find(|r| parts.iter().any(|p| bash_rule_matches(r, p)))
    {
        return Approval::Decline(format!("denied by the state's tool policy ({rule})"));
    }
    if mode.decline_all {
        return Approval::Decline("this session runs read-only and never asks".into());
    }
    if mode.auto_accept {
        return Approval::Accept;
    }
    if !parts.is_empty()
        && parts
            .iter()
            .all(|p| policy.allow.iter().any(|r| bash_rule_matches(r, p)))
    {
        return Approval::Accept;
    }
    Approval::Ask
}

/// Decide a file-change approval. Codex asks when a patch needs more than the sandbox gives
/// (`grant_root`: write access to a directory outside the worktree).
pub fn decide_file_change(
    policy: &ToolPolicy,
    mode: SessionMode,
    grant_root: Option<&str>,
) -> Approval {
    if let Some(rule) = policy.deny.iter().find(|r| *r == "Edit" || *r == "Write") {
        return Approval::Decline(format!("denied by the state's tool policy ({rule})"));
    }
    if mode.decline_all {
        return Approval::Decline("this session runs read-only and never asks".into());
    }
    if mode.auto_accept {
        return Approval::Accept;
    }
    let edits = policy.builtin.iter().any(|b| b == "Edit" || b == "Write");
    if !edits {
        return Approval::Decline("the state has no edit tool".into());
    }
    // Inside the worktree is what `Edit(./**)` allows; a grant outside it goes to a human.
    if grant_root.is_none() && policy.allow.iter().any(|r| r.starts_with("Edit(")) {
        return Approval::Accept;
    }
    Approval::Ask
}

#[cfg(test)]
mod tests {
    use super::*;
    use conductor_protocol::tool_policy::resolve_tool_policy;

    fn policy(tools: &[&str]) -> ToolPolicy {
        resolve_tool_policy(tools).unwrap()
    }

    const WORK: SessionMode = SessionMode {
        sandbox: "workspace-write",
        approval_policy: "on-request",
        auto_accept: false,
        decline_all: false,
    };

    #[test]
    fn maps_session_kinds_to_a_sandbox_and_approval_policy() {
        assert_eq!(session_mode(false, false, false), WORK);
        let skip = session_mode(false, false, true);
        assert!(skip.auto_accept && skip.sandbox == "workspace-write");
        for m in [
            session_mode(true, false, false),
            session_mode(false, true, true),
        ] {
            assert_eq!((m.sandbox, m.approval_policy), ("read-only", "never"));
            assert!(m.decline_all && !m.auto_accept);
        }
    }

    #[test]
    fn unwraps_shells_and_splits_compound_commands() {
        assert_eq!(
            unwrap_shell("/bin/bash -lc 'git push origin x'"),
            "git push origin x"
        );
        assert_eq!(unwrap_shell("bash -c \"ls\""), "ls");
        assert_eq!(unwrap_shell(" pnpm test "), "pnpm test");
        assert_eq!(
            split_command("git add . && git commit -m 'a; b' | cat; ls"),
            vec!["git add .", "git commit -m 'a; b'", "cat", "ls"]
        );
    }

    #[test]
    fn matches_prefix_exact_and_wildcard_rules() {
        assert!(bash_rule_matches("Bash(git push:*)", "git push"));
        assert!(bash_rule_matches(
            "Bash(git push:*)",
            "git  push origin main"
        ));
        assert!(!bash_rule_matches("Bash(git push:*)", "git pushx"));
        assert!(bash_rule_matches("Bash(pnpm lint)", "pnpm lint"));
        assert!(!bash_rule_matches("Bash(pnpm lint)", "pnpm lint --fix"));
        assert!(bash_rule_matches("Bash", "anything"));
        assert!(!bash_rule_matches("Edit(./**)", "ls"));
        assert!(bash_rule_matches("Bash(gh * --web*)", "gh pr view --web"));
    }

    #[test]
    fn deny_rules_decline_even_with_skip_permissions() {
        let p = policy(&["edit", "bash", "git"]);
        for mode in [WORK, session_mode(false, false, true)] {
            assert!(matches!(
                decide_command(&p, mode, "bash -lc 'git status && git push origin HEAD'"),
                Approval::Decline(r) if r.contains("git push")
            ));
        }
    }

    #[test]
    fn allow_rules_accept_and_everything_else_asks() {
        let p = policy(&["edit", "bash", "git"]);
        assert_eq!(decide_command(&p, WORK, "pnpm lint"), Approval::Accept);
        assert_eq!(
            decide_command(&p, WORK, "git add -A && git commit -m wip"),
            Approval::Accept
        );
        assert_eq!(
            decide_command(&p, WORK, "curl https://example.com"),
            Approval::Ask
        );
        // One part not allowed: the whole line asks.
        assert_eq!(
            decide_command(&p, WORK, "pnpm lint && rm -rf /"),
            Approval::Ask
        );
        assert_eq!(
            decide_command(
                &p,
                session_mode(false, false, true),
                "curl https://example.com"
            ),
            Approval::Accept
        );
        assert!(matches!(
            decide_command(&p, session_mode(true, false, false), "ls"),
            Approval::Decline(_)
        ));
    }

    #[test]
    fn file_changes_follow_the_edit_rules() {
        let p = policy(&["edit"]);
        assert_eq!(decide_file_change(&p, WORK, None), Approval::Accept);
        assert_eq!(decide_file_change(&p, WORK, Some("/etc")), Approval::Ask);
        let read = policy(&["read"]);
        assert!(matches!(
            decide_file_change(&read, WORK, None),
            Approval::Decline(_)
        ));
        let qa = policy(&["qa"]);
        assert!(matches!(
            decide_file_change(&qa, session_mode(false, false, true), None),
            Approval::Decline(r) if r.contains("Edit")
        ));
    }
}
