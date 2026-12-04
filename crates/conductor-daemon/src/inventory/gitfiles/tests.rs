//! Reading a repo from its `.git` files. Mostly hand-made `.git` layouts (fast, and each one a
//! case git can produce); one parity test against real git, because what matters is that the
//! files say what git says.

use super::*;
use crate::actions::open_pr::tests::git;

const A: &str = "1111111111111111111111111111111111111111";
const B: &str = "2222222222222222222222222222222222222222";

fn write(p: &Path, text: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

/// A main checkout's `.git` with `HEAD` and `config`.
fn dotgit(dir: &Path, head: &str, config: &str) -> GitDirs {
    let g = dir.join(".git");
    write(&g.join("HEAD"), head);
    write(&g.join("config"), config);
    GitDirs {
        git_dir: g.clone(),
        common_dir: g,
    }
}

fn facts(dirs: &GitDirs) -> Result<RepoFacts, Fallback> {
    read_facts(&RealFs, dirs).0
}

#[test]
fn the_gitdir_line_is_read_from_the_first_line() {
    assert_eq!(parse_gitdir_file("gitdir: ../x/.git\n"), Some("../x/.git"));
    assert_eq!(parse_gitdir_file("gitdir:C:/a/b\r\n"), Some("C:/a/b"));
    assert_eq!(parse_gitdir_file("gitdir: \n"), None);
    assert_eq!(parse_gitdir_file("nothing"), None);
}

#[test]
fn head_on_a_loose_branch_with_origin_and_origin_head() {
    let t = tempfile::tempdir().unwrap();
    let d = dotgit(
        t.path(),
        "ref: refs/heads/feature\n",
        "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = git@github.com:acme/app.git # c\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n",
    );
    write(&d.git_dir.join("refs/heads/feature"), &format!("{A}\n"));
    write(
        &d.git_dir.join("refs/remotes/origin/HEAD"),
        "ref: refs/remotes/origin/trunk\n",
    );
    let (r, touched) = read_facts(&RealFs, &d);
    assert_eq!(
        r,
        Ok(RepoFacts {
            head: Some(A.into()),
            origin_url: Some("git@github.com:acme/app.git".into()),
            default_branch: "trunk".into(),
        })
    );
    // What the incremental scan fingerprints.
    assert!(touched.contains(&d.git_dir.join("HEAD")));
    assert!(touched.contains(&d.git_dir.join("config")));
    assert!(touched.contains(&d.git_dir.join("refs/heads/feature")));
}

#[test]
fn packed_refs_skip_peeled_lines_and_a_detached_head_is_its_oid() {
    let t = tempfile::tempdir().unwrap();
    let d = dotgit(t.path(), "ref: refs/heads/main\n", "[core]\n");
    write(
        &d.git_dir.join("packed-refs"),
        &format!(
            "# pack-refs with: peeled fully-peeled sorted \n{A} refs/heads/main\n{B} refs/tags/v1\n^{A}\n{B} refs/remotes/origin/master\n"
        ),
    );
    let f = facts(&d).unwrap();
    assert_eq!(f.head.as_deref(), Some(A));
    // No origin/HEAD: main (remote, then local) before master, as the git path checks them.
    assert_eq!(f.default_branch, "main");
    assert_eq!(f.origin_url, None);

    write(&d.git_dir.join("HEAD"), &format!("{B}\n"));
    assert_eq!(facts(&d).unwrap().head.as_deref(), Some(B));
}

#[test]
fn the_default_branch_falls_back_to_master_then_main() {
    let t = tempfile::tempdir().unwrap();
    let d = dotgit(t.path(), "ref: refs/heads/x\n", "");
    write(&d.git_dir.join("refs/heads/x"), A);
    assert_eq!(facts(&d).unwrap().default_branch, "main");
    write(&d.git_dir.join("refs/remotes/origin/master"), A);
    assert_eq!(facts(&d).unwrap().default_branch, "master");
}

#[test]
fn an_unborn_head_has_no_commit() {
    let t = tempfile::tempdir().unwrap();
    let d = dotgit(t.path(), "ref: refs/heads/main\n", "[core]\n");
    assert_eq!(facts(&d).unwrap().head, None);
}

#[test]
fn what_the_files_cannot_answer_falls_back_to_git() {
    let t = tempfile::tempdir().unwrap();
    for config in [
        "[include]\n\tpath = other\n",
        "[includeIf \"gitdir:~/w/\"]\n\tpath = w\n",
        "[remote \"origin\"]\n\turl = a\\\n",
        "[extensions]\n\trefStorage = reftable\n",
        "key = before a section\n",
    ] {
        let d = dotgit(t.path(), "ref: refs/heads/main\n", config);
        assert!(facts(&d).is_err(), "{config:?}");
    }
    let d = dotgit(t.path(), "garbage\n", "[core]\n");
    assert!(facts(&d).is_err());
    std::fs::remove_file(d.git_dir.join("HEAD")).unwrap();
    assert!(facts(&d).is_err());
}

#[test]
fn config_values_quotes_comments_and_sections() {
    let e = parse_config(
        "[Remote \"Origin\"]\n url = \"a b\" ; c\n[core]\n\tbare\n[branch.Main]\n\tremote = origin\n",
    )
    .unwrap();
    assert_eq!(e[0].section, "remote");
    assert_eq!(e[0].sub.as_deref(), Some("Origin"));
    assert_eq!(e[0].value.as_deref(), Some("a b"));
    assert_eq!((e[1].key.as_str(), e[1].value.as_deref()), ("bare", None));
    assert_eq!(e[2].sub.as_deref(), Some("main"));
}

#[test]
fn probe_tells_a_checkout_a_linked_worktree_and_a_broken_dot_git_apart() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path();
    assert_eq!(probe(&RealFs, &root.join("none")), Probe::NotRepo);

    let main = root.join("app");
    let d = dotgit(&main, "ref: refs/heads/main\n", "[core]\n\tbare = false\n");
    assert_eq!(probe(&RealFs, &main), Probe::Repo(d.clone()));

    // `git worktree add ../wt/one`: a relative and an absolute gitdir: both name the main repo.
    let wt_git = d.git_dir.join("worktrees").join("one");
    write(&wt_git.join("commondir"), "../..\n");
    write(&wt_git.join("HEAD"), &format!("{A}\n"));
    for gitdir in [
        format!("gitdir: {}\n", wt_git.display()),
        "gitdir: ../../app/.git/worktrees/one\n".to_string(),
    ] {
        let wt = root.join("wt").join("one");
        write(&wt.join(".git"), &gitdir);
        match probe(&RealFs, &wt) {
            Probe::Linked(g) => {
                assert_eq!(g.git_dir, wt_git);
                assert_eq!(g.common_dir, d.git_dir);
                assert_eq!(main_work_tree(&RealFs, &g.common_dir), Some(main.clone()));
            }
            other => panic!("{gitdir}: {other:?}"),
        }
    }

    // A submodule-style checkout: a gitdir file without commondir is a repo of its own.
    let sub_git = root.join("modules").join("lib");
    write(&sub_git.join("HEAD"), "ref: refs/heads/main\n");
    let sub = root.join("lib");
    write(
        &sub.join(".git"),
        &format!("gitdir: {}\n", sub_git.display()),
    );
    assert_eq!(
        probe(&RealFs, &sub),
        Probe::Repo(GitDirs {
            git_dir: sub_git.clone(),
            common_dir: sub_git,
        })
    );

    let broken = root.join("broken");
    write(&broken.join(".git"), "gitdir: ../nowhere\n");
    assert!(matches!(probe(&RealFs, &broken), Probe::Broken(_)));
    write(&broken.join(".git"), "not a gitdir\n");
    assert!(matches!(probe(&RealFs, &broken), Probe::Broken(_)));
}

#[test]
fn a_bare_common_dir_has_no_main_work_tree() {
    let t = tempfile::tempdir().unwrap();
    let bare = t.path().join("app.git");
    write(&bare.join("config"), "[core]\n\tbare = true\n");
    assert_eq!(main_work_tree(&RealFs, &bare), None);
    let g = t.path().join("x").join(".git");
    write(&g.join("config"), "[core]\n\tbare = true\n");
    assert_eq!(main_work_tree(&RealFs, &g), None);
    write(&g.join("config"), "[core]\n\tbare = false\n");
    assert_eq!(main_work_tree(&RealFs, &g), Some(t.path().join("x")));
}

/// Real git: a repo with a packed branch, origin/HEAD and a linked worktree on another commit.
/// Spawns git because the point is that the files say what git says.
#[test]
fn the_files_say_what_git_says() {
    let t = tempfile::tempdir().unwrap();
    let root = crate::claude::transcript::realpath(t.path()).unwrap();
    let up = root.join("up");
    std::fs::create_dir_all(&up).unwrap();
    git(&up, &["init", "--quiet", "-b", "trunk"]);
    let commit = |dir: &Path, msg: &str| {
        std::fs::write(dir.join(format!("{msg}.txt")), msg).unwrap();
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
                msg,
            ],
        );
    };
    commit(&up, "one");
    let app = root.join("app");
    git(
        &root,
        &[
            "clone",
            "--quiet",
            &crate::actions::open_pr::tests::ps(&up),
            "app",
        ],
    );
    git(&app, &["pack-refs", "--all"]);
    git(
        &app,
        &["worktree", "add", "--quiet", "-b", "side", "../wt/side"],
    );
    let wt = root.join("wt").join("side");
    commit(&wt, "two");

    let rev = |dir: &Path| git(dir, &["rev-parse", "HEAD"]).trim().to_string();
    let Probe::Repo(main_dirs) = probe(&RealFs, &app) else {
        panic!("app is a repo")
    };
    let f = facts(&main_dirs).unwrap();
    assert_eq!(f.head, Some(rev(&app)));
    assert_eq!(f.default_branch, "trunk");
    assert_eq!(
        f.origin_url,
        Some(
            git(&app, &["config", "remote.origin.url"])
                .trim()
                .to_string()
        )
    );

    let Probe::Linked(wt_dirs) = probe(&RealFs, &wt) else {
        panic!("wt/side is a linked worktree")
    };
    assert_eq!(
        crate::claude::transcript::realpath(&wt_dirs.common_dir).unwrap(),
        crate::claude::transcript::realpath(&main_dirs.common_dir).unwrap()
    );
    assert_eq!(
        main_work_tree(&RealFs, &wt_dirs.common_dir)
            .map(|p| crate::claude::transcript::realpath(&p).unwrap()),
        Some(app.clone())
    );
    // The worktree's own HEAD (a loose per-worktree branch) is not the main checkout's.
    assert_eq!(facts(&wt_dirs).unwrap().head, Some(rev(&wt)));
    assert_ne!(rev(&wt), rev(&app));
}
