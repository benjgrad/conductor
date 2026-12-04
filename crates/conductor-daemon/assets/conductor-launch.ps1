# conductor-launch.ps1 (ADR-0021 section 3): what the Windows Scheduled Task runs (MR-T13c). It
# lives in <root>\bin, outside every daemon version, and finds <root> from its own path, so the same
# bytes serve any root. Written by `conductor-daemon service install` (and, from MR-T15, by
# install.ps1) from crates/conductor-daemon/assets/conductor-launch.ps1.
#
# conductor-launch: trial-v1
# U-114: the Windows launcher is this script (MW-T10's .ps1). It supervises, and (MR-T14) runs
# ADR-0021's trial and rollback before every start, as conductor-launch.sh does: a daemon that
# switched daemon\current wrote daemon\trial (from=, to=, attempts=); each start counts one
# attempt, and past UPDATE_MAX_TRIAL_ATTEMPTS (2) current goes back to `from`, `to` is appended
# to daemon\bad-versions and trial is removed. The daemon only switches when this file has the
# marker line above, so keep it. There is no atomic junction swap on Windows (TD-218).
# Task Scheduler has no "restart on this exit code" rule, so the restart policy lives
# here, as systemd's and launchd's do in their units:
#   0 (stopped) and 78 (EXIT_FATAL_AUTH) stop; 75 (restart for update) and anything else restart.
# The loop is unbounded on purpose, like systemd Restart=on-failure and launchd KeepAlive.
# daemon\current is resolved again before every start, so a switched junction takes effect.
#
# No window, ever (PC115, 2026-12-03/04): Windows Terminal, Windows 11's default terminal,
# ignores PowerShell's hidden-window style and opens a visible window for a new console; the user
# closed it, which sent CTRL_CLOSE to the launcher and the daemon. So the task runs this script
# under `conhost.exe --headless` (no window), and the daemon is started with CREATE_NO_WINDOW:
# a console of its own (separate from the launcher's, so Ctrl-Break rescans and its children have
# a console), with no window for any terminal to take over.
# Console control events must not take the supervisor down with the daemon (PC115, 2026-12-03:
# a Ctrl-C/close event on a shared console killed both, exit 0xC000013A, and nothing restarted
# them). So the launcher detaches from its own console (FreeConsole: a process with no console
# gets no console events), and the daemon's console is never the launcher's.
# The daemon exits 0xC000013A (-1073741510) when a console event stops it, and that restarts.
# The task also has a watchdog trigger (every 5 min, IgnoreNew) that starts this launcher again if
# it dies. conhost --headless may exit once this script detaches from its console, so the task
# can look finished while the launcher runs: a named mutex keeps it to one launcher per root (a
# second one exits at once), and logs\launcher.pid lets `service restart|uninstall` stop it,
# since `schtasks /End` may not reach it. So that a deliberate stop (0 or 78) stays stopped, the
# launcher then disables the task; `conductor-daemon service install|restart` enables it again.
# A launcher that finds the daemon it started still running (it was killed, the daemon wasn't)
# adopts it instead of starting a second one.
# Keep this file ASCII: Windows PowerShell 5.1 reads a BOM-less script as ANSI.
# -NoTask: there is no Scheduled Task to disable on a stop (the launcher's own tests).
param([int]$RestartDelaySeconds = 5, [string]$TaskName = 'conductor-daemon', [switch]$NoTask)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$env:CONDUCTOR_ROOT = $root
$env:CONDUCTOR_SUPERVISED = 'schtasks'
$logs = Join-Path $root 'logs'
if (-not (Test-Path -LiteralPath $logs)) { New-Item -ItemType Directory -Path $logs | Out-Null }
$pidFile = Join-Path $logs 'daemon.pid'
$launcherLog = Join-Path $logs 'launcher.log'

function Note([string]$msg) {
  $now = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  try { [IO.File]::AppendAllText($launcherLog, "[conductor-launch] $now $msg`r`n") } catch { }
}

# FreeConsole, and the daemon's start with CREATE_NO_WINDOW (0x08000000): a new console with no
# window, stdout/stderr on the log files (inheritable handles, so they outlive this launcher and
# an adopted daemon keeps logging), stdin on NUL. Daemon has the Id / WaitForExit() / ExitCode
# that Supervise uses, as a Process does.
$nativeCs = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
namespace ConductorLaunch {
  public static class Native {
    [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  }
  public sealed class Daemon {
    IntPtr process;
    public int Id;
    internal Daemon(IntPtr process, int id) { this.process = process; Id = id; }
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out int code);
    public void WaitForExit() { WaitForSingleObject(process, 0xFFFFFFFF); }
    public int ExitCode {
      get {
        int code;
        if (!GetExitCodeProcess(process, out code)) throw new Win32Exception();
        return code;
      }
    }
  }
  public static class NoWindow {
    const uint CREATE_NO_WINDOW = 0x08000000;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const uint HANDLE_FLAG_INHERIT = 1;
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
      public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
      public int dwX; public int dwY; public int dwXSize; public int dwYSize;
      public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
      public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
      public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta,
      bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    // FileStream refuses device paths on .NET Framework, so NUL comes from CreateFileW.
    static SafeFileHandle Nul() {
      // GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING
      var h = CreateFileW("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h.IsInvalid) throw new Win32Exception();
      if (!SetHandleInformation(h.DangerousGetHandle(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
        int e = Marshal.GetLastWin32Error();
        h.Dispose();
        throw new Win32Exception(e);
      }
      return h;
    }
    static FileStream Inheritable(string path, FileMode mode, FileAccess access) {
      var f = new FileStream(path, mode, access, FileShare.ReadWrite | FileShare.Delete);
      if (!SetHandleInformation(f.SafeFileHandle.DangerousGetHandle(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
        int e = Marshal.GetLastWin32Error();
        f.Dispose();
        throw new Win32Exception(e);
      }
      return f;
    }
    public static Daemon Start(string exe, string args, string outLog, string errLog) {
      using (var input = Nul())
      using (var output = Inheritable(outLog, FileMode.Create, FileAccess.Write))
      using (var error = Inheritable(errLog, FileMode.Create, FileAccess.Write)) {
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = input.DangerousGetHandle();
        si.hStdOutput = output.SafeFileHandle.DangerousGetHandle();
        si.hStdError = error.SafeFileHandle.DangerousGetHandle();
        PROCESS_INFORMATION pi;
        var cmd = new System.Text.StringBuilder("\"" + exe + "\" " + args);
        if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi)) {
          throw new Win32Exception();
        }
        CloseHandle(pi.hThread);
        return new Daemon(pi.hProcess, pi.dwProcessId);
      }
    }
  }
}
'@
try { Add-Type -TypeDefinition $nativeCs } catch { Note "cannot load the native helpers: $_" }

# No console, no console control events (see the header). Best effort: without it the daemon
# still has its own console, so an event aimed at the daemon never reaches the launcher.
try {
  [void][ConductorLaunch.Native]::FreeConsole()
} catch {
  Note "cannot detach from the console: $_"
}

# One launcher per root (see the header): a second one, e.g. from the watchdog trigger after
# conhost --headless ended, leaves the running one alone.
$sha = [Security.Cryptography.SHA256]::Create()
$rootHash = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant())) | ForEach-Object { $_.ToString('x2') })
$mutex = New-Object System.Threading.Mutex($false, "Local\conductor-launch-$rootHash")
$owned = $false
try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) {
  Note 'another launcher is running; exiting'
  exit 0
}
$launcherPid = Join-Path $logs 'launcher.pid'
try { [IO.File]::WriteAllText($launcherPid, [string]$PID) } catch { Note "cannot write ${launcherPid}: $_" }

# Wait for the daemon process $p and return its exit code.
function Supervise($p) {
  $null = $p.Handle # without a cached handle, ExitCode can come back empty
  [IO.File]::WriteAllText($pidFile, [string]$p.Id)
  $p.WaitForExit()
  return $p.ExitCode
}

# The restart policy: 0 and 78 stop (and disable the task, so its watchdog trigger doesn't undo
# a deliberate stop); anything else returns, and the loop restarts the daemon.
function Decide($code) { # untyped: [int] would turn a missing ExitCode ($null) into 0, a stop
  if ($code -eq 0 -or $code -eq 78) {
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $launcherPid -Force -ErrorAction SilentlyContinue
    if (-not $NoTask) {
      # 2>&1 turns native stderr into error records, which throw under 'Stop'.
      try {
        $out = & schtasks.exe /Change /TN $TaskName /DISABLE 2>&1
        if ($LASTEXITCODE -ne 0) { Note "cannot disable task ${TaskName}: $out" }
      } catch {
        Note "cannot disable task ${TaskName}: $_"
      }
    }
    Note "daemon exited $code; stopping (task disabled; run: conductor-daemon service restart)"
    exit $code
  }
  if ($code -eq -1073741510) {
    Note "daemon exited $code (0xC000013A, a console control event); restarting in ${RestartDelaySeconds}s"
  } else {
    Note "daemon exited $code; restarting in ${RestartDelaySeconds}s"
  }
  Start-Sleep -Seconds $RestartDelaySeconds
}

# A daemon still running from a launcher that died (TerminateProcess doesn't take children):
# supervise it instead of starting a second one.
function Adopt {
  if (-not (Test-Path -LiteralPath $pidFile -PathType Leaf)) { return $null }
  $id = 0
  if (-not [int]::TryParse(([IO.File]::ReadAllText($pidFile)).Trim(), [ref]$id)) { return $null }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'conductor-daemon') { return $p }
  return $null
}

$daemonDir = Join-Path $root 'daemon'
$versionRe = '^[0-9A-Za-z.+-]{1,64}$'

function Field([string[]]$lines, [string]$key) {
  foreach ($l in $lines) { if ($l.StartsWith("$key=")) { return $l.Substring($key.Length + 1).Trim() } }
  return ''
}

function Trial {
  $trial = Join-Path $daemonDir 'trial'
  if (-not (Test-Path -LiteralPath $trial -PathType Leaf)) { return }
  $lines = @(Get-Content -LiteralPath $trial)
  $from = Field $lines 'from'
  $to = Field $lines 'to'
  $n = 0
  [void][int]::TryParse((Field $lines 'attempts'), [ref]$n)
  $n += 1
  if ($from -notmatch $versionRe -or $to -notmatch $versionRe -or $from -eq '..' -or $to -eq '..' -or $from -eq '.' -or $to -eq '.') {
    Remove-Item -LiteralPath $trial -Force -ErrorAction SilentlyContinue
    return
  }
  $fromDir = Join-Path $daemonDir $from
  if ($n -gt 2 -and (Test-Path -LiteralPath $fromDir -PathType Container)) {
    $current = Join-Path $daemonDir 'current'
    try {
      if (Test-Path -LiteralPath $current) { [IO.Directory]::Delete($current) }
      New-Item -ItemType Junction -Path $current -Target $fromDir | Out-Null
      [IO.File]::AppendAllText((Join-Path $daemonDir 'bad-versions'), "$to`n")
      Remove-Item -LiteralPath $trial -Force
      Note "$to failed to start $($n - 1) times; rolled back to $from"
    } catch {
      Note "cannot roll back to ${from}: $_"
    }
    return
  }
  [IO.File]::WriteAllText($trial + '.tmp', "from=$from`nto=$to`nattempts=$n`n")
  Move-Item -LiteralPath ($trial + '.tmp') -Destination $trial -Force
}

$adopted = $null
try { $adopted = Adopt } catch { Note "cannot check for a running daemon: $_" }
if ($adopted) {
  Note "adopting the running daemon (pid $($adopted.Id))"
  $code = $null
  try { $code = Supervise $adopted } catch { Note "cannot supervise pid $($adopted.Id): $_" }
  if ($null -ne $code) { Decide $code }
}

while ($true) {
  try { Trial } catch { Note "trial bookkeeping failed: $_" }
  $exe = Join-Path $root 'daemon\current\bin\conductor-daemon.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    Note "$exe is missing; retrying in 30s"
    Start-Sleep -Seconds 30
    continue
  }
  # Keep the previous run's log (the crash that caused this restart) as daemon.log.1.
  $log = Join-Path $logs 'daemon.log'
  if (Test-Path -LiteralPath $log) {
    try { Move-Item -LiteralPath $log -Destination ($log + '.1') -Force } catch { Note "cannot rotate ${log}: $_" }
  }
  try {
    # A console of its own with no window, never the launcher's (see the header).
    $p = [ConductorLaunch.NoWindow]::Start($exe, 'run', (Join-Path $logs 'daemon.out.log'), $log)
    $code = Supervise $p
  } catch {
    Note "cannot start ${exe}: $_; retrying in ${RestartDelaySeconds}s"
    Start-Sleep -Seconds $RestartDelaySeconds
    continue
  }
  Decide $code
}
