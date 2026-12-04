//! 07 §Worktree cleanup: the pass's wiring in the daemon (scheduling, `worktree_status_request`
//! and its reply, `heartbeat.disk`). The decision and the git work are `cleanup::tests`.

use super::*;
use conductor_protocol::{TicketStatus, WorktreeStatusPayload, WorktreeStatusPayloadSessionsItem};

fn status_request_ids(c: &Ctx) -> Vec<(Uuid, Vec<Uuid>)> {
    c.orch
        .received()
        .into_iter()
        .filter_map(|m| match m {
            DaemonToOrchestrator::WorktreeStatusRequest { payload, .. } => {
                Some((payload.request_id, payload.session_ids))
            }
            _ => None,
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pass_asks_the_server_and_its_result_goes_into_the_heartbeat() {
    let c = Ctx::new().await;
    // A worktree dir the server will call done: still kept (it was just made, and it isn't a
    // git worktree), but the pass asks about it and reports.
    let sid = Uuid::new_v4();
    std::fs::create_dir_all(c.root().join("wt").join(sid.to_string())).unwrap();
    let logs = Logs::default();
    c.make(
        driver(complete(json!({}))),
        Make {
            cleanup_delay_ms: Some(50),
            logs: Some(logs.clone()),
            ..Make::default()
        },
    );
    c.registered_and_asked().await;
    let (request_id, ids) = c.until(|| status_request_ids(&c).into_iter().next()).await;
    assert_eq!(ids, vec![sid]);
    c.send(&OrchestratorToDaemon::WorktreeStatus {
        fencing_token: (),
        msg_id: Uuid::new_v4(),
        seq: (),
        session_id: (),
        payload: WorktreeStatusPayload {
            request_id,
            sessions: vec![WorktreeStatusPayloadSessionsItem {
                session_id: sid,
                ticket_status: TicketStatus::Done,
                active: false,
            }],
        },
    });
    c.until_true(|| {
        logs.lines()
            .iter()
            .any(|l| l.starts_with("cleanup: removed 0 worktrees"))
    })
    .await;
    let lines = logs.lines();
    // One summary line with the reasons counted; the per-worktree line is debug only.
    assert!(
        lines
            .iter()
            .any(|l| l.starts_with("cleanup: removed 0 worktrees and 0 artifact dirs, kept 1 (1 ")),
        "{lines:?}"
    );
    assert!(
        !lines.iter().any(|l| l.contains(&format!("kept wt/{sid}"))),
        "{lines:?}"
    );
    assert!(c.root().join("wt").join(sid.to_string()).exists());
    // The next heartbeat carries the disk and the pass.
    let disk = c
        .until(|| {
            c.of_type("heartbeat")
                .into_iter()
                .filter_map(|h| h["payload"]["disk"].as_object().cloned())
                .find(|d| d.contains_key("last_cleanup"))
        })
        .await;
    assert_eq!(disk["total_mb"], 100_000);
    assert_eq!(disk["low"], false);
    assert_eq!(disk["last_cleanup"]["trigger"], "scheduled");
    assert_eq!(disk["last_cleanup"]["removed"], 0);
    assert_eq!(disk["last_cleanup"]["kept"], 1);
    c.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn low_disk_runs_a_pass_early_and_says_so_in_the_heartbeat() {
    let c = Ctx::new().await;
    // 5 GB free of 100 GB: under the default 10 %.
    c.resources.lock().unwrap().disk_free_mb = 5_000;
    let logs = Logs::default();
    c.make(
        driver(complete(json!({}))),
        Make {
            // Never scheduled in this test: only the low disk can start it.
            cleanup_delay_ms: Some(3_600_000),
            logs: Some(logs.clone()),
            ..Make::default()
        },
    );
    c.registered_and_asked().await;
    let hb = c.until(|| c.of_type("heartbeat").into_iter().next()).await;
    assert_eq!(hb["payload"]["disk"]["low"], true);
    c.until_true(|| {
        logs.lines()
            .iter()
            .any(|l| l.contains("(trigger disk_low)"))
    })
    .await;
    assert!(
        logs.lines()
            .iter()
            .any(|l| l.contains("free disk is 5000 MB of 100000 MB"))
    );
    // Nothing to ask about: no worktrees, so no request.
    assert!(status_request_ids(&c).is_empty());
    c.done().await;
}
