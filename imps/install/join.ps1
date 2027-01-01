#!/usr/bin/env pwsh
#requires -Version 7.0
# A new PC has only Windows PowerShell 5.1: run imps/bootstrap.ps1 there, it installs the rest and calls this.
# Add this PC to the imps fleet. Every PC runs imps from the shared GitHub queue. A full PC (-Main) has its own 9router
# and can also file, review and merge; have as many as you like, they elect one at a time to do that (leader.mjs). Without
# -Main it is a worker, which only runs imps.
#
#   pwsh -File imps/join.ps1 -Check                              # look only, change nothing
#   pwsh -File imps/join.ps1 -Install                            # install missing tools with winget/npm, then rerun
#   pwsh -File imps/join.ps1 -RouterUrl http://192.168.1.20:20128   # join, using the 9router on another machine
#   pwsh -File imps/join.ps1                                     # join, with a 9router on this machine
#   pwsh -File imps/join.ps1 -LocalModel                         # join on motor-pool's model node on this machine, no 9router
#   pwsh -File imps/join.ps1 -Main [-From <handoff folder>]       # be a full machine: its own 9router and every loop
#
# Asks for the 9router key once (typed hidden, saved to your user environment). Safe to rerun. Undo: imps/uninstall.ps1.
[CmdletBinding()]
param(
    [string]$RouterUrl = '',
    [string[]]$Owners = @('nitsuah', 'Nitsuah-Labs'),
    [string[]]$Skip = @(),
    [string]$HomePath = $(if ($env:IMPS_HOME) { $env:IMPS_HOME } else { Join-Path $env:USERPROFILE '.imps' }),
    [string]$CodePath = $(if ($env:IMPS_CODE) { $env:IMPS_CODE } else { Join-Path $env:USERPROFILE 'code' }),
    [switch]$Check,
    [switch]$Install,
    [switch]$LocalModel,
    [switch]$Main,
    [string]$From = ''
)
$ErrorActionPreference = 'Stop'
if ($Main -and ($LocalModel -or $RouterUrl)) { Write-Host '-Main runs its own 9router: use it without -RouterUrl and -LocalModel.' -ForegroundColor Red; exit 1 }
if ($From -and -not ($Main -and (Test-Path -LiteralPath (Join-Path $From 'imps-home/config.json')))) { Write-Host "-From needs -Main and a folder made by install/handoff.ps1 (no imps-home/config.json in $From)." -ForegroundColor Red; exit 1 }
if (-not $Skip) { $Skip = @('9router') + @(if (-not $Main) { 'security-program' }) }
. (Join-Path $PSScriptRoot 'router-here.ps1')
$RouterNew = $false # set by Start-RouterHere when it makes the .env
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
$signedIn = $LASTEXITCODE -eq 0
if ($signedIn) { Ok 'gh signed in' } else { Bad 'gh not signed in' 'gh auth login' }
& docker info 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) { Ok 'docker running' } else { Bad 'docker not running' 'Start Docker Desktop and turn on "Start when you sign in".' }

Write-Host "`nhardware:" -ForegroundColor Cyan
$cs = Get-CimInstance Win32_ComputerSystem
$ram = [math]::Round($cs.TotalPhysicalMemory / 1GB)
$threads = $cs.NumberOfLogicalProcessors
Ok "$ram GB memory, $threads threads: starts with 2 imps at once, room for about $([math]::Max(2, [math]::Min(14, [math]::Floor([math]::Min($ram / 3, $threads / 2)))))"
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
$fresh = -not $worked -and -not $workerConfig -and -not ($Main -and $config)
# No `roles` means every role. With run history that is a full machine, which must not be demoted.
if ($Main -and $workerConfig) { Bad "this PC is set up as a worker ($configPath)" 'To make it a full PC, move config.json away and rerun.' }
if ($worked -and -not $workerConfig -and -not $Main) { Bad "this PC already runs imps with every role ($configPath)" 'It looks like a control PC: rerun with -Main to keep it one. To make it a worker, move config.json away and rerun.' }
# Both reads need a sign-in: without one they crashed the script before it could say what to fix.
if ($signedIn) {
$beats = @(& gh issue list -R "$($Owners[0])/.github" --state open --search 'imps heartbeat in:title' --json title --jq '.[].title')
if ($fresh -and ($beats | Where-Object { $_.Trim() -eq "imps heartbeat: $env:COMPUTERNAME" })) { Bad "another machine is already called $env:COMPUTERNAME" 'Rename this PC (Settings > System > About), restart, rerun.' }
else { Ok "machine name $env:COMPUTERNAME; already in the fleet: $(($beats -replace 'imps heartbeat: ', '') -join ', ')" }

# Claims expire on the clock: one that is far off would free another machine's live run.
$date = & gh api -i rate_limit | Select-String '^Date: (.+)$'
if (-not $date) { Bad 'could not read the time from GitHub' 'Check the network, then rerun.' }
else {
    $skew = [math]::Abs(((Get-Date).ToUniversalTime() - [DateTimeOffset]::Parse($date.Matches[0].Groups[1].Value).UtcDateTime).TotalSeconds)
    if ($skew -gt 120) { Bad "clock is off by $([int]$skew) s" 'Settings > Time & language > Date & time > Sync now' } else { Ok 'clock matches GitHub' }
}
}

$saved = if ($env:NINEROUTER_URL) { $env:NINEROUTER_URL } else { Get-UserEnv 'NINEROUTER_URL' } # an old terminal does not see the saved one
$url = if ($Main) { 'http://127.0.0.1:20128' } elseif ($RouterUrl) { $RouterUrl } elseif ($saved) { $saved } else { 'http://localhost:20128' }
$url = $url.TrimEnd('/') -replace '/v1$', ''
$pool = Join-Path $CodePath 'motor-pool'
$node = @{ MODEL_NODE_PORT = '11435' }
if ($LocalModel) {
    $envFile = Join-Path $pool '.env.model-node'
    if (Test-Path -LiteralPath $envFile) {
        foreach ($line in Get-Content -LiteralPath $envFile) { if ($line -match '^(MODEL_NODE_\w+)=(.+)$') { $node[$Matches[1]] = $Matches[2].Trim() } }
    }
    $url = "http://127.0.0.1:$($node.MODEL_NODE_PORT)"
    if (-not $node.MODEL_NODE_TOKEN) {
        if (-not $Check -and -not (Test-Path -LiteralPath $pool)) { & gh repo clone "$($Owners[0])/motor-pool" $pool -- -q }
        Bad 'no local model set up yet' "In $pool run: powershell -ExecutionPolicy Bypass -File scripts/model-node.ps1   then rerun this."
    }
}
if ($Main -and -not $bad) { Start-RouterHere (Join-Path $CodePath '9router') $url $Check }
$code = 0
try { $code = [int](Invoke-WebRequest "$url/v1/models" -TimeoutSec 6 -SkipHttpErrorCheck).StatusCode } catch { $code = 0 }
if ($code -gt 0 -and $code -lt 500) { Ok "9router answers at $url" } elseif ($Main) { if (-not $Check -and -not $bad) { Bad "9router does not answer at $url yet" 'docker logs 9router shows why; then rerun.' } } else {
    Bad "no 9router at $url" 'Give -RouterUrl http://<control PC name or IP>:20128, or start one here. Check, in order:'
    Write-Host @"
       1. both PCs are on the same network; a name can fail where the IP works (ipconfig on the control PC)
       2. from this PC: Test-NetConnection $(([Uri]$url).Host) -Port $(([Uri]$url).Port)
       3. the control PC is on, with Docker Desktop and 9router running
       4. its firewall allows inbound TCP $(([Uri]$url).Port) on its current network profile (Get-NetConnectionProfile there shows Public or Private)
"@
}
if ($code -eq 200 -and -not $env:NINEROUTER_KEY) { Note 'that router lists models without a key; turn on its API key requirement before sharing it' }
$model = $null
if ($LocalModel -and $node.MODEL_NODE_TOKEN) {
    # Ask as an imp will: the CLI adds /v1/messages to a base that ends in /v1, and sends x-api-key. 9router accepts the
    # doubled path; the model list alone does not show that the gate does.
    $headers = @{ 'x-api-key' = $node.MODEL_NODE_TOKEN; Authorization = "Bearer $($node.MODEL_NODE_TOKEN)"; 'anthropic-version' = '2023-06-01' }
    try {
        $model = ((Invoke-WebRequest "$url/v1/models" -Headers $headers -TimeoutSec 30 -SkipHttpErrorCheck).Content | ConvertFrom-Json).data[0].id
        $ask = @{ model = $model; max_tokens = 512; messages = @(@{ role = 'user'; content = 'say ok' }) } | ConvertTo-Json -Depth 4
        $status = [int](Invoke-WebRequest "$url/v1/v1/messages" -Method POST -Headers $headers -Body $ask -ContentType 'application/json' -TimeoutSec 900 -SkipHttpErrorCheck).StatusCode
    } catch { $status = 0 }
    if ($model -and $status -eq 200) { Ok "local model $model answers" }
    else { Bad "the model node does not answer an imp ($url/v1/v1/messages: $status)" 'Run scripts/model-node.ps1 again. 401 or 404: its gate (motor-pool config/model-node.Caddyfile) must pass /v1/messages and /v1/v1/messages with x-api-key.' }
}

if ($bad) { Write-Host "`n$bad to fix, then rerun." -ForegroundColor Red; exit 1 }
if ($Check) { Write-Host "`nready to join: rerun without -Check." -ForegroundColor Green; exit 0 }

Write-Host "`nsetting up:" -ForegroundColor Cyan
Set-UserEnv 'NINEROUTER_URL' "$url/v1"; $env:NINEROUTER_URL = "$url/v1"
if ($LocalModel) {
    $env:NINEROUTER_KEY = $node.MODEL_NODE_TOKEN
    # The CLI assumes a far larger window than a local model has, and the model would silently cut the prompt.
    if ($node.MODEL_NODE_CONTEXT) { Set-UserEnv 'IMPS_CLI_CONTEXT_TOKENS' $node.MODEL_NODE_CONTEXT; $env:IMPS_CLI_CONTEXT_TOKENS = $node.MODEL_NODE_CONTEXT }
}
$import = "In $url, sign in and import the database exported from another full PC (same page: Export), or add your providers, a combo named MAX and an API key; then rerun."
if ($RouterNew) { Write-Host "  MISS 9router is running but empty.`n       $import" -ForegroundColor Red; exit 1 }
if (-not $env:NINEROUTER_KEY) { $env:NINEROUTER_KEY = Get-UserEnv 'NINEROUTER_KEY' }
if (-not $env:NINEROUTER_KEY) {
    $env:NINEROUTER_KEY = [Net.NetworkCredential]::new('', (Read-Host '9router key (hidden)' -AsSecureString)).Password
}
$code = 0
$auth = @{ 'x-api-key' = $env:NINEROUTER_KEY; Authorization = "Bearer $env:NINEROUTER_KEY" }
try { $models = Invoke-WebRequest "$url/v1/models" -Headers $auth -TimeoutSec 15 -SkipHttpErrorCheck; $code = [int]$models.StatusCode } catch { $code = 0 }
if ($code -in 401, 403) {
    Set-UserEnv 'NINEROUTER_KEY' $null; $env:NINEROUTER_KEY = $null
    Write-Host '  MISS the router refused that key. Rerun and type it again.' -ForegroundColor Red
    if ($Main) { Write-Host "       A new 9router knows no keys yet. $import" }
    exit 1
}
if ($Main -and ($code -ne 200 -or $models.Content -notmatch '"id"\s*:\s*"MAX"')) { Write-Host "  MISS this 9router has no MAX model.`n       $import" -ForegroundColor Red; exit 1 }
Set-UserEnv 'NINEROUTER_KEY' $env:NINEROUTER_KEY
Ok 'router address and key saved for this user'

New-Item -ItemType Directory -Force -Path $HomePath, $CodePath | Out-Null
$cooldown = 4 * 3600 * 1000 # two straight failures rest a repo for 4 h; the kit's default day would idle a fleet with few ready repos
if ($From -and $worked) { Note "this PC already has imps history; $From was not copied over it" }
elseif ($From) { Copy-OldState $From $HomePath $CodePath }
if ($workerConfig -or ($Main -and (Test-Path -LiteralPath $configPath))) { Ok "kept $configPath" }
elseif ($Main) {
    # No `roles`: every loop runs here.
    [ordered]@{ rsi = $false; feed = $true; feedPaused = $false; feedDailyCap = 8; tastemaker = $true; split = $true; heartbeat = $true; labelWatch = $true; cooldownMs = $cooldown; dailyCap = 150; concurrency = 2; concurrencyBurst = 0; owners = $Owners; codePath = $CodePath } |
        ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
    Ok "wrote $configPath (every role)"
}
else {
    # A config without roles (setup.ps1 run by hand) or a cut-off one would run control loops here too.
    if (Test-Path -LiteralPath $configPath) { Move-Item -LiteralPath $configPath -Destination "$configPath.bak" -Force; Note "replaced a config without roles (old one: $configPath.bak)" }
    # Only `dispatch`: this machine runs imps. Everything that files, grooms, reviews or merges stays on the control machine.
    [ordered]@{
        roles = @('dispatch'); feed = $false; rsi = $false; tastemaker = $false; split = $false; groom = $false; felguard = $false; guardPins = $false
        heartbeat = $true; labelWatch = $true; cooldownMs = $cooldown; dailyCap = 150
        concurrency = 2; concurrencyBurst = 0 # all machines share one router and one GitHub limit: start low, raise it here
        owners = $Owners; excludeRepos = $Skip; codePath = $CodePath
    } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
    Ok "wrote $configPath (worker only)"
}
if ($model) {
    $cfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $cfg | Add-Member -NotePropertyName model -NotePropertyValue $model -Force
    $cfg | Add-Member -NotePropertyName concurrency -NotePropertyValue 1 -Force # one model answers one request at a time
    $cfg | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
}
# warlock.mjs fails a machine with no ledger at all; a new worker has simply not run yet.
if (-not (Test-Path -LiteralPath $ledger)) { New-Item -ItemType File -Path $ledger | Out-Null }

$wsl = Join-Path $env:USERPROFILE '.wslconfig'
if (Test-Path -LiteralPath $wsl) { Ok "kept $wsl" }
else {
    "[wsl2]`nmemory=$([math]::Floor($ram * 0.6))GB`nprocessors=$([math]::Max(2, $threads - 2))`n" | Set-Content -LiteralPath $wsl -Encoding ascii
    Note "gave Docker $([math]::Floor($ram * 0.6)) GB; run 'wsl --shutdown' and restart Docker Desktop once for it to apply"
}

Set-UserEnv 'IMPS_LOCKFILE_LANE' $(if (-not $Main) { '0' }) # main machine only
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

& (Join-Path $PSScriptRoot 'setup.ps1') -HomePath $HomePath -CodePath $CodePath -WithGroomer:$Main
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$trial = Join-Path $PSScriptRoot '../model-trial.mjs'
# Only for a model of its own: the control PC's router already runs imps, and one slow reply must not idle this PC.
if ($LocalModel -and (Test-Path -LiteralPath $trial)) {
    Write-Host "`nmodel trial (can this model write code?):" -ForegroundColor Cyan
    & node $trial --write
    $verdict = $LASTEXITCODE
    $cfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $cfg.roles = @('dispatch')
    if ($verdict -ne 0) { $cfg.roles = @() }
    $cfg | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
    if ($verdict -ne 0) {
        $why = @{ 3 = 'it is good enough for reviews only'; 4 = 'it passed neither' }[$verdict]
        Note "this PC will write no code ($(if ($why) { $why } else { "the trial failed, exit $verdict; rerun to try again" }))."
        Write-Host "       Lend its model for reviews instead: in $pool, as Administrator, run scripts/model-node.ps1 -RouterIp <control PC IPv4>"
    }
}
if ($missed) { Note "not cloned, so this PC will skip them (rerun to retry): $($missed -join '; ')" }
if ($Main) { Note 'full PC: one full PC at a time files, reviews and merges, and another takes over within about an hour if it stops (node imps/leader.mjs status)' }
Write-Host "`njoined. Restart this PC once (scheduled tasks then see the new settings), sign in, and run:" -ForegroundColor Cyan
Write-Host "  pwsh -File `"$(Join-Path "$env:LOCALAPPDATA" 'imps-runner/imps/doctor.ps1')`" -Live"
exit 0
