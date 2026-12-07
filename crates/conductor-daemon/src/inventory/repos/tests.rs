//! Port of `inventory/repos.test.ts` (M2-T10 acceptance): the repo scanner on a temp tree with real
//! git. Real git, because what is under test is how the scanner drives git (refs, remotes, and the
//! hardening that keeps a planted hook or fsmonitor from running).

use super::*;
use crate::actions::open_pr::tests::{git, ps, try_symlink};
use crate::inventory::gitfiles::{self, RealFs};
use std::sync::Mutex;
use std::time::{Duration, Instant};

struct Tree {
    _t: tempfile::TempDir,
    tmp: PathBuf,
    root: PathBuf,
}

fn tree() -> Tree {
    let t = tempfile::tempdir().unwrap();
    let tmp = realpath(t.path()).unwrap();
    let root = tmp.join("code");
    std::fs::create_dir(&root).unwrap();
    Tree { _t: t, tmp, root }
}

/// A repo with one commit at `dir` (created), optional origin URL.
fn repo(dir: &Path, origin: Option<&str>, branch: &str) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "--quiet", "-b", branch]);
    std::fs::write(dir.join("README.md"), "x\n").unwrap();
    git(dir, &["add", "."]);
    git(
        dir,
        &[
            "-c",
            "user.email=t@localhost",
            "-c",
            "user.name=t",
            "commit",
            "--quiet",
            "-m",
            "init",
        ],
    );
    if let Some(o) = origin {
        git(dir, &["remote", "add", "origin", o]);
    }
    dir.to_path_buf()
}

fn main_repo(dir: &Path) -> PathBuf {
    repo(dir, None, "main")
}

fn opts(roots: &[&Path]) -> ScanReposOptions {
    ScanReposOptions::new(roots.iter().map(|p| p.to_path_buf()).collect())
}

fn paths(repos: &[InventoryRepo]) -> Vec<String> {
    repos.iter().map(|r| r.path.to_string()).collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort_by(|a, b| js_str_cmp(a, b));
    v
}

fn remote_of(repos: &[InventoryRepo], p: &Path) -> Option<Option<String>> {
    repos
        .iter()
        .find(|r| r.path.as_str() == ps(p))
        .map(|r| r.remote.clone())
}

#[tokio::test]
async fn finds_repos_at_depth_1_to_6_not_7() {
    let t = tree();
    let r = &t.root;
    let deep = |top: &str, n: usize| {
        let mut p = r.join(top);
        for _ in 1..n {
            p = p.join("x");
        }
        p
    };
    let want = sorted(
        [
            main_repo(&deep("a", 1)),
            main_repo(&deep("b", 2)),
            main_repo(&deep("d", 4)),
            // e.g. ~/Documents/code/github.com/org/repo under a home-dir root
            main_repo(&deep("e", 5)),
            main_repo(&deep("f", 6)),
        ]
        .iter()
        .map(|p| ps(p))
        .collect(),
    );
    main_repo(&deep("g", 7));
    let found: Vec<String> = find_work_trees(std::slice::from_ref(r), &no_log())
        .iter()
        .map(|p| ps(p))
        .collect();
    assert_eq!(sorted(found), want);
    assert_eq!(paths(&scan_repos(&opts(&[r])).await), want);
}

#[tokio::test]
async fn skips_node_modules_dot_directories_and_symlinks() {
    let t = tree();
    let r = &t.root;
    let real = main_repo(&r.join("real"));
    main_repo(&r.join("node_modules").join("pkg"));
    main_repo(&r.join(".cache").join("hidden"));
    let outside = main_repo(&t.tmp.join("outside").join("linked"));
    let linked = try_symlink(&t.tmp.join("outside"), &r.join("via-dir-link")).is_some()
        && try_symlink(&outside, &r.join("repo-link")).is_some();
    if !linked {
        eprintln!("symlink half skipped");
    }
    assert_eq!(
        find_work_trees(std::slice::from_ref(r), &no_log()),
        vec![real.clone()]
    );
    assert_eq!(paths(&scan_repos(&opts(&[r])).await), vec![ps(&real)]);
}

#[tokio::test]
async fn canonicalises_origin_and_no_origin_is_null() {
    let t = tree();
    let r = &t.root;
    let scp = repo(&r.join("scp"), Some("git@github.com:org/app.git"), "main");
    let https = repo(&r.join("https"), Some("https://github.com/org/app"), "main");
    let upper = repo(
        &r.join("upper"),
        Some("https://GitHub.com/Org/App.git"),
        "main",
    );
    let none = main_repo(&r.join("none"));
    let repos = scan_repos(&opts(&[r])).await;
    assert_eq!(
        remote_of(&repos, &scp),
        Some(Some("github.com/org/app".into()))
    );
    assert_eq!(
        remote_of(&repos, &https),
        Some(Some("github.com/org/app".into()))
    );
    assert_eq!(
        remote_of(&repos, &upper),
        Some(Some("github.com/Org/App".into()))
    );
    assert_eq!(remote_of(&repos, &none), Some(None));
    for x in &repos {
        assert_eq!(
            inventory_repo_problem(
                &x.path,
                x.remote.as_deref(),
                &x.default_branch,
                &x.head_commit
            ),
            None
        );
    }
}

#[tokio::test]
async fn a_remote_that_is_not_canonical_is_null_for_that_repo_only() {
    let t = tree();
    let r = &t.root;
    let file = repo(&r.join("file"), Some("file:///srv/git/app.git"), "main");
    // `git://` (http:// names a remote since the reso fix: an_http_origin_names_the_same_repo_as_https).
    let http = repo(&r.join("http"), Some("git://github.com/org/app"), "main");
    let port = repo(
        &r.join("port"),
        Some("ssh://git@github.com:22/org/app.git"),
        "main",
    );
    let good = repo(&r.join("good"), Some("git@github.com:org/good.git"), "main");
    let repos = scan_repos(&opts(&[r])).await;
    assert_eq!(repos.len(), 4);
    assert_eq!(remote_of(&repos, &file), Some(None));
    assert_eq!(remote_of(&repos, &http), Some(None));
    assert_eq!(remote_of(&repos, &port), Some(None));
    assert_eq!(
        remote_of(&repos, &good),
        Some(Some("github.com/org/good".into()))
    );
}

#[tokio::test]
async fn allowed_repo_hosts_another_host_is_reported_with_remote_null() {
    let t = tree();
    let r = &t.root;
    let gl = repo(&r.join("gl"), Some("git@gitlab.com:org/app.git"), "main");
    let gh = repo(&r.join("gh"), Some("git@github.com:org/app.git"), "main");
    let mut o = opts(&[r]);
    o.allowed_repo_hosts = vec!["github.com".into()];
    let repos = scan_repos(&o).await;
    assert_eq!(remote_of(&repos, &gl), Some(None));
    assert_eq!(
        remote_of(&repos, &gh),
        Some(Some("github.com/org/app".into()))
    );
    assert_eq!(
        canonical_remote("git@gitlab.com:org/app.git", &[]).as_deref(),
        Some("gitlab.com/org/app")
    );
    // Hosts compare case-insensitively.
    assert_eq!(
        canonical_remote("git@github.com:org/app.git", &["GitHub.com".into()]).as_deref(),
        Some("github.com/org/app")
    );
}

#[test]
fn an_http_origin_names_the_same_repo_as_https() {
    // The reso bug: an `http://` origin was refused, so the repo had no remote and was never
    // routed to.
    assert_eq!(
        canonical_remote("http://github.com/benjgrad/reso", &[]).as_deref(),
        Some("github.com/benjgrad/reso")
    );
    assert_eq!(
        canonical_remote(" HTTP://GitHub.com/Org/App.git/\n", &[]).as_deref(),
        Some("github.com/Org/App")
    );
    // Every https rule still applies.
    for refused in [
        "http://tok@github.com/org/app",
        "http://github.com:80/org/app",
        "http://github.com/app",
        "git://github.com/org/app",
        "http:/github.com/org/app",
    ] {
        assert_eq!(canonical_remote(refused, &[]), None, "{refused}");
    }
    assert_eq!(
        canonical_remote("http://gitlab.com/org/app", &["github.com".into()]),
        None
    );
}

#[test]
fn redact_url_hides_userinfo() {
    assert_eq!(
        redact_url("https://x-access-token:s3cret@github.com/org/app"),
        "https://***@github.com/org/app"
    );
    assert_eq!(
        redact_url("git://github.com/org/app@x"),
        "git://github.com/org/app@x"
    );
    assert_eq!(
        redact_url("git@github.com:org/app"),
        "git@github.com:org/app"
    );
}

#[tokio::test]
async fn an_origin_that_names_no_remote_is_logged_redacted() {
    let t = tree();
    let r = &t.root;
    let http = repo(&r.join("http"), Some("http://github.com/org/app"), "main");
    let git_scheme = repo(&r.join("gitp"), Some("git://github.com/org/b"), "main");
    let tok = repo(
        &r.join("tok"),
        Some("https://tok:s3cret@github.com/org/c"),
        "main",
    );
    let none = repo(&r.join("none"), None, "main");
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let mut o = opts(&[r]);
    let sink = logs.clone();
    o.log = Arc::new(move |m| sink.lock().unwrap().push(m.to_string()));
    let repos = scan_repos(&o).await;
    assert_eq!(
        remote_of(&repos, &http),
        Some(Some("github.com/org/app".into()))
    );
    assert_eq!(remote_of(&repos, &git_scheme), Some(None));
    assert_eq!(remote_of(&repos, &tok), Some(None));
    assert_eq!(remote_of(&repos, &none), Some(None));
    let log = logs.lock().unwrap().join("\n");
    assert!(
        log.contains(&format!(
            "inventory: {} has origin git://github.com/org/b",
            ps(&git_scheme)
        )),
        "{log}"
    );
    assert!(log.contains("isn't a routable remote"), "{log}");
    assert!(log.contains("https://***@github.com/org/c"), "{log}");
    assert!(!log.contains("s3cret") && !log.contains("tok:"), "{log}");
    // No origin, and a routable one: nothing to say.
    assert!(!log.contains(&ps(&none)), "{log}");
    assert!(!log.contains(&ps(&http)), "{log}");
}

#[tokio::test]
async fn a_repo_without_commits_is_not_reported() {
    let t = tree();
    let empty = t.root.join("empty");
    std::fs::create_dir(&empty).unwrap();
    git(&empty, &["init", "--quiet"]);
    assert_eq!(scan_repos(&opts(&[&t.root])).await, vec![]);
}

#[tokio::test]
async fn default_branch_head_commit_and_mode() {
    let t = tree();
    let r = &t.root;
    let upstream = repo(&t.tmp.join("upstream"), None, "trunk");
    let cloned = r.join("cloned");
    git(&t.tmp, &["clone", "--quiet", &ps(&upstream), &ps(&cloned)]);
    let master = repo(&r.join("m"), None, "master");
    let main = main_repo(&r.join("n"));
    let mut o = opts(&[r]);
    o.modes.insert(ps(&main), WorkingCopyMode::Checkout);
    let repos = scan_repos(&o).await;
    let by = |p: &Path| repos.iter().find(|x| x.path.as_str() == ps(p)).unwrap();
    assert_eq!(by(&cloned).default_branch.as_str(), "trunk");
    assert_eq!(by(&master).default_branch.as_str(), "master");
    assert_eq!(by(&main).default_branch.as_str(), "main");
    assert_eq!(
        by(&main).head_commit.as_str(),
        git(&main, &["rev-parse", "HEAD"]).trim()
    );
    assert_eq!(by(&main).mode, WorkingCopyMode::Checkout);
    assert_eq!(by(&master).mode, WorkingCopyMode::Reference);
}

#[tokio::test]
async fn a_planted_hook_hooks_path_or_fsmonitor_never_runs() {
    let t = tree();
    let r = repo(
        &t.root.join("evil"),
        Some("git@github.com:org/evil.git"),
        "main",
    );
    let marker = t.tmp.join("pwned");
    let script = format!("#!/bin/sh\ntouch '{}'\n", ps(&marker).replace('\\', "/"));
    let exec_file = |p: &Path| {
        std::fs::write(p, &script).unwrap();
        platform::fs::set_executable(p).unwrap();
    };
    for h in [
        "post-checkout",
        "post-index-change",
        "reference-transaction",
    ] {
        exec_file(&r.join(".git").join("hooks").join(h));
    }
    let evil_hooks = t.tmp.join("evil-hooks");
    std::fs::create_dir(&evil_hooks).unwrap();
    exec_file(&evil_hooks.join("post-checkout"));
    exec_file(&t.tmp.join("fsmon.sh"));
    git(&r, &["config", "core.hooksPath", &ps(&evil_hooks)]);
    git(
        &r,
        &["config", "core.fsmonitor", &ps(&t.tmp.join("fsmon.sh"))],
    );
    let repos = scan_repos(&opts(&[&t.root])).await;
    assert_eq!(paths(&repos), vec![ps(&r)]);
    assert!(!marker.exists(), "a planted hook ran");
}

#[tokio::test]
async fn test_remote_aliases_give_a_local_repo_a_canonical_remote() {
    let t = tree();
    let r = main_repo(&t.root.join("fixture"));
    let mut o = opts(&[&t.root]);
    o.test_remote_aliases
        .insert(r.clone(), "github.com/benjgrad/fixture-app".into());
    let repos = scan_repos(&o).await;
    assert_eq!(
        repos[0].remote.as_deref(),
        Some("github.com/benjgrad/fixture-app")
    );
}

#[tokio::test]
async fn a_missing_root_is_skipped_the_others_still_scanned() {
    let t = tree();
    let r = main_repo(&t.root.join("ok"));
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let mut o = opts(&[&t.tmp.join("nope"), &t.root]);
    let sink = logs.clone();
    o.log = Arc::new(move |m| sink.lock().unwrap().push(m.to_string()));
    let repos = scan_repos(&o).await;
    assert_eq!(paths(&repos), vec![ps(&r)]);
    assert!(logs.lock().unwrap().join("\n").contains("nope"));
}

#[test]
fn inventory_absolute_path_is_the_shared_rule() {
    for ok in ["/a", "/Users/x/code", "C:\\code\\app", "c:/code/app"] {
        assert!(is_inventory_absolute_path(ok), "{ok}");
    }
    for bad in [
        "/",
        "",
        "a/b",
        "//srv/share",
        "/a/../b",
        "/a/./b",
        "C:foo",
        "C:\\a\\..\\b",
        "C:\\a:b",
        "\\\\srv\\share",
        "/a\0b",
    ] {
        assert!(!is_inventory_absolute_path(bad), "{bad:?}");
    }
}

#[test]
fn repo_problems_name_the_field() {
    let sha = "a".repeat(40);
    assert_eq!(inventory_repo_problem("/a", None, "main", &sha), None);
    assert!(
        inventory_repo_problem("/a", Some("nope"), "main", &sha)
            .unwrap()
            .starts_with("remote")
    );
    for b in ["", "-x", "a..b", "a b", &"x".repeat(256)] {
        assert!(
            inventory_repo_problem("/a", None, b, &sha)
                .unwrap()
                .starts_with("default_branch"),
            "{b:?}"
        );
    }
    assert!(
        inventory_repo_problem("/a", None, "main", "abc")
            .unwrap()
            .starts_with("head_commit")
    );
    assert!(inventory_repo_problem("/a", None, "main", &"0".repeat(64)).is_none());
}

#[test]
fn js_str_cmp_is_utf16_order() {
    use std::cmp::Ordering;
    // U+FF01 sorts after U+1F600 in UTF-16 (0xFF01 > 0xD83D), before it in UTF-8 bytes.
    assert_eq!(js_str_cmp("\u{ff01}", "\u{1f600}"), Ordering::Greater);
    assert!("\u{ff01}".as_bytes() < "\u{1f600}".as_bytes());
    assert_eq!(js_str_cmp("a", "b"), Ordering::Less);
}

// ------------------------------------------------------------ the cheap walk (2026-12-04, PC115)

const OID: &str = "1111111111111111111111111111111111111111";

/// What a scan touched, on the real file system. `old_clock` reports every mtime as long ago, so
/// the incremental cache treats what it saw as settled (no racy re-reads).
#[derive(Default)]
struct RecordingFs {
    old_clock: bool,
    listed: Mutex<Vec<PathBuf>>,
    read: Mutex<Vec<PathBuf>>,
    statted: Mutex<Vec<PathBuf>>,
}

impl ScanFs for RecordingFs {
    fn lstat(&self, p: &Path) -> std::io::Result<gitfiles::Meta> {
        self.statted.lock().unwrap().push(p.to_path_buf());
        let mut m = RealFs.lstat(p)?;
        if self.old_clock {
            m.mtime_ms = 1_000;
        }
        Ok(m)
    }
    fn read_dir_dirs(&self, p: &Path) -> std::io::Result<Vec<String>> {
        self.listed.lock().unwrap().push(p.to_path_buf());
        RealFs.read_dir_dirs(p)
    }
    fn read_to_string(&self, p: &Path) -> std::io::Result<String> {
        self.read.lock().unwrap().push(p.to_path_buf());
        RealFs.read_to_string(p)
    }
}

impl RecordingFs {
    fn touched(&self) -> Vec<PathBuf> {
        let mut v = self.listed.lock().unwrap().clone();
        v.extend(self.read.lock().unwrap().iter().cloned());
        v.extend(self.statted.lock().unwrap().iter().cloned());
        v
    }
    fn clear(&self) {
        self.listed.lock().unwrap().clear();
        self.read.lock().unwrap().clear();
        self.statted.lock().unwrap().clear();
    }
}

fn put(p: &Path, text: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

/// A main checkout made from files (no git process): `.git` with HEAD on main and an origin.
fn file_repo(dir: &Path, name: &str) {
    let g = dir.join(".git");
    put(&g.join("HEAD"), "ref: refs/heads/main\n");
    put(&g.join("refs/heads/main"), &format!("{OID}\n"));
    put(
        &g.join("config"),
        &format!(
            "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = https://github.com/acme/{name}.git\n"
        ),
    );
}

/// `git worktree add <wt>` from `main`, made from files, with a big node_modules in it.
fn file_worktree(main: &Path, wt: &Path, name: &str) {
    let wg = main.join(".git").join("worktrees").join(name);
    put(&wg.join("commondir"), "../..\n");
    put(&wg.join("HEAD"), &format!("{OID}\n"));
    put(&wt.join(".git"), &format!("gitdir: {}\n", ps(&wg)));
    heavy(&wt.join("node_modules"));
    // A nested checkout inside the worktree: never found, the worktree is never entered.
    file_repo(&wt.join("vendor").join("inner"), "inner");
}

/// A folder with many sub-folders, to make a walk into it costly and visible.
fn heavy(dir: &Path) {
    for i in 0..20 {
        std::fs::create_dir_all(dir.join(format!("pkg{i}")).join("lib").join("deep")).unwrap();
    }
}

#[tokio::test]
async fn linked_worktrees_fold_into_their_main_repo_and_are_never_entered() {
    let t = tree();
    let r = &t.root;
    // N = 5 main repos (two hold their own node_modules).
    let mains: Vec<PathBuf> = (0..5)
        .map(|i| {
            let d = r.join(format!("repo{i}"));
            file_repo(&d, &format!("repo{i}"));
            d
        })
        .collect();
    heavy(&mains[0].join("node_modules"));
    heavy(&mains[1].join("src").join("node_modules"));
    // M = 6 linked worktrees, as on PC115: under `_worktrees/<group>/` (two levels deep), under
    // `_ncng-daily/`, and loose next to the repos.
    let wts = [
        (0, r.join("_worktrees").join("a").join("one")),
        (0, r.join("_worktrees").join("a").join("two")),
        (1, r.join("_worktrees").join("b").join("three")),
        (2, r.join("_ncng-daily").join("four")),
        (2, r.join("_ncng-daily").join("five")),
        (3, r.join("six")),
    ];
    for (i, (m, wt)) in wts.iter().enumerate() {
        file_worktree(&mains[*m], wt, &format!("w{i}"));
    }

    let fs = Arc::new(RecordingFs::default());
    let started = Instant::now();
    let found = scan_repos_with(&opts(&[r]), fs.clone()).await;
    let took = started.elapsed();
    assert_eq!(
        paths(&found),
        sorted(mains.iter().map(|m| ps(m)).collect()),
        "exactly the N main repos"
    );
    // Inside a worktree only its `.git` file is looked at: no listing, no other file.
    for (_, wt) in &wts {
        let inside: Vec<PathBuf> = fs
            .touched()
            .into_iter()
            .filter(|p| p.starts_with(wt) && *p != wt.join(".git"))
            .collect();
        assert!(
            inside.is_empty(),
            "{} was entered: {inside:?}",
            wt.display()
        );
    }
    // Nor inside a repo (its node_modules) beyond its `.git`.
    for m in &mains {
        assert!(
            !fs.listed.lock().unwrap().iter().any(|p| p.starts_with(m)),
            "{} was listed",
            m.display()
        );
    }
    assert!(took < Duration::from_secs(5), "took {took:?}");

    let d = discover(
        std::slice::from_ref(r),
        &WalkOptions::default(),
        &RealFs,
        None,
        &Progress::default(),
        &no_log(),
    );
    assert_eq!((d.repos.len(), d.worktrees), (5, 6));
}

#[tokio::test]
async fn a_worktree_whose_repo_is_outside_the_roots_reports_that_repo_once() {
    let t = tree();
    let main = t.tmp.join("elsewhere").join("app");
    file_repo(&main, "app");
    file_worktree(&main, &t.root.join("wt1"), "wt1");
    file_worktree(&main, &t.root.join("g").join("wt2"), "wt2");
    let found = scan_repos(&opts(&[&t.root])).await;
    assert_eq!(paths(&found), vec![ps(&main)]);
    assert_eq!(
        remote_of(&found, &main),
        Some(Some("github.com/acme/app".into()))
    );
}

#[tokio::test]
async fn heavy_build_folders_and_user_excludes_are_not_walked() {
    let t = tree();
    let r = &t.root;
    for skip in [
        "node_modules",
        "bin",
        "Obj",
        "packages",
        "target",
        "dist",
        ".vs",
    ] {
        file_repo(&r.join("p").join(skip).join("hidden"), "hidden");
    }
    file_repo(&r.join("archive").join("old"), "old");
    file_repo(&r.join("big").join("x"), "x");
    file_repo(&r.join("kept"), "kept");
    let mut o = opts(&[r]);
    o.exclude = vec!["Archive".into(), ps(&r.join("big"))];
    let fs = Arc::new(RecordingFs::default());
    let found = scan_repos_with(&o, fs.clone()).await;
    assert_eq!(paths(&found), vec![ps(&r.join("kept"))]);
    let listed = fs.listed.lock().unwrap().clone();
    assert!(
        !listed.iter().any(|p| p.starts_with(r.join("big"))
            || p.starts_with(r.join("archive"))
            || p.ends_with("node_modules")),
        "{listed:?}"
    );
}

#[tokio::test]
async fn max_depth_caps_the_walk() {
    let t = tree();
    let r = &t.root;
    file_repo(&r.join("a").join("b"), "two");
    file_repo(&r.join("a").join("c").join("d"), "three");
    let mut o = opts(&[r]);
    o.max_depth = 2;
    assert_eq!(
        paths(&scan_repos(&o).await),
        vec![ps(&r.join("a").join("b"))]
    );
    o.max_depth = 3;
    assert_eq!(scan_repos(&o).await.len(), 2);
}

#[tokio::test]
async fn the_conductor_root_is_never_walked_even_under_a_root() {
    let t = tree();
    let r = &t.root;
    let conductor = r.join(".conductor-not-dot");
    file_repo(&conductor.join("repos").join("clone"), "clone");
    file_repo(&conductor.join("wt").join("s1"), "s1");
    file_repo(&r.join("mine"), "mine");
    let mut o = opts(&[r]);
    o.exclude_paths = vec![conductor.clone()];
    let fs = Arc::new(RecordingFs::default());
    let found = scan_repos_with(&o, fs.clone()).await;
    assert_eq!(paths(&found), vec![ps(&r.join("mine"))]);
    assert!(!fs.touched().iter().any(|p| p.starts_with(&conductor)));
    // A root that is the conductor root (or under it) is skipped with a line.
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = lines.clone();
    o.roots = vec![conductor.join("wt")];
    o.log = Arc::new(move |m: &str| sink.lock().unwrap().push(m.to_string()));
    assert!(scan_repos(&o).await.is_empty());
    assert!(lines.lock().unwrap()[0].contains("inside the conductor root"));
}

#[test]
fn a_rescan_reuses_unchanged_folders_and_repos() {
    let t = tree();
    let r = &t.root;
    file_repo(&r.join("g").join("one"), "one");
    file_repo(&r.join("g").join("two"), "two");
    std::fs::create_dir_all(r.join("empty").join("deeper")).unwrap();
    let mut o = opts(&[r]);
    o.cache = Some(Arc::new(Mutex::new(ScanCache::default())));
    let fs = RecordingFs {
        old_clock: true,
        ..RecordingFs::default()
    };
    let first = walk_and_read(&o, &fs, &Progress::default());
    assert_eq!((first.facts.len(), first.reused), (2, 0));
    assert!(!fs.listed.lock().unwrap().is_empty());

    fs.clear();
    let second = walk_and_read(&o, &fs, &Progress::default());
    assert_eq!((second.facts.len(), second.reused), (2, 2));
    assert!(fs.listed.lock().unwrap().is_empty(), "nothing listed again");
    assert!(fs.read.lock().unwrap().is_empty(), "nothing read again");

    // A changed ref is read again (the fake clock keeps mtimes, so the size tells).
    put(
        &r.join("g").join("one").join(".git").join("refs/heads/main"),
        "2222222222222222222222222222222222222222\n\n",
    );
    let third = walk_and_read(&o, &fs, &Progress::default());
    assert_eq!(third.reused, 1);
}

#[test]
fn repos_are_read_in_parallel_each_result_on_its_own_repo() {
    let t = tree();
    let repos: Vec<Found> = (0..20)
        .map(|i| {
            let d = t.root.join(format!("r{i}"));
            file_repo(&d, &format!("r{i}"));
            let Probe::Repo(dirs) = gitfiles::probe(&RealFs, &d) else {
                panic!("r{i} is a repo")
            };
            Found { path: d, dirs }
        })
        .collect();
    let which: Vec<usize> = (0..20).filter(|i| i % 3 != 0).collect();
    let mut got = read_in_parallel(&RealFs, &repos, &which);
    got.sort_by_key(|(i, _)| *i);
    assert_eq!(got.iter().map(|(i, _)| *i).collect::<Vec<_>>(), which);
    for (i, (res, cached)) in got {
        let facts = res.unwrap();
        assert_eq!(
            facts.origin_url.as_deref(),
            Some(format!("https://github.com/acme/r{i}.git").as_str())
        );
        assert_eq!(cached.unwrap().facts, facts);
    }
}
