# First script on a new Windows PC, in the Windows PowerShell 5.1 it already has. It installs what is missing, says
# when to restart or open a new terminal, and hands over to install/join.ps1. Run it again until it says joined.
#   powershell -ExecutionPolicy Bypass -File imps-bootstrap.ps1 -RouterUrl http://<control PC name>:20128
# As the new main PC, with its own 9router and the old main PC's state (install/handoff.ps1): -Main -From <folder>
[CmdletBinding()]
param([string]$RouterUrl = '', [switch]$Check, [switch]$LocalModel, [switch]$Main, [string]$From = '')
# Not 'Stop': 5.1 turns any line a native command writes to stderr into a terminating error. Exit codes are checked.
$ErrorActionPreference = 'Continue'
if (-not (Test-Path function:Update-Path)) {
    function Update-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User') -join ';' }
}
function Has($name) { [bool](Get-Command $name -ErrorAction SilentlyContinue) }
function Stop-Here($next) { Write-Host "`n>> $next" -ForegroundColor Yellow; exit 2 }
$again = 'then run the same line again.'

Update-Path
if (-not (Has winget)) { Stop-Here "winget is missing. Update 'App Installer' in the Microsoft Store, $again" }
$firmware = @(Get-CimInstance Win32_Processor | Where-Object { $_.VirtualizationFirmwareEnabled }).Count
if (-not (Get-CimInstance Win32_ComputerSystem).HypervisorPresent -and -not $firmware) {
    Stop-Here "Virtualization is off. Turn on 'SVM Mode' (AMD) or 'Intel VT-x' in the BIOS, $again"
}
$wsl = $false
if (Has wsl) { & wsl --status *> $null; $wsl = $LASTEXITCODE -eq 0 }
if (-not $wsl) {
    if ($Check) { Stop-Here 'WSL 2 is not installed.' }
    Start-Process wsl.exe -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait
    Stop-Here "Installed WSL 2. RESTART this PC, $again"
}

$tools = [ordered]@{ git = 'Git.Git'; gh = 'GitHub.cli'; pwsh = 'Microsoft.PowerShell'; node = 'OpenJS.NodeJS.LTS'; docker = 'Docker.DockerDesktop' }
$missing = @($tools.Keys | Where-Object { -not (Has $_) })
if ($Check -and $missing) { Stop-Here "Not installed yet: $($missing -join ', ')." }
foreach ($t in $missing) {
    Write-Host "`ninstalling $($tools[$t]) (click Yes if Windows asks)" -ForegroundColor Cyan
    & winget install -e --id $tools[$t] --accept-source-agreements --accept-package-agreements
    Update-Path
    if (-not (Has $t)) { Stop-Here "$t is not on PATH yet. Restart this PC (or open a new terminal if winget asked for no restart), $again" }
}

$claude = Join-Path "$env:APPDATA" 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'
if (-not (Test-Path -LiteralPath $claude)) {
    if ($Check) { Stop-Here 'Claude Code is not installed yet.' }
    & npm.cmd install -g --allow-scripts=@anthropic-ai/claude-code '@anthropic-ai/claude-code'
    if (-not (Test-Path -LiteralPath $claude)) { Stop-Here "Claude Code did not install to $claude. Read the npm output above, $again" }
}

& gh auth status *> $null
if ($LASTEXITCODE -ne 0) {
    if ($Check) { Stop-Here 'gh is not signed in.' }
    # `workflow`: without it a push that touches .github/workflows is refused.
    & gh auth login --hostname github.com --git-protocol https --web --scopes workflow
    if ($LASTEXITCODE -ne 0) { Stop-Here "GitHub sign-in did not finish; $again" }
}
elseif (-not $Check -and (& gh auth status 2>&1 | Out-String) -notmatch "'workflow'") { & gh auth refresh --hostname github.com --scopes workflow }

& docker info *> $null
if ($LASTEXITCODE -ne 0) {
    $desktop = Join-Path "$env:ProgramFiles" 'Docker/Docker/Docker Desktop.exe'
    if (-not $Check -and (Test-Path -LiteralPath $desktop)) { Start-Process -FilePath $desktop }
    Stop-Here "Docker is not running. In Docker Desktop: accept the terms (no account needed), turn on Settings > General > 'Start Docker Desktop when you sign in', wait for 'Engine running', $again If it says you lack access, sign out and in first."
}

$kit = Join-Path "$env:LOCALAPPDATA" 'imps-bootstrap-kit'
if (-not (Test-Path -LiteralPath (Join-Path $kit '.git'))) {
    if ($Check) { Stop-Here 'Tools are ready. Run without -Check to fetch the kit and join.' }
    & git clone -q https://github.com/nitsuah/.github.git $kit
}
elseif (-not $Check) { & git -C $kit pull -q --ff-only }
if ($LASTEXITCODE -ne 0) { Stop-Here "Could not fetch the kit into $kit (delete that folder if it is broken), $again" }

$join = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $kit 'imps/install/join.ps1'))
if ($RouterUrl) { $join += '-RouterUrl', $RouterUrl }
if ($Check) { $join += '-Check' }
if ($LocalModel) { $join += '-LocalModel' }
if ($Main) { $join += '-Main' }
if ($From) { $join += '-From', $From }
& pwsh @join
exit $LASTEXITCODE
