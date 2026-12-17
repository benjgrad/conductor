//! 10-contracts §Set branch (Rust only): the daemon core's side of the outcome server's
//! `set_branch`. An agent asked for a branch name renames the session's branch. In order:
//!   1. checks, with nothing changed or sent when one fails: a safe name, the worktree's HEAD on
//!      the session branch, and no branch of that name in the clone or on origin;
//!   2. `git branch -m <from> <to>` in the worktree (the clone's refs are shared, so open_pr and a
//!      later start find it);
//!   3. POST `{from, to}` to the orchestrator, which moves `session.branch` while the branch is
//!      unpublished (no PR yet); a refusal or a failed POST renames it back;
//!   4. this daemon's record of the session takes the new name (`PersistedSession.branch`), the one
//!      `open_pr` pushes.

use std::path::Path;
use std::time::Duration;

use conductor_protocol::{DAEMON_AUTH_HEADER, auth::daemon_auth_header_value};
use serde_json::{Value, json};
use uuid::Uuid;

use super::Core;
use crate::attachments::upload::{AttachTarget, UPLOAD_TIMEOUT, encode_uri_component};
use crate::claude::driver::SetBranchHook;
use crate::claude::outcome_server::{BRANCH_NAME_MAX, SetBranchRequest};
use crate::exec::Env;
use crate::workspace::{git, is_safe_branch_name};

/// How long `git ls-remote` may take before the rename is refused.
const LS_REMOTE_TIMEOUT: Duration = Duration::from_secs(30);

async fn run(wt: &Path, env: Option<&Env>, args: &[&str]) -> Result<String, String> {
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    git(wt, &args, env).await.map_err(|e| e.text())
}

/// Step 1: Err = why the rename is refused (pure apart from git's read-only queries).
pub(crate) async fn preflight(
    wt: &Path,
    env: Option<&Env>,
    from: &str,
    to: &str,
) -> Result<(), String> {
    if to.len() > BRANCH_NAME_MAX || !is_safe_branch_name(to) {
        return Err(format!(
            "`{to}` is not a branch name conductor accepts (letters, digits and `._/-`, at most {BRANCH_NAME_MAX} characters; no leading `-`, `..`, `//` or `.lock`)"
        ));
    }
    let head = run(wt, env, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .await
        .unwrap_or_default();
    if head.trim() != from {
        return Err(format!(
            "your worktree is not on the session branch `{from}` (HEAD: {}); run `git switch {from}` first",
            if head.trim().is_empty() {
                "detached"
            } else {
                head.trim()
            }
        ));
    }
    let local = format!("refs/heads/{to}");
    if run(wt, env, &["show-ref", "--verify", "--quiet", &local])
        .await
        .is_ok()
    {
        return Err(format!("a branch `{to}` already exists in this clone"));
    }
    let remote = tokio::time::timeout(
        LS_REMOTE_TIMEOUT,
        run(wt, env, &["ls-remote", "--heads", "origin", &local]),
    )
    .await
    .map_err(|_| "could not check origin for the name (git ls-remote timed out)".to_string())?
    .map_err(|e| format!("could not check origin for the name: {e}"))?;
    if !remote.trim().is_empty() {
        return Err(format!("a branch `{to}` already exists on origin"));
    }
    Ok(())
}

/// The agent-readable text for a refused POST.
fn refusal(status: u16, body: &str) -> String {
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(String::from));
    match (status, message) {
        (404, _) => "the conductor server doesn't know this session (it may be an older server, or the session has ended)".into(),
        (401, _) => "the conductor server refused this machine's credential".into(),
        (_, Some(m)) => format!("the conductor server refused it ({status}): {m}"),
        (_, None) => format!("the conductor server answered HTTP {status}"),
    }
}

/// Step 3: record the rename on the orchestrator. Err = the text for the agent.
pub(crate) async fn record(
    client: &reqwest::Client,
    target: &AttachTarget,
    from: &str,
    to: &str,
) -> Result<(), String> {
    let url = target
        .base
        .join(&format!(
            "api/daemon/sessions/{}/branch",
            encode_uri_component(&target.session_id)
        ))
        .map_err(|e| format!("bad URL: {e}"))?;
    let mut r = client
        .post(url)
        .timeout(UPLOAD_TIMEOUT)
        .header("content-type", "application/json")
        .body(json!({"from": from, "to": to}).to_string());
    if let Some(c) = &target.credential {
        r = r.header(DAEMON_AUTH_HEADER, daemon_auth_header_value(c));
    }
    let res = r
        .send()
        .await
        .map_err(|e| format!("the conductor server could not be reached: {e}"))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(refusal(status, &text));
    }
    Ok(())
}

/// Steps 1-3 on a worktree: Ok(the text for the agent) once the branch is `to` here and on the
/// orchestrator; Err(why) with the branch still `from`.
pub(crate) async fn rename_branch(
    client: &reqwest::Client,
    target: &AttachTarget,
    wt: &Path,
    env: Option<&Env>,
    from: &str,
    to: &str,
) -> Result<String, String> {
    if to == from {
        return Ok(format!("The branch is already `{to}`."));
    }
    preflight(wt, env, from, to).await?;
    run(wt, env, &["branch", "-m", from, to])
        .await
        .map_err(|e| format!("git could not rename the branch: {e}"))?;
    if let Err(why) = record(client, target, from, to).await {
        return Err(match run(wt, env, &["branch", "-m", to, from]).await {
            Ok(_) => format!("{why}. The branch is still `{from}`."),
            Err(e) => format!(
                "{why}. Renaming it back to `{from}` also failed ({e}): the branch is now `{to}` but conductor still knows it as `{from}`. Tell the human."
            ),
        });
    }
    Ok(format!(
        "The branch is now `{to}`. Conductor pushes it and opens the pull request from it."
    ))
}

impl Core {
    /// The `set_branch` handler of a working agent's session (`DriverStartOptions.set_branch`).
    pub(super) fn set_branch_hook(&self, sid: Uuid, target: AttachTarget) -> SetBranchHook {
        let weak = self.me.clone();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        SetBranchHook(std::sync::Arc::new(move |req: SetBranchRequest| {
            let (weak, client, target) = (weak.clone(), client.clone(), target.clone());
            Box::pin(async move {
                let Some(core) = weak.upgrade() else {
                    return Err("the conductor daemon is shutting down".to_string());
                };
                core.set_branch(sid, &client, &target, &req.name).await
            })
        }))
    }

    /// The rename for session `sid`: Ok(the text for the agent), the store updated.
    pub(super) async fn set_branch(
        &self,
        sid: Uuid,
        client: &reqwest::Client,
        target: &AttachTarget,
        to: &str,
    ) -> Result<String, String> {
        let key = sid.to_string();
        let s = self.store().session(&key).cloned();
        let Some(s) = s.filter(|s| Path::new(&s.worktree_path).exists()) else {
            return Err("this session's worktree is gone".into());
        };
        let from = s.branch.clone();
        let text = rename_branch(
            client,
            target,
            Path::new(&s.worktree_path),
            self.workspace.git_env(),
            &from,
            to,
        )
        .await?;
        if to != from {
            let mut store = self.store();
            if let Some(mut cur) = store.session(&key).cloned() {
                cur.branch = to.to_string();
                if let Err(e) = store.put_session(&key, cur) {
                    self.log(&format!("store: {e}"));
                }
            }
            drop(store);
            self.log(&format!("session {sid}: branch renamed {from} -> {to}"));
        }
        Ok(text)
    }
}

#[cfg(test)]
mod tests;
