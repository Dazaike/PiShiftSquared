# Wraps a release zip and install.ps1 in one self-extracting setup exe, with Windows' own IExpress.
param([Parameter(Mandatory)][string]$Zip, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
$work = Join-Path $env:SystemDrive '\Temp\pishift-setup'
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $work | Out-Null
Copy-Item $Zip (Join-Path $work 'payload.zip')
Copy-Item (Join-Path $PSScriptRoot 'install.ps1') $work
$target = Join-Path $work 'setup.exe'
@"
[Version]
Class=IEXPRESS
SEDVersion=3
[Options]
PackagePurpose=InstallApp
ShowInstallProgramWindow=1
HideExtractAnimation=0
UseLongFileName=1
InsideCompressed=0
CAB_FixedSize=0
CAB_ResvCodeSigning=0
RebootMode=N
InstallPrompt=
DisplayLicense=
FinishMessage=
TargetName=$target
FriendlyName=PiShift Squared Setup
AppLaunched=powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File install.ps1
PostInstallCmd=<None>
AdminQuietInstCmd=
UserQuietInstCmd=
SourceFiles=SourceFiles
[SourceFiles]
SourceFiles0=$work\
[SourceFiles0]
payload.zip=
install.ps1=
"@ | Set-Content (Join-Path $work 'setup.sed') -Encoding ASCII
Start-Process "$env:SystemRoot\System32\iexpress.exe" -ArgumentList '/N', '/Q', (Join-Path $work 'setup.sed') -Wait
if (-not (Test-Path $target)) { throw 'IExpress made no setup exe' }
Move-Item -Force $target $Out
Remove-Item $work -Recurse -Force
