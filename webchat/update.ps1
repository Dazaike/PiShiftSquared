# Installs a downloaded PiShift² release over this one: closes the app, waits for its bridge to go, copies the new
# files and opens the app again. The bridge starts it outside its own process tree (see updates.ts).
param(
  [Parameter(Mandatory)][string]$Dest,
  [Parameter(Mandatory)][string]$Source,
  [Parameter(Mandatory)][string]$Work,
  [Parameter(Mandatory)][int]$Port,
  [Parameter(Mandatory)][int]$BridgeId
)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $Dest 'PiShiftSquared.exe'
$failure = $null

try {
  # Time for the bridge's last answer to reach the app.
  Start-Sleep -Seconds 1
  # Only this install's app: a development build runs beside it under the same name.
  foreach ($app in @(Get-Process PiShiftSquared -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })) {
    if ($app.CloseMainWindow()) { [void]$app.WaitForExit(10000) }
    if (-not $app.HasExited) {
      Stop-Process -InputObject $app -Force
      [void]$app.WaitForExit(10000)
    }
  }

  # native.ps1 stops the bridge once the app is gone. One it didn't start is stopped here.
  function Test-Port {
    [bool]([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
      Where-Object Port -eq $Port)
  }
  for ($i = 0; $i -lt 300 -and (Test-Port); $i++) { Start-Sleep -Milliseconds 50 }
  if (Test-Port) {
    if (Get-Process -Id $BridgeId -ErrorAction SilentlyContinue) { taskkill /PID $BridgeId /T /F | Out-Null }
    for ($i = 0; $i -lt 100 -and (Test-Port); $i++) { Start-Sleep -Milliseconds 50 }
  }

  # A file can stay locked a moment after its process ends.
  for ($try = 1; ; $try++) {
    try {
      Copy-Item (Join-Path $Source '*') $Dest -Recurse -Force
      break
    } catch {
      if ($try -ge 5) { throw }
      Start-Sleep -Seconds 2
    }
  }
} catch {
  $failure = $_.Exception.Message
}

# Opens again whether or not the copy worked.
Start-Process "$env:SystemRoot\System32\conhost.exe" -WorkingDirectory $Dest `
  -ArgumentList "--headless powershell -NoProfile -ExecutionPolicy Bypass -File `"$Dest\webchat\native.ps1`""
Remove-Item $Work -Recurse -Force -ErrorAction SilentlyContinue

if ($failure) {
  Add-Type -AssemblyName System.Windows.Forms
  $name = "PiShift$([char]0x00B2)"
  [void][Windows.Forms.MessageBox]::Show("The update did not finish: $failure`n`nRun the newest setup to repair $name.", $name)
  exit 1
}
