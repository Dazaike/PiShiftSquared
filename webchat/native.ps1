# Opens PiShift² (with -Dev, the development build): starts the bridge if nothing serves it yet, runs the app against
# it, and once the app closes has the bridge it started stop everything its agents run, and itself.
param([switch]$Dev)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
# A release folder carries the exe beside this script's folder.
$app = Join-Path $repo 'PiShiftSquared.exe'
if (-not (Test-Path $app)) { $app = Join-Path $env:LOCALAPPDATA 'PiShiftSquared\PiShiftSquared.exe' }
$log = Join-Path $env:LOCALAPPDATA 'PiShiftSquared\bridge.log'
$state = Join-Path $env:USERPROFILE '.omp\PiShiftSquared\state.json'
$port = 4114

$appArgs = @('--live', '--server', "http://127.0.0.1:$port")
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
if ($Dev) {
  # A copy runs, so the build can be replaced while the app is open. Plugins load from the source.
  $built = Join-Path $repo 'app\target\dev-fast\PiShiftSquared.exe'
  $app = Join-Path $env:LOCALAPPDATA 'PiShiftSquared\dev\PiShiftSquared.exe'
  New-Item -ItemType Directory -Force (Split-Path $app) | Out-Null
  # Fails only while that copy is already running; launching it then just focuses its window.
  Copy-Item $built $app -Force -ErrorAction SilentlyContinue
  $appArgs += '--plugin-hot'
}

# Reads the listener table: connecting to a closed port takes Windows 2 seconds to fail.
function Test-Bridge {
  [bool]([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
    Where-Object Port -eq $port)
}

function Stop-With($message) {
  Add-Type -AssemblyName System.Windows.Forms
  [void][Windows.Forms.MessageBox]::Show($message, 'PiShift²')
  exit 1
}

$bridge = $null
if (-not (Test-Bridge)) {
  $bun = Join-Path $env:APPDATA 'npm\node_modules\bun\bin\bun.exe'
  if (-not (Test-Path $bun)) { $bun = (Get-Command bun.exe -ErrorAction SilentlyContinue).Source }
  if (-not $bun) { Stop-With 'Bun was not found, so the bridge to omp could not start.' }
  $bridge = Start-Process $bun -ArgumentList 'run', 'webchat/server.ts', '--no-open', '--no-project' -WorkingDirectory $repo `
    -WindowStyle Hidden -RedirectStandardError $log -PassThru
  for ($i = 0; $i -lt 400 -and -not (Test-Bridge); $i++) {
    if ($bridge.HasExited) { break }
    Start-Sleep -Milliseconds 50
  }
  if (-not (Test-Bridge)) { Stop-With "The bridge to omp did not start. See $log" }
}

try {
  $env:OPENCODE_SERVER_PASSWORD = (Get-Content $state -Raw | ConvertFrom-Json).token
  # -NoNewWindow: a development build is a console program, which would otherwise open a console.
  Start-Process $app -ArgumentList $appArgs -NoNewWindow -Wait
} finally {
  if ($bridge -and -not $bridge.HasExited) {
    # The bridge stops everything its agents started, then exits.
    try {
      $auth = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("opencode:$env:OPENCODE_SERVER_PASSWORD"))
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/shutdown" -Headers @{ Authorization = $auth } -TimeoutSec 10 | Out-Null
    } catch {}
    # If it didn't: its whole tree, so the omp processes go with it.
    if (-not $bridge.WaitForExit(3000)) { taskkill /PID $bridge.Id /T /F | Out-Null }
  }
}
