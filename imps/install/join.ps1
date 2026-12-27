#!/usr/bin/env pwsh
#requires -Version 7.0
# A new PC has only Windows PowerShell 5.1: run imps/bootstrap.ps1 there, it installs the rest and calls this.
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
# The two persistent writes and reads; a test that defines these first keeps the real user environment untouched.
if (-not (Test-Path function:Get-UserEnv)) { function Get-UserEnv($n) { [Environment]::GetEnvironmentVariable($n, 'User') } }
if (-not (Test-Path function:Set-UserEnv)) { function Set-UserEnv($n, $v) { [Environment]::SetEnvironmentVariable($n, $v, 'User') } }

Write-Host "`ntools:" -ForegroundColor Cyan
$tools = [ordered]@{ git = 'Git.Git'; node = 'OpenJS.NodeJS.LTS'; gh = 'GitHub.cli'; docker = 'Docker.DockerDesktop' }
foreach ($t in $tools.Keys) {
    if (Get-Command $t -ErrorAction SilentlyContinue) { Ok $t; continue }
    if ($Install) { & winget install -e --id $tools[$t] --accept-source-agreements --accept-package-agreements }
    Bad $t "winget install -e --id $($tools[$t])   (then open a new terminal)"
}
# The runner starts this exact file (runner-claude.mjs), so `claude` answering in a shell is not enough.
$claude = if ($env:IMPS_CLAUDE_BIN) { $env:IMPS_CLAUDE_BIN } else { Join-Path "$env:APPDATA" 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe' }
$npmArgs = 'install', '-g', '--allow-scripts=@anthropic-ai/claude-code', '@anthropic-ai/claude-code'
if ($Install -and -not (Test-Path -LiteralPath $claude) -and (Get-Command npm -ErrorAction SilentlyContinue)) { & npm @npmArgs }
if (Test-Path -LiteralPath $claude) { Ok 'claude' } else { Bad 'claude' "npm $($npmArgs -join ' ')   (no login needed: imps use the 9router)" }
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
$free = [math]::Round([IO.DriveInfo]::new($CodePath).AvailableFreeSpace / 1GB)
if ($free -lt 60) { Note "$free GB disk free; images and worktrees want about 60" } else { Ok "$free GB disk free" }

Write-Host "`nfleet:" -ForegroundColor Cyan
# Claims, heartbeats and leases name the machine, so two with one name would release each other's work.
$configPath = Join-Path $HomePath 'config.json'
$ledger = Join-Path $HomePath 'runs.jsonl'
$worked = (Test-Path -LiteralPath $ledger) -and (Get-Item -LiteralPath $ledger).Length -gt 0
$config = $null
if (Test-Path -LiteralPath $configPath) { try { $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json } catch { $config = $null } }
$workerConfig = $config -and $config.PSObject.Properties['roles']
# A join that stopped halfway has a config and may have a heartbeat of its own: that is not a second machine.
$fresh = -not $worked -and -not $workerConfig
# No `roles` means every role. With run history that is the control machine, which must not be demoted.
if ($worked -and -not $workerConfig) { Bad "this PC already runs imps with every role ($configPath)" 'It looks like the control PC: do not join it. To make it a worker, move config.json away and rerun.' }
$beats = @(& gh issue list -R "$($Owners[0])/.github" --state open --search 'imps heartbeat in:title' --json title --jq '.[].title')
if ($fresh -and ($beats | Where-Object { $_.Trim() -eq "imps heartbeat: $env:COMPUTERNAME" })) { Bad "another machine is already called $env:COMPUTERNAME" 'Rename this PC (Settings > System > About), restart, rerun.' }
else { Ok "machine name $env:COMPUTERNAME; already in the fleet: $(($beats -replace 'imps heartbeat: ', '') -join ', ')" }

# Claims expire on the clock: one that is far off would free another machine's live run.
$date = (& gh api -i rate_limit | Select-String '^Date: (.+)$').Matches[0].Groups[1].Value
$skew = [math]::Abs(((Get-Date).ToUniversalTime() - [DateTimeOffset]::Parse($date).UtcDateTime).TotalSeconds)
if ($skew -gt 120) { Bad "clock is off by $([int]$skew) s" 'Settings > Time & language > Date & time > Sync now' } else { Ok 'clock matches GitHub' }

$saved = if ($env:NINEROUTER_URL) { $env:NINEROUTER_URL } else { Get-UserEnv 'NINEROUTER_URL' } # an old terminal does not see the saved one
$url = if ($RouterUrl) { $RouterUrl } elseif ($saved) { $saved } else { 'http://localhost:20128' }
$url = $url.TrimEnd('/') -replace '/v1$', ''
$code = 0
try { $code = [int](Invoke-WebRequest "$url/v1/models" -TimeoutSec 6 -SkipHttpErrorCheck).StatusCode } catch { $code = 0 }
if ($code -gt 0 -and $code -lt 500) { Ok "9router answers at $url" } else {
    Bad "no 9router at $url" 'Give -RouterUrl http://<control PC name or IP>:20128, or start one here. Check, in order:'
    Write-Host @"
       1. both PCs are on the same network; a name can fail where the IP works (ipconfig on the control PC)
       2. from this PC: Test-NetConnection $(([Uri]$url).Host) -Port $(([Uri]$url).Port)
       3. the control PC is on, with Docker Desktop and 9router running
       4. its firewall allows inbound TCP $(([Uri]$url).Port) on its current network profile (Get-NetConnectionProfile there shows Public or Private)
"@
}
if ($code -eq 200 -and -not $env:NINEROUTER_KEY) { Note 'that router lists models without a key; turn on its API key requirement before sharing it' }

if ($bad) { Write-Host "`n$bad to fix, then rerun." -ForegroundColor Red; exit 1 }
if ($Check) { Write-Host "`nready to join: rerun without -Check." -ForegroundColor Green; exit 0 }

Write-Host "`nsetting up:" -ForegroundColor Cyan
Set-UserEnv 'NINEROUTER_URL' "$url/v1"; $env:NINEROUTER_URL = "$url/v1"
if (-not $env:NINEROUTER_KEY) { $env:NINEROUTER_KEY = Get-UserEnv 'NINEROUTER_KEY' }
if (-not $env:NINEROUTER_KEY) {
    $env:NINEROUTER_KEY = [Net.NetworkCredential]::new('', (Read-Host '9router key (hidden)' -AsSecureString)).Password
}
$code = 0
$auth = @{ 'x-api-key' = $env:NINEROUTER_KEY; Authorization = "Bearer $env:NINEROUTER_KEY" }
try { $code = [int](Invoke-WebRequest "$url/v1/models" -Headers $auth -TimeoutSec 15 -SkipHttpErrorCheck).StatusCode } catch { $code = 0 }
if ($code -in 401, 403) {
    Set-UserEnv 'NINEROUTER_KEY' $null; $env:NINEROUTER_KEY = $null
    Write-Host '  MISS the router refused that key. Rerun and type it again.' -ForegroundColor Red; exit 1
}
Set-UserEnv 'NINEROUTER_KEY' $env:NINEROUTER_KEY
Ok 'router address and key saved for this user'

New-Item -ItemType Directory -Force -Path $HomePath, $CodePath | Out-Null
if ($workerConfig) { Ok "kept $configPath" }
else {
    # A config without roles (setup.ps1 run by hand) or a cut-off one would run control loops here too.
    if (Test-Path -LiteralPath $configPath) { Move-Item -LiteralPath $configPath -Destination "$configPath.bak" -Force; Note "replaced a config without roles (old one: $configPath.bak)" }
    # Only `dispatch`: this machine runs imps. Everything that files, grooms, reviews or merges stays on the control machine.
    [ordered]@{
        roles = @('dispatch'); feed = $false; rsi = $false; tastemaker = $false; split = $false; groom = $false; felguard = $false; guardPins = $false
        heartbeat = $true; labelWatch = $true; cooldownMs = 0; dailyCap = 400
        owners = $Owners; excludeRepos = $Skip; codePath = $CodePath
    } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
    Ok "wrote $configPath (worker only)"
}
# warlock.mjs fails a machine with no ledger at all; a new worker has simply not run yet.
if (-not (Test-Path -LiteralPath $ledger)) { New-Item -ItemType File -Path $ledger | Out-Null }

$wsl = Join-Path $env:USERPROFILE '.wslconfig'
if (Test-Path -LiteralPath $wsl) { Ok "kept $wsl" }
else {
    "[wsl2]`nmemory=$([math]::Floor($ram * 0.6))GB`nprocessors=$([math]::Max(2, $threads - 2))`n" | Set-Content -LiteralPath $wsl -Encoding ascii
    Note "gave Docker $([math]::Floor($ram * 0.6)) GB; run 'wsl --shutdown' and restart Docker Desktop once for it to apply"
}

Set-UserEnv 'IMPS_LOCKFILE_LANE' '0' # control machine only
& powercfg /change standby-timeout-ac 0 # a sleeping worker loses its claims after 90 minutes
if ($LASTEXITCODE -eq 0) { Ok 'sleep is off while plugged in' } else { Note 'turn off sleep by hand (Settings > System > Power)' }
& git config --global core.longpaths true
& gh auth setup-git # without it git asks in a window that a scheduled task never shows
# The dispatcher skips a repo that has no checkout here.
$missed = @()
foreach ($o in $Owners) {
    $repos = @(& gh repo list $o --no-archived --source --limit 200 --json name --jq '.[].name')
    if ($LASTEXITCODE -ne 0) { $missed += "$o (could not list its repos)"; continue }
    foreach ($r in $repos) {
        $dir = Join-Path $CodePath $r
        if ($Skip -contains $r) { continue }
        if (Test-Path -LiteralPath $dir) {
            & git -C $dir rev-parse -q --verify HEAD *> $null
            if ($LASTEXITCODE -ne 0) { $missed += "$r (no commit in $dir; if the clone was cut off, delete that folder)" }
            continue
        }
        & gh repo clone "$o/$r" $dir -- -q
        if ($LASTEXITCODE -eq 0) { Ok "cloned $o/$r" } else { $missed += "$o/$r" }
    }
}

& (Join-Path $PSScriptRoot 'setup.ps1') -HomePath $HomePath -CodePath $CodePath
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($missed) { Note "not cloned, so this PC will skip them (rerun to retry): $($missed -join '; ')" }
Write-Host "`njoined. Restart this PC once (scheduled tasks then see the new settings), sign in, and run:" -ForegroundColor Cyan
Write-Host "  pwsh -File `"$(Join-Path "$env:LOCALAPPDATA" 'imps-runner/imps/doctor.ps1')`""
exit 0
