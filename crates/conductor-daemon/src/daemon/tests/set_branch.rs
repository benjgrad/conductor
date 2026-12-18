//! 10-contracts §Set branch from the daemon core: a worker gets `set_branch` (a reviewer doesn't),
//! a refusal leaves the branch and the record as they were, and a rename the orchestrator records
//! moves this daemon's record of the session (the branch `open_pr` pushes). A real git worktree,
//! because the rename is the boundary under test.

use axum::Router;
use axum::http::StatusCode;
use axum::routing::post;

use super::*;
use crate::attachments::upload::AttachTarget;
use crate::claude::outcome_server::SetBranchRequest;

fn head(wt: &Path) -> String {
    git(wt, &["symbolic-ref", "--short", "HEAD"])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worker_renames_its_branch_and_the_daemon_record_follows() {
    let c = Ctx::new().await;
    let drv = driver(script(vec![vec![FakeTurnAction::AwaitMessage]]));
    let d = c.make(drv.clone(), Make::default());
    c.registered_and_asked().await;
    let sid = Uuid::new_v4();
    let from = branch_for(sid);
    c.send(&c.start(sid, json!({}), 1).msg);
    c.until_true(|| !drv.starts().is_empty()).await;
    let opts = drv.starts()[0].clone();
    let hook = opts.set_branch.clone().expect("a worker gets set_branch");
    assert_eq!(head(&opts.cwd), from);

    // The fake orchestrator doesn't serve the route: refused, and renamed back.
    let err = (hook.0)(SetBranchRequest {
        name: "feature/named".into(),
    })
    .await
    .unwrap_err();
    assert!(err.contains(&format!("still `{from}`")), "{err}");
    assert_eq!(head(&opts.cwd), from);
    assert_eq!(d.store().session(&sid.to_string()).unwrap().branch, from);

    // An orchestrator that records it: the branch and the daemon's record move.
    let app = Router::new().route(
        "/api/daemon/sessions/{id}/branch",
        post(|| async { (StatusCode::OK, r#"{"branch":"feature/named"}"#) }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let target = AttachTarget {
        base: reqwest::Url::parse(&format!("http://{addr}/")).unwrap(),
        credential: None,
        session_id: sid.to_string(),
        roots: vec![],
    };
    let text = d
        .core
        .set_branch(sid, &reqwest::Client::new(), &target, "feature/named")
        .await
        .unwrap();
    assert!(text.contains("now `feature/named`"), "{text}");
    assert_eq!(head(&opts.cwd), "feature/named");
    assert_eq!(
        d.store().session(&sid.to_string()).unwrap().branch,
        "feature/named"
    );

    // A reviewer never gets it.
    c.send(
        &c.start(
            Uuid::new_v4(),
            json!({ "prompt": "# Requirements review", "tools": ["review"], "review": true }),
            1,
        )
        .msg,
    );
    c.until_true(|| drv.starts().len() >= 2).await;
    assert!(drv.starts()[1].set_branch.is_none());
}
