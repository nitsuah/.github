# Tests for guard.ps1. Runs the hook as Claude Code does (JSON on stdin) under the
# shell named by -Shell, with a throwaway USERPROFILE. Exits 1 on any failure.
param([string]$Shell = 'powershell')
$ErrorActionPreference = 'Stop'
$guard = Join-Path $PSScriptRoot 'guard.ps1'
$fails = 0
function Invoke-Guard([string]$json, [string]$userHome) {
    $old = $env:USERPROFILE; $env:USERPROFILE = $userHome
    try { $out = $json | & $Shell -NoProfile -NonInteractive -File $guard 2>&1 | Out-String } finally { $env:USERPROFILE = $old }
    $out = $out.Trim()
    if (-not $out) { return $null }
    return ($out | ConvertFrom-Json).hookSpecificOutput
}
function Check([string]$name, [bool]$ok) {
    if ($ok) { Write-Host "ok   $name" } else { Write-Host "FAIL $name"; $script:fails++ }
}
function New-Home { $h = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()); New-Item -ItemType Directory $h | Out-Null; $h }

$h = New-Home
$run = '{"tool_name":"RemoteTrigger","tool_input":{"action":"run","trigger_id":"ID"}}'
$r = Invoke-Guard $run.Replace('ID', 'monthly-pmo-audit') $h
Check 'heavy run asks' ($r.permissionDecision -eq 'ask' -and $r.permissionDecisionReason -match 'HEAVY')
Check 'first run has no repeat warning' ($r.permissionDecisionReason -notmatch 'ALREADY')
$r = Invoke-Guard $run.Replace('ID', 'monthly-pmo-audit') $h
Check 'second run warns' ($r.permissionDecisionReason -match 'ALREADY FIRED')
$r = Invoke-Guard $run.Replace('ID', 'week-sotu') $h
Check 'medium tier' ($r.permissionDecisionReason -match 'MEDIUM')
$r = Invoke-Guard $run.Replace('ID', 'monthly-pmo') $h
Check 'prefix of a logged id does not warn' ($r.permissionDecisionReason -notmatch 'ALREADY' -and $r.permissionDecisionReason -match 'LIGHT')
$r = Invoke-Guard '{"tool_name":"mcp__scheduled-tasks__run_scheduled_task","tool_input":{"taskId":"daily-repo-sync"}}' $h
Check 'scheduled task asks' ($r.permissionDecision -eq 'ask' -and $r.permissionDecisionReason -match 'MEDIUM')
Check 'list action allowed' ($null -eq (Invoke-Guard '{"tool_name":"RemoteTrigger","tool_input":{"action":"list"}}' $h))
Check 'other tool allowed' ($null -eq (Invoke-Guard '{"tool_name":"Bash","tool_input":{}}' $h))
Check 'missing id asks' ((Invoke-Guard '{"tool_name":"RemoteTrigger","tool_input":{"action":"run"}}' $h).permissionDecisionReason -match 'no trigger/task ID')
Check 'bad json asks' ((Invoke-Guard 'not json' $h).permissionDecision -eq 'ask')
Check 'empty input asks' ((Invoke-Guard '' $h).permissionDecision -eq 'ask')

$log = Join-Path $h '.claude\state\routine-guard-runs.log'
1..600 | ForEach-Object { "2000-01-01 old-$_ 00:00" } | Set-Content $log
Invoke-Guard $run.Replace('ID', 'trig_new') $h | Out-Null
Check 'log trimmed to 500 lines' (@(Get-Content $log).Count -eq 500)

$blocked = New-Home; New-Item -ItemType Directory (Join-Path $blocked '.claude') | Out-Null; Set-Content (Join-Path $blocked '.claude\state') 'a file, not a folder'
$r = Invoke-Guard $run.Replace('ID', 'trig_x') $blocked
Check 'unwritable log still asks, generic note' ($r.permissionDecision -eq 'ask' -and $r.permissionDecisionReason -match 'Repeat check unavailable: the run log' -and $r.permissionDecisionReason -notmatch [regex]::Escape($blocked))

Remove-Item $h, $blocked -Recurse -Force
if ($fails) { Write-Host "$fails failed"; exit 1 }
Write-Host 'all passed'
