# Runs the real install scripts on a Windows CI runner with a throwaway home: parse, setup, doctor, the hourly wrapper
# (dry run), update, a detached PR sweep under Task Scheduler, uninstall. It registers real scheduled tasks and deletes
# them again, so it refuses to run outside CI. No secrets: the router is a local stub and the GitHub token is read-only.
#
#   pwsh -File imps/install/windows-smoke.test.ps1 -Branch <branch of nitsuah/.github to install>
#   powershell -File imps/install/windows-smoke.test.ps1 -ParseOnly
param([string]$Branch = 'main', [switch]$ParseOnly)
$ErrorActionPreference = 'Stop'
$kit = Split-Path -Parent $PSScriptRoot

function Step($name) { Write-Host "`n=== $name ===" }
function Assert($ok, $what) { if (-not $ok) { throw "FAILED: $what" }; Write-Host "  pass  $what" }

Step "parse every ps1 with PowerShell $($PSVersionTable.PSVersion)"
foreach ($f in Get-ChildItem -LiteralPath $kit -Recurse -Filter *.ps1) {
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$errors)
    Assert (-not $errors) "$($f.Name) parses $($errors | Out-String)"
}
if ($ParseOnly) { exit 0 }
if ($env:CI -ne 'true') { throw 'registers and deletes the imps scheduled tasks: CI only' }

# A space and a non-ASCII letter, as in many Windows user folders.
$root = Join-Path $env:RUNNER_TEMP "imps smoke $([char]0xE9)"
$env:IMPS_HOME = Join-Path $root 'home'
$env:IMPS_CODE = Join-Path $root 'code'
$env:IMPS_RUNNER = Join-Path $root 'runner'
$env:IMPS_CLAUDE_BIN = (Get-Command node).Source # doctor only checks that the file exists
$env:NINEROUTER_URL = 'http://127.0.0.1:20199'
$env:NINEROUTER_KEY = 'ci-dummy'
New-Item -ItemType Directory -Force -Path $root, $env:IMPS_HOME | Out-Null
Set-Content -LiteralPath (Join-Path $root 'router.js') -Value "require('http').createServer((q, s) => s.end('{""data"":[]}')).listen(20199, '127.0.0.1')"
$router = Start-Process node -ArgumentList "`"$(Join-Path $root 'router.js')`"" -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 2

function Run($script, [string[]]$more) {
    & pwsh -NoProfile -File (Join-Path $kit $script) @more
    Assert ($LASTEXITCODE -eq 0) "$script $more exits 0 (got $LASTEXITCODE)"
}
function Tasks { @(Get-ScheduledTask -TaskName 'imps-*' -ErrorAction SilentlyContinue) }

# The runner image starts Docker as a service, sometimes after this job begins.
Start-Service docker -ErrorAction SilentlyContinue
foreach ($i in 1..30) { & docker info *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 }

try {
    Step 'setup'
    Run 'setup.ps1' @('-Branch', $Branch)
    Set-Content -LiteralPath (Join-Path $env:IMPS_HOME 'runs.jsonl') -Value $null -NoNewline # join.ps1 writes this on a new PC
    $main = Get-ScheduledTask -TaskName 'imps-dispatch'
    Assert (@($main.Triggers).Count -eq 2) 'imps-dispatch has the hourly and the at-logon trigger'
    Assert ($main.Actions[0].Execute -eq 'conhost.exe') 'imps-dispatch starts through conhost (no window)'
    Assert ("$((Get-ScheduledTask -TaskName 'imps-label-watch').Settings.MultipleInstances)" -eq 'Parallel') 'the 5-minute task may overlap itself'
    foreach ($w in 'hourly.cmd', 'label-watch.cmd') { Assert (Test-Path -LiteralPath (Join-Path $env:IMPS_HOME $w)) "$w written" }

    Step 'setup again (idempotent)'
    Run 'setup.ps1' @('-Branch', $Branch)
    Assert ((Tasks).Count -eq 2) 'still exactly two tasks'

    Step 'doctor'
    # doctor wants the runner on origin/main; this one holds the branch under test, so call that main for this step.
    & git -C $env:IMPS_RUNNER checkout -q -B main
    & git -C $env:IMPS_RUNNER update-ref refs/remotes/origin/main HEAD
    # doctor also wants a clone of every repo with ready work, and the live queue is not this test's business: stand-ins for now.
    $standIns = @(& gh search issues --owner nitsuah --state open --label imp:ready --limit 100 --json repository --jq '.[].repository.name' | Sort-Object -Unique | ForEach-Object { Join-Path $env:IMPS_CODE $_ } | Where-Object { -not (Test-Path -LiteralPath $_) })
    foreach ($d in $standIns) { New-Item -ItemType Directory -Path $d | Out-Null }
    Run 'doctor.ps1' @()
    foreach ($d in $standIns) { Remove-Item -LiteralPath $d }
    & git -C $env:IMPS_RUNNER checkout -q $Branch

    Step 'hourly wrapper, dry run'
    $env:IMPS_DRY_RUN = '1'
    $log = Join-Path $env:IMPS_HOME 'hourly.log'
    & cmd.exe /d /c "`"$(Join-Path $env:IMPS_HOME 'hourly.cmd')`""
    $code = $LASTEXITCODE
    $env:IMPS_DRY_RUN = $null
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 15 }
    Assert ($code -eq 0) "hourly.cmd exits 0 (got $code)"

    Step 'update'
    Run 'update.ps1' @('-Branch', $Branch)

    Step 'detached sweep under Task Scheduler'
    & node (Join-Path $kit 'install/windows-sweep.test.mjs') setup $root (Join-Path $env:IMPS_RUNNER 'imps')
    Assert ($LASTEXITCODE -eq 0) 'sweep probe written'
    $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ("--headless cmd.exe /d /c `"{0}`"" -f (Join-Path $root 'sweep-probe.cmd'))
    Register-ScheduledTask -TaskName 'imps-smoke-sweep' -Action $action -Force | Out-Null
    Start-ScheduledTask -TaskName 'imps-smoke-sweep'
    & node (Join-Path $kit 'install/windows-sweep.test.mjs') check $root (Join-Path $env:IMPS_RUNNER 'imps')
    $code = $LASTEXITCODE
    Unregister-ScheduledTask -TaskName 'imps-smoke-sweep' -Confirm:$false
    Assert ($code -eq 0) 'the sweep outlived its task, then cleared its lock'

    Step 'uninstall'
    Run 'uninstall.ps1' @('-RemoveRunner')
    Assert ((Tasks).Count -eq 0) 'no imps task left'
    Assert (-not (Test-Path -LiteralPath $env:IMPS_RUNNER)) 'runner removed'
    Assert (Test-Path -LiteralPath (Join-Path $env:IMPS_HOME 'config.json')) 'state kept'

    Step 'uninstall under Windows PowerShell 5.1, with nothing left to remove'
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $kit 'uninstall.ps1') -WipeState
    Assert ($LASTEXITCODE -eq 0) 'exits 0'
    Assert (-not (Test-Path -LiteralPath $env:IMPS_HOME)) 'state wiped'
} finally {
    Stop-Process -Id $router.Id -ErrorAction SilentlyContinue
}
exit 0
