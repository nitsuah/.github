#!/usr/bin/env pwsh
# Bootstrap or repair a detached imps-runner checkout and (on Windows) the
# hourly Scheduled Task + 5-minute label-watch (on by default). Idempotent:
# re-running updates the kit without clobbering ~/.imps state (locks, logs,
# stats, config, ledger). Also ensures IMPS_CODE/.github exists for kit self-work.
#
#   pwsh -File imps/setup.ps1
#   pwsh -File imps/setup.ps1 -RunnerPath 'D:\tools\imps-runner'
#   pwsh -File imps/setup.ps1 -SkipLabelWatch   # hourly only
#   pwsh -File imps/setup.ps1 -SkipTask         # kit only
#   pwsh -File imps/setup.ps1 -WithGroomer      # also register the opt-in daily groomer
#
# Env overrides: IMPS_RUNNER, IMPS_HOME, IMPS_CODE, IMPS_KIT_REPO, IMPS_LABEL_WATCH=0
[CmdletBinding()]
param(
    [string]$RunnerPath = $(if ($env:IMPS_RUNNER) { $env:IMPS_RUNNER } else { Join-Path $env:LOCALAPPDATA 'imps-runner' }),
    [string]$HomePath = $(if ($env:IMPS_HOME) { $env:IMPS_HOME } else { Join-Path $env:USERPROFILE '.imps' }),
    [string]$CodePath = $(if ($env:IMPS_CODE) { $env:IMPS_CODE } else { Join-Path $env:USERPROFILE 'code' }),
    [string]$KitRepo = $(if ($env:IMPS_KIT_REPO) { $env:IMPS_KIT_REPO } else { 'nitsuah/.github' }),
    [string]$Branch = 'main',
    [string]$VaultPrompt = $(if ($env:IMPS_VAULT_PROMPT) { $env:IMPS_VAULT_PROMPT } else { '' }),
    [switch]$SkipTask,
    [switch]$SkipLabelWatch,
    [switch]$EnableLabelWatch, # deprecated alias: label watch is ON by default
    [switch]$WithGroomer,      # opt-in: register the daily imps-groom task
    [switch]$SkipGroomer,      # deprecated: the groomer is off unless -WithGroomer
    [switch]$EnableRepeatFailureGuard,  # opt-in: set IMPS_REPEAT_FAILURE_GUARD=1 for hourly task
    [switch]$SkipDoctor
)

$ErrorActionPreference = 'Stop'
$TaskName = 'imps-dispatch'
$WatchName = 'imps-label-watch'
$GroomName = 'imps-groom'
$KitFolder = '.github'
$CodeKitPath = Join-Path $CodePath $KitFolder

# Label watch ON by default; kill with -SkipLabelWatch or IMPS_LABEL_WATCH=0/false.
$wantLabelWatch = -not $SkipLabelWatch
if ($env:IMPS_LABEL_WATCH -eq '0' -or $env:IMPS_LABEL_WATCH -eq 'false') { $wantLabelWatch = $false }
if ($EnableLabelWatch) { $wantLabelWatch = $true }

# Groomer is OFF by default (it posts public draft comments and labels). Register
# the task only with -WithGroomer; IMPS_GROOM=0/false or -SkipGroomer still vetoes it.
$wantGroomer = [bool]$WithGroomer
if ($SkipGroomer) { $wantGroomer = $false }
if ($env:IMPS_GROOM -eq '0' -or $env:IMPS_GROOM -eq 'false') { $wantGroomer = $false }

function Write-Ok($m) { Write-Host "  ok  $m" -ForegroundColor Green }
function Write-Bad($m) { Write-Host "  !!  $m" -ForegroundColor Red }
function Write-Hint($m) { Write-Host "      $m" -ForegroundColor Yellow }


Write-Host "imps setup" -ForegroundColor Cyan
Write-Host "  runner : $RunnerPath"
Write-Host "  state  : $HomePath  (preserved across updates)"
Write-Host "  code   : $CodePath"
Write-Host "  kit    : $KitRepo@$Branch  (self-work clone → $CodeKitPath)"
Write-Host "  label  : $(if ($wantLabelWatch) { 'watch every 5 min (default)' } else { 'hourly only' })"

# ── doctor ────────────────────────────────────────────────────────────────
$failed = $false
if (-not $SkipDoctor) {
    Write-Host "`nprerequisites:" -ForegroundColor Cyan
    if (Get-Command node -ErrorAction SilentlyContinue) {
        Write-Ok "node $((node -v 2>$null))"
    } else {
        Write-Bad 'node not on PATH'
        Write-Hint 'Install Node 20+ from https://nodejs.org and reopen the shell.'
        $failed = $true
    }
    if (Get-Command git -ErrorAction SilentlyContinue) {
        Write-Ok "git $((git --version 2>$null))"
    } else {
        Write-Bad 'git not on PATH'
        Write-Hint 'Install Git for Windows: https://git-scm.com/download/win'
        $failed = $true
    }
    if (Get-Command gh -ErrorAction SilentlyContinue) {
        $auth = & gh auth status 2>&1 | Out-String
        if ($LASTEXITCODE -eq 0) { Write-Ok 'gh authenticated' }
        else {
            Write-Bad 'gh not authenticated'
            Write-Hint 'Run: gh auth login'
            $failed = $true
        }
    } else {
        Write-Bad 'gh not on PATH'
        Write-Hint 'Install GitHub CLI: https://cli.github.com/'
        $failed = $true
    }
    if (Get-Command docker -ErrorAction SilentlyContinue) {
        & docker info 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { Write-Ok 'docker reachable' }
        else {
            Write-Bad 'docker installed but not running'
            Write-Hint 'Start Docker Desktop, then re-run setup.'
            $failed = $true
        }
    } else {
        Write-Bad 'docker not on PATH'
        Write-Hint 'Install Docker Desktop and ensure it starts on login.'
        $failed = $true
    }
    # 9router: user env vars (NINEROUTER_URL/KEY, ANTHROPIC_BASE_URL) first, ~/.claude/settings.json env as fallback
    . (Join-Path $PSScriptRoot 'router-env.ps1')
    $router = Resolve-Router
    $base = $router.BaseUrl
    # Any HTTP response < 500 means the router is up (401/404 still count).
    $reachable = $false
    try {
        $probe = Invoke-WebRequest -Uri "$base/models" -Method GET -TimeoutSec 5 -UseBasicParsing
        $reachable = ($probe.StatusCode -ge 100 -and $probe.StatusCode -lt 500)
    } catch {
        $resp = $_.Exception.Response
        if ($resp -and $resp.StatusCode) {
            $code = [int]$resp.StatusCode
            $reachable = ($code -ge 100 -and $code -lt 500)
        }
    }
    if ($reachable) {
        Write-Ok "9router reachable at $base ($($router.Note))"
    } else {
        Write-Bad "9router not reachable at $base ($($router.Note))"
        Write-Hint 'Start 9router (the local router that serves free models), then re-run.'
        $failed = $true
    }
    if ($router.KeyFrom -in 'MISSING','persisted-only') {
        Write-Bad 'no 9router key found'
        Write-Hint 'Set user env NINEROUTER_KEY (imps/README.md "Configure 9router"), or put it in ~/.claude/settings.json env.'
        $failed = $true
    }
    if ($failed) {
        Write-Host "`nFix the items above, then re-run setup. Partial install was not written." -ForegroundColor Red
        exit 1
    }
}

# ── state dir (never wiped) ───────────────────────────────────────────────
New-Item -ItemType Directory -Force -Path $HomePath | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $HomePath 'runs') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $HomePath 'briefs') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $HomePath 'logs') | Out-Null
$configPath = Join-Path $HomePath 'config.json'
if (-not (Test-Path -LiteralPath $configPath)) {
    $cfg = [ordered]@{
        rsi = $true
        rsiDailyIssueCap = 3
        autoMergeTrust = 3
        labelWatch = [bool]$wantLabelWatch
        runnerPath = $RunnerPath
        codePath = $CodePath
        kitCodePath = $CodeKitPath
    }
    if (-not [string]::IsNullOrWhiteSpace($VaultPrompt)) { $cfg.vaultPrompt = $VaultPrompt }
    $cfg | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8
    Write-Ok "wrote $configPath (kill switches: `"rsi`": false, `"labelWatch`": false)"
} else {
    Write-Ok "kept existing $configPath"
    try {
        $existing = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
        $dirty = $false
        $explicitLabel = $PSBoundParameters.ContainsKey('SkipLabelWatch') -or $PSBoundParameters.ContainsKey('EnableLabelWatch') -or $env:IMPS_LABEL_WATCH
        # Honor persisted labelWatch:false unless this run explicitly overrides it.
        if (-not $explicitLabel -and $existing.labelWatch -eq $false) { $wantLabelWatch = $false }
        if (-not [string]::IsNullOrWhiteSpace($VaultPrompt)) {
            $existing | Add-Member -NotePropertyName vaultPrompt -NotePropertyValue $VaultPrompt -Force
            $dirty = $true
            Write-Ok "set vaultPrompt in $configPath"
        }
        if ($null -eq $existing.labelWatch) {
            $existing | Add-Member -NotePropertyName labelWatch -NotePropertyValue ([bool]$wantLabelWatch) -Force
            $dirty = $true
        } elseif ($explicitLabel) {
            $existing | Add-Member -NotePropertyName labelWatch -NotePropertyValue ([bool]$wantLabelWatch) -Force
            $dirty = $true
        }
        if ($null -eq $existing.kitCodePath) {
            $existing | Add-Member -NotePropertyName kitCodePath -NotePropertyValue $CodeKitPath -Force
            $dirty = $true
        }
        if ($dirty) { $existing | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8 }
    } catch { Write-Hint "could not update $configPath" }
}

# ── detached kit checkout ─────────────────────────────────────────────────
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $RunnerPath) | Out-Null
$gitDir = Join-Path $RunnerPath '.git'
if (Test-Path -LiteralPath $gitDir) {
    Write-Host "`nupdating runner checkout…" -ForegroundColor Cyan
    Push-Location $RunnerPath
    try {
        # Tracked changes only — `reset --hard` cannot lose an untracked file (#59).
        # Before reset, migrate tracked model_quota.json to IMPS_HOME if present (#59).
        # If the file was modified locally, preserve the working-tree file by copying it
        # only when destination is absent; then restore the tracked path so the dirty
        # check passes. If the copy or restore fails, the setup fails.
        if (Test-Path -LiteralPath (Join-Path $RunnerPath 'impsmodel_quota.json')) {
            $status = & git status --porcelain imps/model_quota.json
            if ($LASTEXITCODE -eq 0 -and $status) {
                if (-not (Test-Path -LiteralPath (Join-Path $HomePath 'model_quota.json'))) {
                    Copy-Item -LiteralPath (Join-Path $RunnerPath 'imps\model_quota.json') -Destination (Join-Path $HomePath 'model_quota.json') -ErrorAction Stop
                }
                & git checkout -- imps/model_quota.json
                if ($LASTEXITCODE -ne 0) { throw "failed to restore tracked model_quota.json" }
                Write-Host "migrated tracked model_quota.json to $HomePath/model_quota.json" -ForegroundColor Green
            }
        }
        $dirty = & git status --porcelain --untracked-files=no
        if ($LASTEXITCODE -ne 0) { throw "git status failed" }
        if ($dirty) { throw "$RunnerPath has local changes; refusing to reset. Use a dedicated runner path (default %LOCALAPPDATA%\imps-runner)." }
        & git remote set-url origin "https://github.com/$KitRepo.git"
        if ($LASTEXITCODE -ne 0) { throw "git remote set-url failed" }
        & git fetch -q origin $Branch
        if ($LASTEXITCODE -ne 0) { throw "git fetch failed" }
        # Protect untracked files that would be overwritten by the target commit (#64).
        # Use NUL-delimited paths so spaces/newlines in filenames don't break the loop.
        $untracked = & git ls-files -z --others --exclude-standard
        if ($LASTEXITCODE -eq 0 -and $untracked) {
            $overwritten = @()
            foreach ($f in $untracked.Split([char]0)) {
                $obj = "origin/$Branch`:$f"
if ($f -and (& git cat-file -t $obj 2>$null)) {
                    $overwritten += $f
                }
            }
            if ($overwritten) { throw "untracked files would be overwritten by reset: $($overwritten -join ', ')" }
        }
        & git checkout -q $Branch
        if ($LASTEXITCODE -ne 0) { throw "git checkout failed" }
        & git reset -q --hard "origin/$Branch"
        if ($LASTEXITCODE -ne 0) { throw "git reset failed" }
        Write-Ok "reset $RunnerPath to origin/$Branch"
    } finally { Pop-Location }
} else {
    Write-Host "`ncloning kit into runner…" -ForegroundColor Cyan
    if (Test-Path -LiteralPath $RunnerPath) {
        # Empty or non-git folder: only clone if it has no precious local files.
        $kids = @(Get-ChildItem -LiteralPath $RunnerPath -Force -ErrorAction SilentlyContinue)
        if ($kids.Count -gt 0) {
            Write-Bad "$RunnerPath exists and is not a git checkout"
            Write-Hint 'Move it aside or pass -RunnerPath to a new empty location.'
            exit 1
        }
    }
    & git clone -q --branch $Branch "https://github.com/$KitRepo.git" $RunnerPath
    if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
    Write-Ok "cloned $KitRepo → $RunnerPath"
}

$Dispatch = Join-Path $RunnerPath 'imps\dispatch.mjs'
if (-not (Test-Path -LiteralPath $Dispatch)) {
    Write-Bad "kit missing imps/dispatch.mjs under $RunnerPath"
    exit 1
}

# Existence is not enough: a stub dispatch.mjs satisfied the check above and
# no-op'd every hour (#62). Fail the install instead of succeeding into that.
& node (Join-Path $RunnerPath 'imps\preflight.mjs')
if ($LASTEXITCODE -ne 0) {
    Write-Bad "$RunnerPath does not look like a usable imps kit (see above)"
    Write-Hint 'Move it aside and re-run with a fresh -RunnerPath.'
    exit 1
}
Write-Ok "preflight: $RunnerPath is a real kit"

# Pointer file for stash wrappers (IMPS_KIT_PATH / .imps/kit-path.txt)
$env:IMPS_KIT_PATH = $RunnerPath
# Resolve to a filesystem path: .NET resolves relative paths against the process directory, not the PowerShell location.
$kitPointer = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath((Join-Path $HomePath 'kit-path.txt'))
# No BOM: Windows PowerShell 5.1's -Encoding utf8 writes one, and shell readers (git -C "$(cat …)") choke on it.
[System.IO.File]::WriteAllText($kitPointer, $RunnerPath, [System.Text.UTF8Encoding]::new($false))
Write-Ok "kit pointer → $kitPointer (stash can copy to <repo>/.imps/kit-path.txt)"

# ── CODE/.github: first-class clone for kit self-work (worktrees only) ────
# Runner checkout is reset hourly and must never be a worktree base. Imps and
# RSI that improve the kit use separate worktrees off this CODE clone, open a
# normal PR, and after merge update.ps1 / hourly reset pulls main into the runner.
New-Item -ItemType Directory -Force -Path $CodePath | Out-Null
$runnerResolved = (Resolve-Path -LiteralPath $RunnerPath).Path
# Reject equality or containment before clone/refresh (not only for existing .git).
$codeParent = if (Test-Path -LiteralPath $CodeKitPath) {
    (Resolve-Path -LiteralPath $CodeKitPath).Path
} else {
    # Prospective path: resolve parent + leaf so we catch CodePath == runner.
    $parent = (Resolve-Path -LiteralPath $CodePath).Path
    Join-Path $parent $KitFolder
}
$codeNorm = $codeParent.TrimEnd('\', '/').ToLowerInvariant()
$runnerNorm = $runnerResolved.TrimEnd('\', '/').ToLowerInvariant()
if ($codeNorm -eq $runnerNorm -or $codeNorm.StartsWith("$runnerNorm\") -or $codeNorm.StartsWith("$runnerNorm/")) {
    Write-Bad "$CodeKitPath equals or sits under the runner checkout ($RunnerPath); pick a different IMPS_CODE"
    exit 1
}
function Test-KitRemote([string]$Path, [string]$ExpectedRepo) {
    $url = (& git -C $Path remote get-url origin 2>$null)
    if (-not $url) { return $false }
    $norm = ($url -replace '\.git$', '' -replace '^.+github\.com[:/]', '').Trim().ToLowerInvariant()
    return ($norm -eq $ExpectedRepo.ToLowerInvariant())
}
if (Test-Path -LiteralPath (Join-Path $CodeKitPath '.git')) {
    if (-not (Test-KitRemote $CodeKitPath $KitRepo)) {
        Write-Bad "$CodeKitPath origin is not $KitRepo; refusing to rewrite it. Move it aside and re-run."
        exit 1
    }
    Write-Host "`nrefreshing kit clone for self-work…" -ForegroundColor Cyan
    Push-Location $CodeKitPath
    try {
        & git remote set-url origin "https://github.com/$KitRepo.git"
        & git fetch -q origin $Branch
        if ($LASTEXITCODE -ne 0) { throw "git fetch failed for $CodeKitPath" }
        # Do NOT hard-reset: this may be Austin's interactive clone. Worktrees are separate.
        Write-Ok "fetched $CodeKitPath (no reset; imps use worktrees off this clone)"
    } finally { Pop-Location }
} elseif (Test-Path -LiteralPath $CodeKitPath) {
    Write-Bad "$CodeKitPath exists and is not a git checkout"
    Write-Hint "Move it aside, or clone $KitRepo there manually."
    exit 1
} else {
    Write-Host "`ncloning kit into IMPS_CODE for self-work…" -ForegroundColor Cyan
    & git clone -q --branch $Branch "https://github.com/$KitRepo.git" $CodeKitPath
    if ($LASTEXITCODE -ne 0) { throw "git clone of $KitRepo into $CodeKitPath failed" }
    Write-Ok "cloned $KitRepo → $CodeKitPath (imps open PRs from worktrees here)"
}

# ── hourly.cmd (state dir; calls into runner) ─────────────────────────────
# The generated wrapper is versioned by the setup sha it was written from, so a
# machine running an older wrapper is detectable instead of silently stale.
$wrappedFrom = (& git -C $RunnerPath rev-parse --short HEAD 2>$null)
if (-not $wrappedFrom) { $wrappedFrom = 'unknown' }
$hourly = Join-Path $HomePath 'hourly.cmd'
$hourlyBody = @"
@echo off
REM Generated by imps/setup.ps1 from $wrappedFrom — do not put secrets here.
REM Re-run setup.ps1 after a kit change to this file; warlock.mjs warns on drift.
setlocal
set IMPS_HOME=$HomePath
set IMPS_CODE=$CodePath
set IMPS_KIT_PATH=$RunnerPath
$(if ($EnableRepeatFailureGuard) { 'set IMPS_REPEAT_FAILURE_GUARD=1' } else { '' })
if defined IMPS_DRY_RUN set IMPS_DRY_ARGS=--dry-run
cd /d "$RunnerPath"
REM Only merged kit code runs unattended, and only if the reset actually worked:
REM without this check a failed reset silently ran whatever was on disk (#62).
git fetch -q origin $Branch
if errorlevel 1 ( echo %DATE% %TIME% fetch failed >> "%IMPS_HOME%\hourly.log" & exit /b 1 )
git reset -q --hard origin/$Branch
if errorlevel 1 ( echo %DATE% %TIME% reset failed >> "%IMPS_HOME%\hourly.log" & exit /b 1 )
node imps\preflight.mjs >> "%IMPS_HOME%\hourly.log" 2>&1
if errorlevel 1 exit /b 1
node imps\dispatch.mjs %IMPS_DRY_ARGS% >> "%IMPS_HOME%\hourly.log" 2>&1
"@
Set-Content -LiteralPath $hourly -Value $hourlyBody -Encoding ascii
Write-Ok "wrote $hourly"

# Persist IMPS_REPEAT_FAILURE_GUARD at User scope when switch is explicitly passed.
# Default behavior (switch absent): do not touch the variable, preserving any existing setting.
if ($EnableRepeatFailureGuard) {
    [Environment]::SetEnvironmentVariable('IMPS_REPEAT_FAILURE_GUARD', '1', 'User')
    Write-Ok "persisted IMPS_REPEAT_FAILURE_GUARD=1 at User scope"
}

$watch = Join-Path $HomePath 'label-watch.cmd'
if ($wantLabelWatch) {
    $watchBody = @"
@echo off
REM Generated by imps/setup.ps1 from $wrappedFrom — do not put secrets here.
REM Re-run setup.ps1 after a kit change to this file; warlock.mjs warns on drift.
setlocal
REM Kill switches: IMPS_LABEL_WATCH=0/false, or config.json "labelWatch": false.
if /I "%IMPS_LABEL_WATCH%"=="0" exit /b 0
if /I "%IMPS_LABEL_WATCH%"=="false" exit /b 0
set IMPS_HOME=$HomePath
if defined IMPS_DRY_RUN set IMPS_DRY_ARGS=--dry-run
node -e "try{var c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.exit(c.labelWatch===false?0:1)}catch(e){process.exit(1)}" "%IMPS_HOME%\config.json" && exit /b 0
set IMPS_CODE=$CodePath
set IMPS_KIT_PATH=$RunnerPath
cd /d "$RunnerPath"
git fetch -q origin $Branch
if errorlevel 1 exit /b 1
git reset -q --hard origin/$Branch
if errorlevel 1 exit /b 1
REM Ticks overlap a running cycle, and cmd cannot append to a log another tick holds open: take the first free one.
set WLOG=
for %%N in (label-watch label-watch-2 label-watch-3 label-watch-4) do if not defined WLOG 2>nul (>>"%IMPS_HOME%\%%N.log" (call )) && set WLOG=%IMPS_HOME%\%%N.log
if not defined WLOG exit /b 0
node imps\preflight.mjs >> "%WLOG%" 2>&1
if errorlevel 1 exit /b 1
REM With a cycle already running, dispatch starts an overflow cycle or a PR sweep, or does nothing.
node imps\dispatch.mjs %IMPS_DRY_ARGS% >> "%WLOG%" 2>&1
"@
    Set-Content -LiteralPath $watch -Value $watchBody -Encoding ascii
    Write-Ok "wrote $watch (5-min label watch; lock prevents overlap)"
}

# An embedded quote in a native-command argument: pwsh 7.3+ escapes it for the child itself,
# so a pre-escaped \" would land in the task as a literal backslash-quote (cmd.exe ignores it).
# Windows PowerShell 5.1 passes the string as written, so it needs the \" spelling.
$q = if ($PSNativeCommandArgumentPassing -and $PSNativeCommandArgumentPassing -ne 'Legacy') { '"' } else { '\"' }

# ── Scheduled Task ────────────────────────────────────────────────────────
if (-not $SkipTask) {
    Write-Host "`nscheduled task:" -ForegroundColor Cyan
    # Unregister any previous task, then recreate (idempotent re-register).
    & schtasks /Delete /TN $TaskName /F 2>$null | Out-Null
    # ONE task, two triggers: hourly at :07 plus 2 min after logon so a reboot or
    # login dispatches without waiting for the slot (#66). At-logon, not startup:
    # the runner needs the user profile (~/.claude/settings.json, gh auth). A
    # second task would trip warlock.mjs's "exactly one dispatch task" check.
    try {
        # Next :07, not today's — a past start would fire the task immediately on every re-run.
        $start = (Get-Date).Date.AddMinutes(7)
        while ($start -le (Get-Date)) { $start = $start.AddHours(1) }
        $hourlyTrigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 3650)
        $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ("--headless cmd.exe /d /c `"{0}`"" -f $hourly)
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $hourlyTrigger -Force -ErrorAction Stop | Out-Null
        Write-Ok "registered task '$TaskName' (hourly at :07)"
    } catch {
        # Policy or elevation refused the logon trigger: keep the hourly task anyway.
        & schtasks /Create /TN $TaskName /SC HOURLY /ST ("{0:HH:mm}" -f (Get-Date).Date.AddMinutes(7)) /TR ("conhost.exe --headless cmd.exe /d /c {1}{0}{1}" -f $hourly, $q) /RL LIMITED /F 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {
            & schtasks /Create /TN $TaskName /SC HOURLY /MO 1 /ST 00:07 /TR ("cmd.exe /d /c {1}{0}{1}" -f $hourly, $q) /RL LIMITED /F 2>$null | Out-Null
        }
        if ($LASTEXITCODE -eq 0) {
            Write-Bad "no at-logon trigger: $($_.Exception.Message)"
            Write-Hint "task '$TaskName' still runs hourly at :07; add the logon trigger by hand if you want boot dispatch."
        } else {
            Write-Bad "could not register '$TaskName' (run elevated if needed)"
            Write-Hint "Manual: schtasks /Create /TN $TaskName /SC HOURLY /ST 00:07 /TR \`"cmd.exe /d /c \`"$hourly\`"\`""
            exit 1
        }
    }

    # Add at-logon trigger (2 min delay) — same task, second trigger.
    if ($LASTEXITCODE -eq 0) {
        try {
            $logon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
            $logon.Delay = 'PT2M'
            $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
            Set-ScheduledTask -TaskName $TaskName -Trigger (@($t.Triggers) + $logon) -ErrorAction Stop | Out-Null
            Write-Ok "added at-logon trigger to '$TaskName' (2 min delay)"
        } catch {
            Write-Hint "no at-logon trigger: $($_.Exception.Message) (hourly still runs)"
        }
    }

    & schtasks /Delete /TN $WatchName /F 2>$null | Out-Null
    if ($wantLabelWatch) {
        & schtasks /Create /TN $WatchName /SC MINUTE /MO 5 /TR "conhost.exe --headless cmd.exe /d /c $q$watch$q" /RL LIMITED /F | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Ok "registered task '$WatchName' (every 5 min)"
            # The default, IgnoreNew, drops every tick while a cycle this task started still runs. Overflow cycles and
            # PR sweeps then started once an hour, from the other task (found 2026-12-03).
            try {
                $w = Get-ScheduledTask -TaskName $WatchName -ErrorAction Stop
                $w.Settings.MultipleInstances = 'Parallel'
                Set-ScheduledTask -InputObject $w -ErrorAction Stop | Out-Null
                Write-Ok "'$WatchName' ticks may overlap (dispatch.lock decides what each one does)"
            } catch { Write-Bad "'$WatchName' cannot overlap itself: $($_.Exception.Message)" }
        }
        else { Write-Bad "could not register '$WatchName'" }
    } else {
        Write-Ok "skipped '$WatchName' (IMPS_LABEL_WATCH=0 / -SkipLabelWatch / labelWatch:false)"
    }

    # ── Groomer Scheduled Task ───────────────────────────────────────────────
    & schtasks /Delete /TN $GroomName /F 2>$null | Out-Null
    if ($wantGroomer) {
        $groom = Join-Path $HomePath 'groom.cmd'
        $groomBody = @"
@echo off
REM Generated by imps/setup.ps1 from $wrappedFrom — do not put secrets here.
REM Re-run setup.ps1 after a kit change to this file; warlock.mjs warns on drift.
setlocal
REM Registered only by setup.ps1 -WithGroomer. Kill switches: IMPS_GROOM=0/false
REM (checked before it is set below), or config.json "groom": false.
if /I "%IMPS_GROOM%"=="0" exit /b 0
if /I "%IMPS_GROOM%"=="false" exit /b 0
set IMPS_GROOM=1
set IMPS_HOME=$HomePath
set IMPS_CODE=$CodePath
set IMPS_KIT_PATH=$RunnerPath
cd /d "$RunnerPath"
git fetch -q origin $Branch
if errorlevel 1 exit /b 1
git reset -q --hard origin/$Branch
if errorlevel 1 exit /b 1
node imps\groom.mjs >> "%IMPS_HOME%\groom.log" 2>&1
"@
        Set-Content -LiteralPath $groom -Value $groomBody -Encoding ascii
        Write-Ok "wrote $groom"

        # Every 3 hours from 06:07, so new issues reach imp:ready the same day
        & schtasks /Create /TN $GroomName /SC HOURLY /MO 3 /ST 06:07 /TR "conhost.exe --headless cmd.exe /d /c $q$groom$q" /RL LIMITED /F | Out-Null
        if ($LASTEXITCODE -eq 0) { Write-Ok "registered task '$GroomName' (every 3 h from 06:07)" }
        else { Write-Bad "could not register '$GroomName'" }
    } else {
        Write-Ok "skipped '$GroomName' (opt-in: pass -WithGroomer to register it)"
    }
}

Write-Host "`ndone." -ForegroundColor Cyan
Write-Host "  Dry-run a cycle:  `$env:IMPS_HOME='$HomePath'; node `"$Dispatch`" --dry-run"
Write-Host "  Update kit:       pwsh -File `"$(Join-Path $RunnerPath 'imps\update.ps1')`""
Write-Host "  Uninstall task:   pwsh -File `"$(Join-Path $RunnerPath 'imps\uninstall.ps1')`""
Write-Host "  RSI kill switch:  set `"rsi`": false in $configPath  (or IMPS_RSI=0)"
Write-Host "  Label-watch kill: set `"labelWatch`": false in $configPath  (or IMPS_LABEL_WATCH=0)"
Write-Host "  Kit self-work:    briefs use repo: .github → worktrees under $CodeKitPath"
exit 0


