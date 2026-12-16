//! ADR-0050, Rust only: `precheck_job` dispatch. The command runs through the (fake) command
//! runner: the process boundary is `commands::precheck`'s own tests.

use super::*;
use crate::commands::fake_runner::FakeCommandScript;

fn job(cid: Uuid, cmd: &str) -> OrchestratorToDaemon {
    machine_msg(
        "precheck_job",
        json!({
            "command_id": cid,
            "job_id": Uuid::new_v4(),
            "cmd": cmd,
            "timeout_ms": 10_000,
            "env": {
                "CONDUCTOR_SCHEDULE_ID": "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f",
                "CONDUCTOR_SCHEDULED_FOR": "2026-12-15T15:00:00.000Z",
                "CONDUCTOR_LAST_RUN_AT": "2026-12-15T14:30:00.000Z",
            },
        }),
    )
}

fn results(c: &Ctx) -> Vec<Value> {
    c.of_type("precheck_result")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_precheck_is_acked_then_its_result_is_a_durable_machine_level_frame() {
    let c = Ctx::new().await;
    let runner = FakeCommandRunner::new(2, true).script(
        "find-work",
        FakeCommandScript::exit(0).output("PR 7 thread 1\n"),
    );
    c.make(
        driver(complete(json!({}))),
        Make {
            runner: Some(runner.clone()),
            ..Make::default()
        },
    );
    c.registered_and_asked().await;
    let cid = Uuid::new_v4();
    c.send(&job(cid, "find-work"));
    assert_eq!(
        c.ack(cid).await,
        json!({ "command_id": cid, "accepted": true })
    );
    let ack = &c.ack_frames(cid)[0];
    assert_eq!(ack["session_id"], Value::Null);
    assert_eq!(ack["fencing_token"], Value::Null);
    let r = c.until_for(15_000, || results(&c).into_iter().next()).await;
    assert!(r["seq"].is_i64());
    assert_eq!(r["session_id"], Value::Null);
    assert_eq!(r["payload"]["command_id"], json!(cid));
    assert_eq!(r["payload"]["exit_code"], 0);
    assert_eq!(r["payload"]["stdout"], "PR 7 thread 1\n");
    // The command got the job's environment and ran in a private directory, removed after.
    let call = runner
        .calls()
        .into_iter()
        .find(|o| o.cmd == "find-work")
        .unwrap();
    assert_eq!(
        call.env.get("CONDUCTOR_LAST_RUN_AT").map(String::as_str),
        Some("2026-12-15T14:30:00.000Z")
    );
    assert!(
        call.cwd.starts_with(c.tmp.as_path()) || call.cwd.to_string_lossy().contains("precheck-")
    );
    assert!(!call.cwd.exists());
    c.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_re_sent_precheck_is_re_acked_and_not_re_run() {
    let c = Ctx::new().await;
    let runner = FakeCommandRunner::new(2, true);
    c.make(
        driver(complete(json!({}))),
        Make {
            runner: Some(runner.clone()),
            ..Make::default()
        },
    );
    c.registered_and_asked().await;
    let cid = Uuid::new_v4();
    let m = job(cid, "true");
    c.send(&m);
    c.until_for(15_000, || results(&c).into_iter().next()).await;
    c.send(&m);
    c.until_true(|| c.acks(cid).len() == 2).await;
    assert!(c.acks(cid).iter().all(|a| a.accepted));
    wait_ms(300).await;
    assert_eq!(results(&c).len(), 1);
    assert_eq!(runner.calls().iter().filter(|o| o.cmd == "true").count(), 1);
    c.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failing_precheck_reports_its_exit_code() {
    let c = Ctx::new().await;
    let runner = FakeCommandRunner::new(2, true).script("gh-broken", FakeCommandScript::exit(4));
    c.make(
        driver(complete(json!({}))),
        Make {
            runner: Some(runner),
            ..Make::default()
        },
    );
    c.registered_and_asked().await;
    let cid = Uuid::new_v4();
    c.send(&job(cid, "gh-broken"));
    let r = c.until_for(15_000, || results(&c).into_iter().next()).await;
    assert_eq!(r["payload"]["exit_code"], 4);
    c.done().await;
}
