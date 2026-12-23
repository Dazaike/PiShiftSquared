# Installs PiShift² for the current user from the payload.zip beside this script.
param([switch]$NoLaunch)
$ErrorActionPreference = 'Stop'
$dest = Join-Path $env:LOCALAPPDATA 'Programs\PiShiftSquared'
$name = "PiShift$([char]0x00B2)"

function Tell($message) {
  Add-Type -AssemblyName System.Windows.Forms
  [void][Windows.Forms.MessageBox]::Show($message, $name)
}

try {
  $unpacked = Join-Path $env:TEMP "PiShiftSquared-setup-$PID"
  Expand-Archive -Path (Join-Path $PSScriptRoot 'payload.zip') -DestinationPath $unpacked -Force
  New-Item -ItemType Directory -Force $dest | Out-Null
  Copy-Item (Join-Path $unpacked 'PiShiftSquared\*') $dest -Recurse -Force
  Remove-Item $unpacked -Recurse -Force

  $launch = "--headless powershell -NoProfile -ExecutionPolicy Bypass -File `"$dest\webchat\native.ps1`""
  $shell = New-Object -ComObject WScript.Shell
  $menu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
  $desktop = [Environment]::GetFolderPath('Desktop')
  foreach ($folder in $menu, $desktop) {
    New-Item -ItemType Directory -Force $folder | Out-Null
    # A shortcut already on the desktop is left as it is.
    if ($folder -eq $desktop -and (Test-Path (Join-Path $folder "$name.lnk"))) { continue }
    # WScript.Shell saves only ANSI names reliably: made under a plain name, then renamed.
    $plain = Join-Path $folder 'PiShiftSquared.lnk'
    $link = $shell.CreateShortcut($plain)
    $link.TargetPath = "$env:SystemRoot\System32\conhost.exe"
    $link.Arguments = $launch
    $link.WorkingDirectory = $dest
    $link.IconLocation = "$dest\PiShiftSquared.exe,0"
    $link.Save()
    Move-Item -Force $plain (Join-Path $folder "$name.lnk")
  }
} catch {
  Tell "Setup did not finish: $($_.Exception.Message)`n`nClose $name if it is open, then run setup again."
  exit 1
}

if (-not $NoLaunch) { Start-Process "$env:SystemRoot\System32\conhost.exe" -ArgumentList $launch -WorkingDirectory $dest }
