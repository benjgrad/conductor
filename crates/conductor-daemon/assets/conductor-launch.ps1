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
# Console control events must not take the supervisor down with the daemon (PC115, 2026-12-03:
# a Ctrl-C/close event on the shared hidden console killed both, exit 0xC000013A, and nothing
# restarted them). So the launcher detaches from its own console (FreeConsole: a process with no
# console gets no console events) and starts the daemon in a console of its own (Start-Process
# -WindowStyle Hidden, i.e. CREATE_NEW_CONSOLE hidden; still a console, so Ctrl-Break rescans).
# The daemon exits 0xC000013A (-1073741510) when a console event stops it, and that restarts.
# The task also has a watchdog trigger (every 5 min, IgnoreNew) that starts this launcher again if
# it dies. So that a deliberate stop (0 or 78) stays stopped, the launcher then disables the task;
# `conductor-daemon service install|restart` enables it again. A launcher that finds the daemon
# it started still running (it was killed, the daemon wasn't) adopts it instead of starting a
# second one.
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

# No console, no console control events (see the header). Best effort: without it the daemon
# still has its own console, so an event aimed at the daemon never reaches the launcher.
try {
  Add-Type -Namespace ConductorLaunch -Name Native -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern bool FreeConsole();'
  [void][ConductorLaunch.Native]::FreeConsole()
} catch {
  Note "cannot detach from the console: $_"
}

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
    # Its own hidden console and process group, never the launcher's (see the header).
    $p = Start-Process -FilePath $exe -ArgumentList 'run' -WindowStyle Hidden -PassThru `
      -RedirectStandardError $log -RedirectStandardOutput (Join-Path $logs 'daemon.out.log')
    $code = Supervise $p
  } catch {
    Note "cannot start ${exe}: $_; retrying in ${RestartDelaySeconds}s"
    Start-Sleep -Seconds $RestartDelaySeconds
    continue
  }
  Decide $code
}
