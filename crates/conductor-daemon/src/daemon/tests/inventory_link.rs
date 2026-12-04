//! `inventory/report.test.ts › daemon inventory over the link (M2-T10)`.
//!
//! SIGHUP itself is `main`'s (MR-T13); the daemon watches the portable twin, the
//! `<root>/state/rescan` trigger file (MW-T09), which `rescan` writes and SIGHUP stands for.

use super::*;
use crate::inventory::report::{inventory_hash, request_rescan};
use conductor_protocol::{Capability, InventoryRepo, WorkingCopyMode};

fn repo() -> InventoryRepo {
    InventoryRepo {
        path: "/Users/ben/code/app".try_into().unwrap(),
        remote: Some("github.com/org/app".into()),
        default_branch: "main".try_into().unwrap(),
        head_commit: "a".repeat(40).as_str().try_into().unwrap(),
        mode: WorkingCopyMode::Reference,
    }
}

fn gh() -> Capability {
    Capability::Cli {
        name: "gh".try_into().unwrap(),
        version: Some("2.50.0".into()),
        authed: true,
    }
}

fn slack() -> Capability {
    Capability::Mcp {
        name: "slack".try_into().unwrap(),
    }
}

/// A scan whose result the test can change.
fn scan_of(cell: Arc<Mutex<InventoryScan>>) -> ScanFn {
    Arc::new(move || {
        let s = cell.lock().unwrap().clone();
        async move { Ok(s) }.boxed()
    })
}

fn start(c: &Ctx, cell: Arc<Mutex<InventoryScan>>) -> Daemon {
    c.make(
        Arc::new(FakeClaudeDriver::new(FakeClaudeScript::new(vec![]))),
        Make {
            max_sessions: Some("1"),
            scan: Some(scan_of(cell)),
            ..Make::default()
        },
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sent_after_registered_before_request_work_with_the_legacy_repo_inventory_too() {
    let c = Ctx::new().await;
    let scan = InventoryScan {
        repos: vec![repo()],
        capabilities: vec![gh()],
        git_identity_missing: false,
    };
    start(&c, Arc::new(Mutex::new(scan.clone())));
    c.registered_and_asked().await;
    let types = c.types();
    let at = |t: &str| types.iter().position(|x| x == t).unwrap();
    assert!(at("inventory") > at("register"));
    assert!(at("inventory") < at("request_work"));
    assert!(types.iter().any(|t| t == "repo_inventory")); // TD-110 until M2-T21
    let inv = &c.of_type("inventory")[0]["payload"];
    assert_eq!(
        *inv,
        json!({
            "repos": [serde_json::to_value(repo()).unwrap()],
            "capabilities": [serde_json::to_value(gh()).unwrap()],
            "hash": inventory_hash(&scan),
            "git_identity_missing": false,
        })
    );
    assert_eq!(
        c.of_type("request_work")[0]["payload"]["repos_digest"],
        inv["hash"]
    );
    c.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn not_re_sent_when_unchanged_re_sent_on_sighup_after_a_change() {
    let c = Ctx::new().await;
    let cell = Arc::new(Mutex::new(InventoryScan {
        repos: vec![repo()],
        capabilities: vec![gh()],
        git_identity_missing: false,
    }));
    let d = start(&c, cell.clone());
    c.until(|| c.of_type("inventory").into_iter().next()).await;
    d.rescan_inventory().await;
    assert_eq!(c.of_type("inventory").len(), 1);

    // The rescan trigger (SIGHUP's twin): still one inventory (nothing changed).
    request_rescan(d.config().root_dir.as_path()).unwrap();
    let trigger = crate::inventory::report::rescan_trigger_path(&d.config().root_dir);
    c.until_true(|| !trigger.exists()).await;
    d.rescan_inventory().await;
    assert_eq!(c.of_type("inventory").len(), 1);

    *cell.lock().unwrap() = InventoryScan {
        repos: vec![repo()],
        capabilities: vec![gh(), slack()],
        git_identity_missing: false,
    };
    request_rescan(d.config().root_dir.as_path()).unwrap();
    let second = c.until(|| c.of_type("inventory").get(1).cloned()).await;
    assert_eq!(
        second["payload"]["capabilities"],
        json!([
            serde_json::to_value(gh()).unwrap(),
            serde_json::to_value(slack()).unwrap()
        ])
    );
    assert_ne!(
        second["payload"]["hash"],
        c.of_type("inventory")[0]["payload"]["hash"]
    );
    c.done().await;
}

/// PC115: the link starts before the scan, and the inventory a previous run saved under
/// `<root>/state` goes out right after `registered` while this start's (slow) scan runs; the
/// fresh one follows when it differs. `<root>/state/phase.json` says scanning, then ready.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_saved_inventory_is_sent_on_connect_before_the_scan_finishes() {
    use crate::inventory::cache::{CACHE_VERSION, PersistedInventory, save};
    use crate::inventory::report::inventory_payload;
    use crate::phase::{Phase, read_phase};
    let c = Ctx::new().await;
    let old = InventoryScan {
        repos: vec![repo()],
        capabilities: vec![gh()],
        git_identity_missing: false,
    };
    let fresh = InventoryScan {
        capabilities: vec![gh(), slack()],
        ..old.clone()
    };
    // The root as the daemon makes it (owner-only), holding a previous run's inventory.
    crate::platform::mkdir_private(&c.root()).unwrap();
    save(
        &c.root(),
        &PersistedInventory {
            version: CACHE_VERSION,
            scanned_at_ms: 0,
            payload: Some(inventory_payload(&old)),
            scan: Default::default(),
        },
    )
    .unwrap();
    let gate = Arc::new(tokio::sync::Notify::new());
    let scan: ScanFn = {
        let (gate, fresh) = (gate.clone(), fresh.clone());
        Arc::new(move || {
            let (gate, fresh) = (gate.clone(), fresh.clone());
            async move {
                gate.notified().await;
                Ok(fresh)
            }
            .boxed()
        })
    };
    c.make(
        Arc::new(FakeClaudeDriver::new(FakeClaudeScript::new(vec![]))),
        Make {
            max_sessions: Some("1"),
            scan: Some(scan),
            ..Make::default()
        },
    );
    // Registered and asking for work while the scan is still blocked.
    c.registered_and_asked().await;
    let first = c.of_type("inventory");
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["payload"]["hash"], inventory_hash(&old));
    assert_eq!(read_phase(&c.root()).unwrap().phase, Phase::Scanning);

    gate.notify_one();
    let second = c.until(|| c.of_type("inventory").get(1).cloned()).await;
    assert_eq!(second["payload"]["hash"], inventory_hash(&fresh));
    c.until_true(|| read_phase(&c.root()).is_some_and(|p| p.phase == Phase::Ready))
        .await;
    c.done().await;
}
