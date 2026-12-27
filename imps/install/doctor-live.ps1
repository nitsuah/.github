# Dot-sourced by doctor.ps1 -Live: does this machine work end to end, without waiting for the hourly task? Uses that
# script's Ok/Bad, $stateDir, $runner, $router and $claudeBin. Writes a short-lived probe task and the heartbeat issue.

# 1. What a scheduled task sees. It does not get this terminal's PATH or variables. The kit resolves the router there as an
# imp does (user variables, else Claude's settings file); of the key only that there is one.
$probe = Join-Path $stateDir 'task-probe.cmd'; $seenFile = Join-Path $stateDir 'task-probe.txt'
$probeJs = Join-Path $stateDir 'task-probe.mjs'
'import { resolveRouter } from "KIT"; const r = resolveRouter(); console.log("router " + r.baseUrl); if (r.key) console.log("router-key");'.Replace('KIT', ([Uri](Join-Path $runner 'imps/router-config.mjs')).AbsoluteUri) |
    Set-Content -LiteralPath $probeJs -Encoding ascii
Remove-Item -LiteralPath $seenFile -ErrorAction SilentlyContinue
@'
@echo off
>"%~dp0task-probe.tmp" (
  node "%~dp0task-probe.mjs"
  for %%P in (node git gh docker) do where %%P >nul 2>nul && echo %%P
  gh auth status >nul 2>nul && echo gh-auth
)
move /y "%~dp0task-probe.tmp" "%~dp0task-probe.txt" >nul
'@ | Set-Content -LiteralPath $probe -Encoding ascii
& schtasks /Create /TN imps-probe /SC ONCE /ST 23:59 /TR "conhost.exe --headless cmd.exe /d /c `"$probe`"" /F | Out-Null
& schtasks /Run /TN imps-probe | Out-Null
for ($i = 0; $i -lt 60 -and -not (Test-Path -LiteralPath $seenFile); $i++) { Start-Sleep -Seconds 1 }
& schtasks /Delete /TN imps-probe /F | Out-Null
$seen = @(if (Test-Path -LiteralPath $seenFile) { (Get-Content -LiteralPath $seenFile).Trim() })
$unseen = @("router $($router.BaseUrl)", 'router-key', 'node', 'git', 'gh', 'docker', 'gh-auth' | Where-Object { $seen -notcontains $_ })
if ($unseen) { Bad "a scheduled task cannot see: $($unseen -join ', '). Restart this PC, sign in and rerun" } else { Ok 'scheduled tasks see the router, the tools and gh' }
foreach ($t in 'imps-dispatch', 'imps-label-watch') {
    & schtasks /Query /TN $t 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { Bad "scheduled task $t is not registered (run setup.ps1)" }
}

# 2. Gates run tests in a Linux container.
& docker run --rm hello-world 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) { Ok 'docker runs a container' } else { Bad 'docker cannot run a container (docker run --rm hello-world)' }

# 3. One real reply through the CLI the runner starts, with the router, key and model an imp gets.
$model = 'MAX'
try { $m = (Get-Content -LiteralPath (Join-Path $stateDir 'config.json') -Raw | ConvertFrom-Json).model; if ($m) { $model = $m } } catch { Info 'no readable config.json' }
if ($claudeBin) {
    $before = @{ ANTHROPIC_BASE_URL = $env:ANTHROPIC_BASE_URL; ANTHROPIC_API_KEY = $env:ANTHROPIC_API_KEY; ANTHROPIC_CUSTOM_HEADERS = $env:ANTHROPIC_CUSTOM_HEADERS }
    $env:ANTHROPIC_BASE_URL = $router.BaseUrl; $env:ANTHROPIC_CUSTOM_HEADERS = 'x-9router-token-saver: off'
    if ($env:NINEROUTER_KEY) { $env:ANTHROPIC_API_KEY = $env:NINEROUTER_KEY }
    $reply = (& $claudeBin -p 'Reply with the single word ready.' --model $model --setting-sources project --strict-mcp-config | Out-String).Trim()
    $exit = $LASTEXITCODE
    foreach ($n in $before.Keys) { [Environment]::SetEnvironmentVariable($n, $before[$n]) }
    if ($exit -eq 0 -and $reply) { Ok "claude replies through the router on $model" }
    else { Bad "claude got no reply on $model (exit $exit): $($reply -replace '\s+', ' ')" }
}

# 4. The one thing the control PC sees of this machine. heartbeat.mjs never fails a cycle, so read what it says.
$beat = (& node (Join-Path $runner 'imps/heartbeat.mjs') 2>&1 | Out-String).Trim()
if ($beat -match '(?m)^heartbeat ' -and $beat -notmatch 'heartbeat failed') { Ok "$beat (gh issue list -R nitsuah/.github -l imp)" }
else { Bad "no heartbeat issue written: $beat" }
