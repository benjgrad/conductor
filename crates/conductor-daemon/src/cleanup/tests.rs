use super::*;
use crate::store::PersistedSession;
use crate::workspace::{RepoPolicy, WorkspaceOptions};
use std::process::Command;

// ------------------------------------------------------------------ the decision (pure)

const NOW: i64 = 1_000 * DAY_MS;
const RETENTION: i64 = 7 * DAY_MS;

fn done() -> Option<ServerStatus> {
    Some(ServerStatus {
        ticket_status: TicketStatus::Done,
        active: false,
    })
}

fn gate_facts() -> GateFacts {
    GateFacts {
        busy_locally: false,
        owners: vec![("s1".into(), done())],
        last_activity_ms: NOW - 10 * DAY_MS,
        now_ms: NOW,
        retention_ms: RETENTION,
    }
}

fn clean_pushed() -> GitFacts {
    GitFacts {
        tracked_change: None,
        untracked: None,
        head_on_remote: true,
    }
}

fn keep(f: &GateFacts, g: &GitFacts) -> KeepReason {
    match decide(f, g) {
        Verdict::Keep(r) => r,
        Verdict::Delete => panic!("expected keep"),
    }
}

#[test]
fn deleted_when_clean_pushed_old_and_released() {
    assert_eq!(decide(&gate_facts(), &clean_pushed()), Verdict::Delete);
    let cancelled = GateFacts {
        owners: vec![(
            "s1".into(),
            Some(ServerStatus {
                ticket_status: TicketStatus::Cancelled,
                active: false,
            }),
        )],
        ..gate_facts()
    };
    assert_eq!(decide(&cancelled, &clean_pushed()), Verdict::Delete);
}

#[test]
fn kept_with_uncommitted_changes() {
    let g = GitFacts {
        tracked_change: Some(" M src/a.rs".into()),
        ..clean_pushed()
    };
    let r = keep(&gate_facts(), &g);
    assert_eq!(r, KeepReason::TrackedChanges(" M src/a.rs".into()));
    assert_eq!(r.to_string(), "uncommitted changes ( M src/a.rs)");
}

#[test]
fn kept_with_untracked_files() {
    let g = GitFacts {
        untracked: Some("notes.txt".into()),
        ..clean_pushed()
    };
    assert_eq!(
        keep(&gate_facts(), &g),
        KeepReason::UntrackedFiles("notes.txt".into())
    );
}

#[test]
fn kept_when_head_is_on_no_remote() {
    let g = GitFacts {
        head_on_remote: false,
        ..clean_pushed()
    };
    let r = keep(&gate_facts(), &g);
    assert_eq!(r, KeepReason::NotOnRemote);
    assert!(r.to_string().contains("unpushed"));
}

#[test]
fn kept_when_newer_than_the_retention() {
    let f = GateFacts {
        last_activity_ms: NOW - 3 * DAY_MS,
        ..gate_facts()
    };
    let r = keep(&f, &clean_pushed());
    assert_eq!(
        r,
        KeepReason::TooNew {
            idle_days: 3,
            retention_days: 7
        }
    );
    assert_eq!(r.to_string(), "idle 3 days, under the 7-day retention");
    // Exactly at the retention it goes.
    let edge = GateFacts {
        last_activity_ms: NOW - RETENTION,
        ..gate_facts()
    };
    assert_eq!(decide(&edge, &clean_pushed()), Verdict::Delete);
}

#[test]
fn kept_while_the_ticket_is_open_or_active() {
    for st in [
        TicketStatus::Ready,
        TicketStatus::Claimed,
        TicketStatus::InProgress,
        TicketStatus::Failed,
    ] {
        let f = GateFacts {
            owners: vec![(
                "s1".into(),
                Some(ServerStatus {
                    ticket_status: st,
                    active: false,
                }),
            )],
            ..gate_facts()
        };
        assert_eq!(
            keep(&f, &clean_pushed()),
            KeepReason::TicketOpen {
                session: "s1".into(),
                status: st.to_string()
            }
        );
    }
    // Done, but a session of the ticket still runs on the server.
    let active = GateFacts {
        owners: vec![(
            "s1".into(),
            Some(ServerStatus {
                ticket_status: TicketStatus::Done,
                active: true,
            }),
        )],
        ..gate_facts()
    };
    assert_eq!(
        keep(&active, &clean_pushed()),
        KeepReason::TicketActive("s1".into())
    );
}

#[test]
fn kept_while_a_session_runs_here() {
    let f = GateFacts {
        busy_locally: true,
        ..gate_facts()
    };
    assert_eq!(keep(&f, &clean_pushed()), KeepReason::SessionRunning);
}

#[test]
fn kept_without_a_server_status() {
    let f = GateFacts {
        owners: vec![("s1".into(), None)],
        ..gate_facts()
    };
    assert_eq!(
        keep(&f, &clean_pushed()),
        KeepReason::NoServerStatus("s1".into())
    );
}

#[test]
fn a_reopened_worktree_is_kept_while_any_owner_is_open() {
    let f = GateFacts {
        owners: vec![
            ("old".into(), done()),
            (
                "reopen".into(),
                Some(ServerStatus {
                    ticket_status: TicketStatus::InProgress,
                    active: true,
                }),
            ),
        ],
        ..gate_facts()
    };
    assert!(matches!(
        keep(&f, &clean_pushed()),
        KeepReason::TicketOpen { session, .. } if session == "reopen"
    ));
    let none = GateFacts {
        owners: vec![],
        ..gate_facts()
    };
    assert!(matches!(
        keep(&none, &clean_pushed()),
        KeepReason::NotAWorktree(_)
    ));
}

#[test]
fn dirty_lines_split_into_tracked_and_untracked() {
    let l = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(split_dirty(&[]), (None, None));
    assert_eq!(
        split_dirty(&l(&["?? a.txt", "?? b.txt"])),
        (None, Some("a.txt".into()))
    );
    assert_eq!(
        split_dirty(&l(&["?? a.txt", " M x.rs", "hidden (h): y"])),
        (Some(" M x.rs".into()), Some("a.txt".into()))
    );
    // A git failure is never mistaken for clean.
    assert_eq!(
        split_dirty(&l(&["(git status failed: boom)"])).0.as_deref(),
        Some("(git status failed: boom)")
    );
}

#[test]
fn released_is_done_or_cancelled_and_inactive() {
    let s = |t, active| ServerStatus {
        ticket_status: t,
        active,
    };
    assert!(s(TicketStatus::Done, false).released());
    assert!(s(TicketStatus::Cancelled, false).released());
    assert!(!s(TicketStatus::Done, true).released());
    assert!(!s(TicketStatus::Failed, false).released());
}

#[test]
fn rotates_only_logs_over_the_limit() {
    let t = tempfile::tempdir().unwrap();
    let big = t.path().join("daemon.log");
    std::fs::write(&big, vec![b'x'; 2048]).unwrap();
    std::fs::write(t.path().join("small.log"), b"ok").unwrap();
    std::fs::write(t.path().join("other.txt"), vec![b'x'; 4096]).unwrap();
    let r = rotate_logs(t.path(), 1024);
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].0, big);
    assert_eq!(r[0].1, Ok(2048));
    assert_eq!(std::fs::metadata(&big).unwrap().len(), 0);
    assert_eq!(
        std::fs::metadata(t.path().join("daemon.log.1"))
            .unwrap()
            .len(),
        2048
    );
    assert_eq!(std::fs::read(t.path().join("small.log")).unwrap(), b"ok");
    assert!(rotate_logs(&t.path().join("missing"), 1).is_empty());
}

#[test]
fn sizes_and_their_text() {
    let t = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(t.path().join("a/b")).unwrap();
    std::fs::write(t.path().join("a/one"), vec![0; 100]).unwrap();
    std::fs::write(t.path().join("a/b/two"), vec![0; 50]).unwrap();
    assert_eq!(dir_size(t.path()), 150);
    assert_eq!(human_bytes(340 * MIB), "340 MB");
    assert_eq!(human_bytes(1536 * MIB), "1.5 GB");
    assert_eq!(human_bytes(1500), "2 KB");
}

// ------------------------------------------------------------------ a whole pass (real git)

// Real git repos on purpose: what is under test is the git boundary (worktree links, the fetch,
// `branch -r --contains`, `worktree remove`), which a fake would only restate.

const GIT_ID: [&str; 6] = [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "-c",
    "commit.gpgsign=false",
];

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(GIT_ID)
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("git runs");
    assert!(
        out.status.success(),
        "git {args:?} in {}: {}",
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

struct FakeServer(HashMap<Uuid, ServerStatus>);

impl StatusSource for FakeServer {
    fn statuses(&self, ids: Vec<Uuid>) -> BoxFuture<'_, HashMap<Uuid, ServerStatus>> {
        let out = ids
            .into_iter()
            .filter_map(|id| self.0.get(&id).map(|s| (id, *s)))
            .collect();
        Box::pin(async move { out })
    }
}

fn sid(n: u8) -> String {
    format!("00000000-0000-4000-8000-0000000000{n:02x}")
}

#[tokio::test]
async fn a_pass_removes_only_the_released_pushed_clean_old_worktree() {
    let t = tempfile::tempdir().unwrap();
    let tmp = t.path();
    let root = tmp.join("root");
    let remote = tmp.join("remote.git");
    std::fs::create_dir_all(&remote).unwrap();
    git(&remote, &["init", "--quiet", "--bare"]);
    let seed = tmp.join("seed");
    std::fs::create_dir_all(&seed).unwrap();
    git(&seed, &["init", "--quiet", "-b", "main"]);
    std::fs::write(seed.join("a.txt"), "a\n").unwrap();
    std::fs::write(seed.join(".gitignore"), "node_modules/\n").unwrap();
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "--quiet", "-m", "seed"]);
    git(
        &seed,
        &["push", "--quiet", remote.to_str().unwrap(), "main"],
    );
    let repos = root.join("repos");
    std::fs::create_dir_all(&repos).unwrap();
    git(
        &repos,
        &["clone", "--quiet", remote.to_str().unwrap(), "app"],
    );
    let clone = repos.join("app");

    // One worktree per case.
    let names = [
        ("removed", 1),
        ("dirty", 2),
        ("untracked", 3),
        ("unpushed", 4),
        ("new", 5),
        ("open", 6),
        ("running", 7),
        ("unknown", 8),
    ];
    let wt = |n: u8| root.join("wt").join(sid(n));
    for (case, n) in names {
        let path = wt(n);
        let branch = format!("conductor/{case}");
        git(
            &clone,
            &[
                "worktree",
                "add",
                "--quiet",
                "--no-track",
                "-b",
                &branch,
                path.to_str().unwrap(),
                "origin/main",
            ],
        );
        std::fs::write(path.join(format!("{case}.txt")), case).unwrap();
        // Ignored build output, as in a real worktree: never counts as dirty.
        std::fs::create_dir_all(path.join("node_modules/pkg")).unwrap();
        std::fs::write(path.join("node_modules/pkg/index.js"), vec![b'x'; 4096]).unwrap();
        git(&path, &["add", "."]);
        git(&path, &["commit", "--quiet", "-m", case]);
        if case != "unpushed" {
            git(&path, &["push", "--quiet", "origin", &branch]);
        }
    }
    std::fs::write(wt(2).join("a.txt"), "changed\n").unwrap();
    std::fs::write(wt(3).join("notes.txt"), "mine\n").unwrap();

    // Artifacts of the removed session, and a log over the limit.
    let artifacts = root.join("artifacts").join(sid(1)).join("attachments");
    std::fs::create_dir_all(&artifacts).unwrap();
    std::fs::write(artifacts.join("shot.png"), b"png").unwrap();
    std::fs::create_dir_all(root.join("logs")).unwrap();
    std::fs::write(root.join("logs/daemon.log"), vec![b'l'; 2 * MIB as usize]).unwrap();

    // The pass runs 30 days from now, so every mtime is old; "new" was used at that moment.
    let now = now_ms() + 30 * DAY_MS;
    let store = Arc::new(Mutex::new(
        DaemonStore::new(root.join("state/daemon.json")).unwrap(),
    ));
    store
        .lock()
        .unwrap()
        .put_session(
            &sid(5),
            PersistedSession {
                ticket_id: "t".into(),
                repo: "github.com/o/app".into(),
                worktree_path: wt(5).to_string_lossy().into_owned(),
                branch: "conductor/new".into(),
                port_range: None,
                claude_session_id: None,
                last_used_at: now - DAY_MS,
                agent: None,
                base: None,
            },
        )
        .unwrap();
    let workspace = Arc::new(Workspace::new(
        &root,
        store.clone(),
        WorkspaceOptions {
            policy: RepoPolicy {
                allow_local_repos: true,
                allowed_repo_hosts: vec![],
            },
            ..Default::default()
        },
    ));
    let mut server = HashMap::new();
    for n in 1..=7 {
        let ticket_status = if n == 6 {
            TicketStatus::InProgress
        } else {
            TicketStatus::Done
        };
        server.insert(
            Uuid::parse_str(&sid(n)).unwrap(),
            ServerStatus {
                ticket_status,
                active: n == 6,
            },
        );
    }
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = lines.clone();
    let debug_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let running = sid(7);
    let ctx = PassCtx {
        root: root.clone(),
        workspace,
        store,
        config: CleanupConfig {
            log_max_mb: 1,
            ..CleanupConfig::default()
        },
        trigger: CleanupTrigger::Scheduled,
        now_ms: now,
        busy: Arc::new(move |owners: &[String]| owners.contains(&running)),
        log: Arc::new(move |m: &str| sink.lock().unwrap().push(m.to_string())),
        debug: {
            let sink = debug_lines.clone();
            Arc::new(move |m: &str| sink.lock().unwrap().push(m.to_string()))
        },
    };
    let report = run_pass(&ctx, &FakeServer(server)).await;
    let log = lines.lock().unwrap().join("\n");
    // The ticket's "manual run": `cargo test -p conductor-daemon a_pass_removes -- --nocapture`.
    println!("{log}");

    let kept = |n: u8| match report.worktrees.get(&format!("wt/{}", sid(n))) {
        Some(WorktreeOutcome::Kept(r)) => r.clone(),
        other => panic!("wt {n}: {other:?}\n{log}"),
    };
    assert!(
        matches!(report.worktrees.get(&format!("wt/{}", sid(1))), Some(WorktreeOutcome::Removed { bytes }) if *bytes > 4096),
        "{log}"
    );
    assert!(!wt(1).exists());
    assert!(matches!(kept(2), KeepReason::TrackedChanges(l) if l.contains("a.txt")));
    assert_eq!(kept(3), KeepReason::UntrackedFiles("notes.txt".into()));
    assert_eq!(kept(4), KeepReason::NotOnRemote);
    assert!(matches!(kept(5), KeepReason::TooNew { idle_days: 1, .. }));
    assert!(matches!(kept(6), KeepReason::TicketOpen { .. }));
    assert_eq!(kept(7), KeepReason::SessionRunning);
    assert_eq!(kept(8), KeepReason::NoServerStatus(sid(8)));
    for n in 2..=8 {
        assert!(wt(n).join(".git").exists(), "wt {n} must stay");
    }
    assert_eq!((report.removed(), report.kept()), (1, 7));
    // Gone from git's list too; its branch is kept, so a reopen can check it out again.
    let list = git(&clone, &["worktree", "list", "--porcelain"]);
    assert!(!list.contains(&sid(1)), "{list}");
    assert!(list.contains(&sid(2)), "{list}");
    assert!(!git(&clone, &["branch", "--list", "conductor/removed"]).is_empty());
    // Artifacts of the released session, and the big log.
    assert!(!root.join("artifacts").join(sid(1)).exists());
    assert_eq!(report.artifacts_removed, 1);
    assert_eq!(report.logs_rotated, 1);
    assert_eq!(
        std::fs::metadata(root.join("logs/daemon.log"))
            .unwrap()
            .len(),
        0
    );
    // The log says what went and why the rest stayed.
    assert!(
        log.contains(&format!("cleanup: removed wt/{}", sid(1))),
        "{log}"
    );
    // Why each one stayed goes to the debug sink; the log gets one line with the reasons counted.
    let debug = debug_lines.lock().unwrap().join("\n");
    assert!(debug.contains("HEAD is on no remote branch"), "{debug}");
    assert!(!log.contains("cleanup: kept wt/"), "{log}");
    assert!(
        log.contains(
            "cleanup: removed 1 worktrees and 1 artifact dirs, kept 7 (1 no server status, \
             1 not on a remote, 1 running here, 1 ticket open, 1 too new, 1 uncommitted changes, \
             1 untracked files), freed "
        ),
        "{log}"
    );
    assert!(report.freed_bytes > 4096);
    assert_eq!(report.wire()["removed"], 1);
    assert_eq!(report.wire()["trigger"], "scheduled");
}
