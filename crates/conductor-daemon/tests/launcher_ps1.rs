//! The Windows launcher, `assets/conductor-launch.ps1` (MR-T13c), run as the Scheduled Task runs
//! it: `powershell.exe -File <root>\bin\conductor-launch.ps1`, against a fake
//! `daemon\current\bin\conductor-daemon.exe`. These tests spawn Windows PowerShell on purpose: what
//! is under test is the script itself (its restart policy by exit code, its environment, and that
//! it re-resolves the `current` junction before every start), and only PowerShell can run it.
//!
//! The fake daemon is a tiny C# console program compiled with `Add-Type -OutputAssembly` (in
//! every Windows PowerShell 5.1). Each run appends `CONDUCTOR_SUPERVISED|CONDUCTOR_ROOT|args|
//! version` to `<fake>\calls.txt` and exits with the next code from `<fake>\codes.txt` (a
//! `sleep:<ms>` entry first sleeps that long, so a test can catch the fake running); if
//! `<fake>\switch-to.txt` exists it first re-points `daemon\current` there (MR-T14's switch).
//!
//! Quarantined (docs/tracking/FLAKY.md): every test here is `#[ignore]`d in the gate and runs
//! nightly; on windows-latest one run failed an ordering assertion and another hung > 7 min.
#![cfg(windows)]

use conductor_daemon::commands::service::LAUNCHER_PS1;
use std::path::{Path, PathBuf};
use std::process::Command;

const FAKE_DAEMON_CS: &str = r#"
using System;
using System.IO;
using System.Collections.Generic;
public static class FakeDaemon {
  public static int Main(string[] args) {
    string dir = Environment.GetEnvironmentVariable("FAKE_DIR");
    string self = System.Reflection.Assembly.GetEntryAssembly().Location;
    string version = File.ReadAllText(Path.Combine(Path.GetDirectoryName(self), "version.txt")).Trim();
    File.AppendAllText(Path.Combine(dir, "calls.txt"),
      Environment.GetEnvironmentVariable("CONDUCTOR_SUPERVISED") + "|" +
      Environment.GetEnvironmentVariable("CONDUCTOR_ROOT") + "|" +
      string.Join(" ", args) + "|" + version + "\r\n");
    string sw = Path.Combine(dir, "switch-to.txt");
    if (File.Exists(sw)) {
      string target = File.ReadAllText(sw).Trim();
      File.Delete(sw);
      string current = Environment.GetEnvironmentVariable("CONDUCTOR_ROOT") + "\\daemon\\current";
      var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("cmd.exe",
        "/d /c rmdir \"" + current + "\" && mklink /J \"" + current + "\" \"" + target + "\"") {
        UseShellExecute = false, CreateNoWindow = true });
      p.WaitForExit();
    }
    string codesFile = Path.Combine(dir, "codes.txt");
    var codes = new List<string>(File.ReadAllLines(codesFile));
    int sleep = 0;
    if (codes[0].StartsWith("sleep:")) {
      sleep = int.Parse(codes[0].Substring(6));
      codes.RemoveAt(0);
    }
    int code = int.Parse(codes[0]);
    codes.RemoveAt(0);
    File.WriteAllLines(codesFile, codes.ToArray());
    if (sleep > 0) System.Threading.Thread.Sleep(sleep);
    File.AppendAllText(Path.Combine(dir, "done.txt"), code + "\r\n");
    return code;
  }
}
"#;

struct Root {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    fake: PathBuf,
}

fn mklink_junction(link: &Path, target: &Path) {
    let st = Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .unwrap();
    assert!(st.status.success(), "{st:?}");
}

/// `<root>` with the launcher in `bin`, versions `v1` and `v2` of the fake daemon, and
/// `daemon\current` → `v1`.
fn setup(codes: &[i32]) -> Root {
    let codes: Vec<String> = codes.iter().map(i32::to_string).collect();
    setup_with(&codes)
}

/// [`setup`] with raw `codes.txt` entries (`sleep:<ms>` too).
fn setup_with(codes: &[String]) -> Root {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("conductor root"); // a space, as under C:\Users\First Last
    let fake = tmp.path().join("fake");
    std::fs::create_dir_all(root.join("bin")).unwrap();
    std::fs::create_dir_all(&fake).unwrap();
    std::fs::write(root.join("bin").join("conductor-launch.ps1"), LAUNCHER_PS1).unwrap();
    let cs = fake.join("fake.cs");
    std::fs::write(&cs, FAKE_DAEMON_CS).unwrap();
    let exe = fake.join("conductor-daemon.exe");
    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg(
            "Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:FAKE_CS)) \
             -OutputAssembly $env:FAKE_EXE -OutputType ConsoleApplication",
        )
        .env("FAKE_CS", &cs)
        .env("FAKE_EXE", &exe)
        .output()
        .unwrap();
    assert!(out.status.success(), "Add-Type: {out:?}");
    for v in ["v1", "v2"] {
        let bin = root.join("daemon").join(v).join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::copy(&exe, bin.join("conductor-daemon.exe")).unwrap();
        std::fs::write(bin.join("version.txt"), v).unwrap();
    }
    mklink_junction(
        &root.join("daemon").join("current"),
        &root.join("daemon").join("v1"),
    );
    std::fs::write(fake.join("codes.txt"), codes.join("\r\n")).unwrap();
    Root {
        _tmp: tmp,
        root,
        fake,
    }
}

/// The launcher as the task runs it (no restart delay, and no task to disable on a stop).
fn launcher(r: &Root) -> Command {
    let mut c = Command::new("powershell.exe");
    c.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ])
    .arg(r.root.join("bin").join("conductor-launch.ps1"))
    .args(["-RestartDelaySeconds", "0", "-NoTask"])
    .env("FAKE_DIR", &r.fake)
    .env_remove("CONDUCTOR_SUPERVISED")
    .env_remove("CONDUCTOR_ROOT");
    c
}

/// Run the launcher; its exit code.
fn launch(r: &Root) -> i32 {
    let out = launcher(r).output().unwrap();
    out.status.code().expect("an exit code")
}

/// The fake's exit codes so far (`done.txt`), in order.
fn done(r: &Root) -> Vec<String> {
    std::fs::read_to_string(r.fake.join("done.txt"))
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect()
}

/// Wait (up to 60 s) until `calls.txt` has `n` rows.
fn wait_for_calls(r: &Root, n: usize) {
    let t = std::time::Instant::now();
    while calls(r).len() < n {
        assert!(t.elapsed().as_secs() < 60, "the fake never started");
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

/// `calls.txt` as (supervised, root, args, version) rows.
fn calls(r: &Root) -> Vec<(String, String, String, String)> {
    std::fs::read_to_string(r.fake.join("calls.txt"))
        .unwrap_or_default()
        .lines()
        .map(|l| {
            let f: Vec<&str> = l.split('|').collect();
            (f[0].into(), f[1].into(), f[2].into(), f[3].into())
        })
        .collect()
}

fn same_dir(a: &str, b: &Path) -> bool {
    std::fs::canonicalize(a).unwrap() == std::fs::canonicalize(b).unwrap()
}

/// One module so the nightly quarantine run can select these by name (`launcher_ps1::`).
mod launcher_ps1 {
    use super::*;

    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn restarts_on_75_and_crashes_and_stops_on_78() {
        let r = setup(&[75, 1, 78]);
        assert_eq!(launch(&r), 78);
        let c = calls(&r);
        assert_eq!(c.len(), 3, "{c:?}");
        for (sup, root, args, version) in &c {
            assert_eq!(sup, "schtasks");
            assert!(same_dir(root, &r.root), "{root}");
            assert_eq!(args, "run");
            assert_eq!(version, "v1");
        }
        let logs = r.root.join("logs");
        assert!(!logs.join("daemon.pid").exists());
        let launcher_log = std::fs::read_to_string(logs.join("launcher.log")).unwrap();
        let lines: Vec<&str> = launcher_log
            .lines()
            .filter(|l| l.contains("daemon exited"))
            .collect();
        assert_eq!(lines.len(), 3, "{launcher_log}");
        assert!(lines[0].contains("daemon exited 75; restarting"));
        assert!(lines[1].contains("daemon exited 1; restarting"));
        assert!(lines[2].contains("daemon exited 78; stopping"));
        assert!(logs.join("daemon.log").exists());
        assert!(logs.join("daemon.log.1").exists());
    }

    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn a_clean_exit_stops() {
        let r = setup(&[0]);
        assert_eq!(launch(&r), 0);
        assert_eq!(calls(&r).len(), 1);
        let log = std::fs::read_to_string(r.root.join("logs").join("launcher.log")).unwrap();
        assert!(log.contains("daemon exited 0; stopping"), "{log}");
        assert!(!log.contains("restarting"), "{log}");
        assert!(!log.contains("cannot disable"), "{log}"); // -NoTask skips the disable
    }

    /// PC115: a daemon a console control event stopped exits 0xC000013A, and that restarts.
    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn restarts_after_a_console_control_exit() {
        let r = setup(&[-1073741510, 78]);
        assert_eq!(launch(&r), 78);
        assert_eq!(calls(&r).len(), 2);
        let log = std::fs::read_to_string(r.root.join("logs").join("launcher.log")).unwrap();
        assert!(
            log.contains(
                "daemon exited -1073741510 (0xC000013A, a console control event); restarting"
            ),
            "{log}"
        );
    }

    /// A launcher that died left its daemon running: the next one supervises it, not a second.
    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn adopts_a_running_daemon_from_the_pid_file() {
        let r = setup_with(&["sleep:4000".to_string(), "78".to_string()]);
        let exe = r
            .root
            .join("daemon")
            .join("v1")
            .join("bin")
            .join("conductor-daemon.exe");
        let mut daemon = Command::new(&exe)
            .arg("run")
            .env("FAKE_DIR", &r.fake)
            .env("CONDUCTOR_ROOT", &r.root)
            .spawn()
            .unwrap();
        wait_for_calls(&r, 1);
        let logs = r.root.join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("daemon.pid"), daemon.id().to_string()).unwrap();
        assert_eq!(launch(&r), 78);
        assert_eq!(calls(&r).len(), 1, "no second daemon");
        let log = std::fs::read_to_string(logs.join("launcher.log")).unwrap();
        assert!(
            log.contains(&format!(
                "adopting the running daemon (pid {})",
                daemon.id()
            )),
            "{log}"
        );
        assert!(log.contains("daemon exited 78; stopping"), "{log}");
        daemon.wait().unwrap();
    }

    /// A Ctrl-Break aimed at the launcher's process group doesn't stop it: it has no console.
    /// Spawns PowerShell on purpose (the script's own console handling is what is under test).
    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn the_launcher_survives_a_ctrl_break_to_its_group() {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, GenerateConsoleCtrlEvent};
        use windows_sys::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP;
        let r = setup_with(&["sleep:4000".to_string(), "78".to_string()]);
        let mut child = launcher(&r)
            .creation_flags(CREATE_NEW_PROCESS_GROUP)
            .spawn()
            .unwrap();
        wait_for_calls(&r, 1);
        // The group id is the launcher's pid. Its result isn't asserted: once the launcher has
        // left this console, no process here may be in the group any more, which is the point.
        // SAFETY: a plain Win32 call with no pointers.
        let _ = unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, child.id()) };
        let st = child.wait().unwrap();
        assert_eq!(st.code(), Some(78), "the launcher outlived the event");
        assert_eq!(done(&r), ["78"], "the daemon ran to its own exit");
    }

    /// The watchdog may start a second launcher once conhost --headless has ended: it exits at
    /// once and leaves the running launcher and its daemon alone. Both record their pid.
    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn a_second_launcher_exits_while_one_runs() {
        let r = setup_with(&["sleep:4000".to_string(), "78".to_string()]);
        let mut first = launcher(&r).spawn().unwrap();
        wait_for_calls(&r, 1);
        let logs = r.root.join("logs");
        assert_eq!(
            std::fs::read_to_string(logs.join("launcher.pid"))
                .unwrap()
                .trim(),
            first.id().to_string()
        );
        assert_eq!(launch(&r), 0, "the second launcher exits at once");
        assert_eq!(calls(&r).len(), 1, "no second daemon");
        let log = std::fs::read_to_string(logs.join("launcher.log")).unwrap();
        assert!(
            log.contains("another launcher is running; exiting"),
            "{log}"
        );
        assert_eq!(first.wait().unwrap().code(), Some(78));
        assert_eq!(done(&r), ["78"]);
        assert!(!logs.join("launcher.pid").exists());
    }

    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn a_switched_current_junction_takes_effect_on_the_restart() {
        let r = setup(&[75, 78]);
        std::fs::write(
            r.fake.join("switch-to.txt"),
            r.root
                .join("daemon")
                .join("v2")
                .to_string_lossy()
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(launch(&r), 78);
        let versions: Vec<String> = calls(&r).into_iter().map(|c| c.3).collect();
        assert_eq!(versions, ["v1", "v2"]);
    }

    /// MR-T14: a trial of v2 that fails twice is rolled back to v1 on the third start.
    #[test]
    #[ignore = "flaky: see FLAKY.md"]
    fn a_trial_that_fails_twice_rolls_back_to_from() {
        let r = setup(&[1, 1, 78]);
        let d = r.root.join("daemon");
        std::fs::remove_dir(d.join("current")).unwrap();
        mklink_junction(&d.join("current"), &d.join("v2"));
        std::fs::write(d.join("trial"), "from=v1\nto=v2\nattempts=0\n").unwrap();
        assert_eq!(launch(&r), 78);
        let versions: Vec<String> = calls(&r).into_iter().map(|c| c.3).collect();
        assert_eq!(versions, ["v2", "v2", "v1"]);
        assert!(!d.join("trial").exists());
        assert_eq!(
            std::fs::read_to_string(d.join("bad-versions"))
                .unwrap()
                .trim(),
            "v2"
        );
        let log = std::fs::read_to_string(r.root.join("logs").join("launcher.log")).unwrap();
        assert!(
            log.contains("v2 failed to start 2 times; rolled back to v1"),
            "{log}"
        );
    }
}
