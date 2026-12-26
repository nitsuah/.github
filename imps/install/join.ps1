#!/usr/bin/env pwsh
# Add this PC to the imps fleet as a worker: it runs imps from the shared GitHub queue and nothing else. The control
# machine keeps the single-owner loops (filing issues, grooming, reviews, merges), so nothing is done twice.
#
#   pwsh -File imps/join.ps1 -Check                              # look only, change nothing
#   pwsh -File imps/join.ps1 -Install                            # install missing tools with winget/npm, then rerun
#   pwsh -File imps/join.ps1 -RouterUrl http://192.168.1.20:20128   # join, using the 9router on another machine
#   pwsh -File imps/join.ps1                                     # join, with a 9router on this machine
#
# Asks for the 9router key once (typed hidden, saved to your user environment). Safe to rerun. Undo: imps/uninstall.ps1.
[CmdletBinding()]
param(
    [string]$RouterUrl = '',
    [string[]]$Owners = @('nitsuah', 'Nitsuah-Labs'),
    [string[]]$Skip = @('security-program', '9router'),
    [string]$HomePath = $(if ($env:IMPS_HOME) { $env:IMPS_HOME } else { Join-Path $env:USERPROFILE '.imps' }),
    [string]$CodePath = $(if ($env:IMPS_CODE) { $env:IMPS_CODE } else { Join-Path $env:USERPROFILE 'code' }),
    [switch]$Check,
    [switch]$Install
)
$ErrorActionPreference = 'Stop'
$bad = 0
function Ok($m) { Write-Host "  ok   $m" -ForegroundColor Green }
function Bad($m, $fix) { Write-Host "  MISS $m" -ForegroundColor Red; Write-Host "       $fix"; $script:bad++ }
function Note($m) { Write-Host "  note $m" -ForegroundColor Yellow }

Write-Host "`ntools:" -ForegroundColor Cyan
$tools = [ordered]@{ git = 'Git.Git'; node = 'OpenJS.NodeJS.LTS'; gh = 'GitHub.cli'; docker = 'Docker.DockerDesktop' }
foreach ($t in $tools.Keys) {
    if (Get-Command $t -ErrorAction SilentlyContinue) { Ok $t; continue }
    if ($Install) { & winget install -e --id $tools[$t] --accept-source-agreements --accept-package-agreements }
    Bad $t "winget install -e --id $($tools[$t])   (then open a new terminal)"
}
if (Get-Command claude -ErrorAction SilentlyContinue) { Ok 'claude' }
else {
    if ($Install -and (Get-Command npm -ErrorAction SilentlyContinue)) { & npm install -g '@anthropic-ai/claude-code' }
    Bad 'claude' 'npm install -g @anthropic-ai/claude-code   (no login needed: imps use the 9router)'
}
if ($bad) { Write-Host "`n$bad missing. Fix those, open a new terminal and rerun." -ForegroundColor Red; exit 1 }

& gh auth status 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) { Ok 'gh signed in' } else { Bad 'gh not signed in' 'gh auth login' }
& docker info 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) { Ok 'docker running' } else { Bad 'docker not running' 'Start Docker Desktop and turn on "Start when you sign in".' }

Write-Host "`nhardware:" -ForegroundColor Cyan
$cs = Get-CimInstance Win32_ComputerSystem
$ram = [math]::Round($cs.TotalPhysicalMemory / 1GB)
$threads = $cs.NumberOfLogicalProcessors
Ok "$ram GB memory, $threads threads: up to $([math]::Max(2, [math]::Min(14, [math]::Floor([math]::Min($ram / 3, $threads / 2))))) imps at once"
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { & nvidia-smi --query-gpu=name,memory.total --format=csv,noheader | ForEach-Object { Ok "gpu $_ (not used by imps yet)" } }
$free = [math]::Round((Get-PSDrive -Name (Split-Path $CodePath -Qualifier).TrimEnd(':')).Free / 1GB)
if ($free -lt 60) { Note "$free GB disk free; images and worktrees want about 60" } else { Ok "$free GB disk free" }

Write-Host "`nfleet:" -ForegroundColor Cyan
# Claims, heartbeats and leases name the machine, so two with one name would release each other's work.
$fresh = -not (Test-Path -LiteralPath (Join-Path $HomePath 'runs.jsonl'))
$beats = @(& gh issue list -R "$($Owners[0])/.github" --state open --search 'imps heartbeat in:title' --json title --jq '.[].title')
if ($fresh -and ($beats | Where-Object { $_.Trim() -eq "imps heartbeat: $env:COMPUTERNAME" })) { Bad "another machine is already called $env:COMPUTERNAME" 'Rename this PC (Settings > System > About), restart, rerun.' }
else { Ok "machine name $env:COMPUTERNAME; already in the fleet: $(($beats -replace 'imps heartbeat: ', '') -join ', ')" }

# Claims expire on the clock: one that is far off would free another machine's live run.
$date = (& gh api -i rate_limit | Select-String '^Date: (.+)$').Matches[0].Groups[1].Value
$skew = [math]::Abs(((Get-Date).ToUniversalTime() - [DateTimeOffset]::Parse($date).UtcDateTime).TotalSeconds)
if ($skew -gt 120) { Bad "clock is off by $([int]$skew) s" 'Settings > Time & language > Date & time > Sync now' } else { Ok 'clock matches GitHub' }

$url = if ($RouterUrl) { $RouterUrl.TrimEnd('/') -replace '/v1$', '' } elseif ($env:NINEROUTER_URL) { $env:NINEROUTER_URL.TrimEnd('/') -replace '/v1$', '' } else { 'http://localhost:20128' }
$code = 0
try { $code = [int](Invoke-WebRequest "$url/v1/models" -TimeoutSec 6 -SkipHttpErrorCheck).StatusCode } catch { $code = 0 }
if ($code -gt 0 -and $code -lt 500) { Ok "9router answers at $url" } else { Bad "no 9router at $url" 'Give -RouterUrl http://<ip of the PC running it>:20128, or start one here.' }
if ($code -eq 200 -and -not $env:NINEROUTER_KEY) { Note 'that router lists models without a key; turn on its API key requirement before sharing it' }

if ($bad) { Write-Host "`n$bad to fix, then rerun." -ForegroundColor Red; exit 1 }
if ($Check) { Write-Host "`nready to join: rerun without -Check." -ForegroundColor Green; exit 0 }

Write-Host "`nsetting up:" -ForegroundColor Cyan
[Environment]::SetEnvironmentVariable('NINEROUTER_URL', "$url/v1", 'User'); $env:NINEROUTER_URL = "$url/v1"
if (-not $env:NINEROUTER_KEY) { $env:NINEROUTER_KEY = [Environment]::GetEnvironmentVariable('NINEROUTER_KEY', 'User') }
if (-not $env:NINEROUTER_KEY) {
    $env:NINEROUTER_KEY = [Net.NetworkCredential]::new('', (Read-Host '9router key (hidden)' -AsSecureString)).Password
    [Environment]::SetEnvironmentVariable('NINEROUTER_KEY', $env:NINEROUTER_KEY, 'User')
}
Ok 'router address and key saved for this user'

New-Item -ItemType Directory -Force -Path $HomePath, $CodePath | Out-Null
$configPath = Join-Path $HomePath 'config.json'
if (Test-Path -LiteralPath $configPath) { Ok "kept $configPath" }
else {
    # Only `dispatch`: this machine runs imps. Everything that files, grooms, reviews or merges stays on the control machine.
    [ordered]@{
        roles = @('dispatch'); feed = $false; rsi = $false; tastemaker = $false; split = $false; groom = $false; felguard = $false; guardPins = $false
        heartbeat = $true; labelWatch = $true; cooldownMs = 0; dailyCap = 400
        owners = $Owners; excludeRepos = $Skip; codePath = $CodePath
    } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
    Ok "wrote $configPath (worker only)"
}

$wsl = Join-Path $env:USERPROFILE '.wslconfig'
if (Test-Path -LiteralPath $wsl) { Ok "kept $wsl" }
else {
    "[wsl2]`nmemory=$([math]::Floor($ram * 0.6))GB`nprocessors=$([math]::Max(2, $threads - 2))`n" | Set-Content -LiteralPath $wsl -Encoding ascii
    Note "gave Docker $([math]::Floor($ram * 0.6)) GB; run 'wsl --shutdown' and restart Docker Desktop once for it to apply"
}

[Environment]::SetEnvironmentVariable('IMPS_LOCKFILE_LANE', '0', 'User') # control machine only
& powercfg /change standby-timeout-ac 0 # a sleeping worker loses its claims after 90 minutes
if ($LASTEXITCODE -eq 0) { Ok 'sleep is off while plugged in' } else { Note 'turn off sleep by hand (Settings > System > Power)' }
& git config --global core.longpaths true
# The dispatcher skips a repo that has no checkout here.
foreach ($o in $Owners) {
    foreach ($r in @(& gh repo list $o --no-archived --source --limit 200 --json name --jq '.[].name')) {
        $dir = Join-Path $CodePath $r
        if (($Skip -contains $r) -or (Test-Path -LiteralPath $dir)) { continue }
        & gh repo clone "$o/$r" $dir -- -q
        if ($LASTEXITCODE -eq 0) { Ok "cloned $o/$r" } else { Note "could not clone $o/$r" }
    }
}

& (Join-Path $PSScriptRoot 'setup.ps1') -HomePath $HomePath -CodePath $CodePath
exit $LASTEXITCODE
