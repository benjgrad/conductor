//! `set_branch`'s rename against real git (the rename and its checks are the boundary under test)
//! and a stub orchestrator: a bare origin, a clone and a session worktree on `conductor/t-1`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use reqwest::Url;
use serde_json::{Value, json};

use super::*;

const FROM: &str = "conductor/t-1";

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("git runs");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

struct Repo {
    _dir: tempfile::TempDir,
    clone: PathBuf,
    wt: PathBuf,
}

/// origin (bare, with `main` and `taken/on-origin`), its clone, and a worktree on FROM.
fn repo() -> Repo {
    let dir = tempfile::tempdir().unwrap();
    let seed = dir.path().join("seed");
    let origin = dir.path().join("origin.git");
    let clone = dir.path().join("clone");
    let wt = dir.path().join("wt");
    std::fs::create_dir_all(&seed).unwrap();
    git(&seed, &["init", "--quiet", "-b", "main"]);
    git(&seed, &["config", "user.email", "t@example.com"]);
    git(&seed, &["config", "user.name", "test"]);
    std::fs::write(seed.join("README.md"), "x\n").unwrap();
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "--quiet", "-m", "init"]);
    git(&seed, &["branch", "taken/on-origin"]);
    let o = origin.to_string_lossy().to_string();
    git(dir.path(), &["clone", "--quiet", "--bare", "seed", &o]);
    let c = clone.to_string_lossy().to_string();
    git(dir.path(), &["clone", "--quiet", &o, &c]);
    git(&clone, &["branch", "taken/local"]);
    let w = wt.to_string_lossy().to_string();
    git(
        &clone,
        &["worktree", "add", "--quiet", "-b", FROM, &w, "origin/main"],
    );
    Repo {
        _dir: dir,
        clone,
        wt,
    }
}

fn head(wt: &Path) -> String {
    git(wt, &["symbolic-ref", "--short", "HEAD"])
}

type Seen = Arc<Mutex<Vec<Value>>>;

/// A stub orchestrator answering the branch route with `status` / `answer`.
async fn stub(status: StatusCode, answer: &'static str) -> (AttachTarget, Seen) {
    let seen: Seen = Arc::default();
    let app = Router::new()
        .route(
            "/api/daemon/sessions/{id}/branch",
            post(move |State(seen): State<Seen>, body: String| async move {
                seen.lock()
                    .unwrap()
                    .push(serde_json::from_str(&body).unwrap_or(Value::Null));
                (status, answer)
            }),
        )
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let target = AttachTarget {
        base: Url::parse(&format!("http://{addr}/")).unwrap(),
        credential: Some("cred-1".into()),
        session_id: "s-1".into(),
        roots: vec![],
    };
    (target, seen)
}

#[tokio::test]
async fn renames_the_branch_and_records_it() {
    let r = repo();
    let (target, seen) = stub(StatusCode::OK, r#"{"branch":"feature/login-fix"}"#).await;
    let text = rename_branch(
        &reqwest::Client::new(),
        &target,
        &r.wt,
        None,
        FROM,
        "feature/login-fix",
    )
    .await
    .unwrap();
    assert!(text.contains("now `feature/login-fix`"), "{text}");
    assert_eq!(head(&r.wt), "feature/login-fix");
    // The clone shares the ref: open_pr pushes it from there.
    assert!(!git(&r.clone, &["branch", "--list", "feature/login-fix"]).is_empty());
    assert!(git(&r.clone, &["branch", "--list", FROM]).is_empty());
    assert_eq!(
        *seen.lock().unwrap(),
        vec![json!({"from": FROM, "to": "feature/login-fix"})]
    );
}

#[tokio::test]
async fn a_refusal_renames_it_back_and_says_why() {
    let r = repo();
    let (target, seen) = stub(
        StatusCode::CONFLICT,
        r#"{"error":{"code":"pr_open","message":"a pull request is already open"}}"#,
    )
    .await;
    let err = rename_branch(
        &reqwest::Client::new(),
        &target,
        &r.wt,
        None,
        FROM,
        "feature/x",
    )
    .await
    .unwrap_err();
    assert!(err.contains("a pull request is already open"), "{err}");
    assert!(err.contains(&format!("still `{FROM}`")), "{err}");
    assert_eq!(head(&r.wt), FROM);
    assert!(git(&r.clone, &["branch", "--list", "feature/x"]).is_empty());
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn an_unreachable_server_renames_it_back() {
    let r = repo();
    // Nothing listens on port 9 of loopback.
    let target = AttachTarget {
        base: Url::parse("http://127.0.0.1:9/").unwrap(),
        credential: None,
        session_id: "s-1".into(),
        roots: vec![],
    };
    let err = rename_branch(
        &reqwest::Client::new(),
        &target,
        &r.wt,
        None,
        FROM,
        "feature/x",
    )
    .await
    .unwrap_err();
    assert!(err.contains("could not be reached"), "{err}");
    assert_eq!(head(&r.wt), FROM);
}

#[tokio::test]
async fn checks_refuse_before_renaming_or_sending() {
    let r = repo();
    let (target, seen) = stub(StatusCode::OK, "{}").await;
    let call = |to: &'static str| {
        let (target, wt) = (target.clone(), r.wt.clone());
        async move { rename_branch(&reqwest::Client::new(), &target, &wt, None, FROM, to).await }
    };
    for bad in ["-x", "a..b", "a/", "x.lock", "a b", "a~1"] {
        let err = call(bad).await.unwrap_err();
        assert!(err.contains("not a branch name"), "{bad}: {err}");
    }
    let err = call("taken/local").await.unwrap_err();
    assert!(err.contains("already exists in this clone"), "{err}");
    let err = call("taken/on-origin").await.unwrap_err();
    assert!(err.contains("already exists on origin"), "{err}");
    // HEAD off the session branch: refused.
    git(&r.wt, &["switch", "--quiet", "--detach"]);
    let err = call("feature/y").await.unwrap_err();
    assert!(err.contains("not on the session branch"), "{err}");
    git(&r.wt, &["switch", "--quiet", FROM]);
    assert_eq!(head(&r.wt), FROM);
    assert!(seen.lock().unwrap().is_empty());
    // The same name: nothing to do, nothing sent.
    assert!(call(FROM).await.unwrap().contains("already"));
    assert!(seen.lock().unwrap().is_empty());
}
