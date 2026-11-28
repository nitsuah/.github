# PreToolUse guard for manual routine runs (added 2026-09-26, stash routine-audit-2026-09-26).
# Forces a confirmation prompt on RemoteTrigger run / run_scheduled_task, with a cost tier and a same-day repeat warning.
function Ask($why) { @{ hookSpecificOutput = @{ hookEventName = 'PreToolUse'; permissionDecision = 'ask'; permissionDecisionReason = $why } } | ConvertTo-Json -Compress; exit 0 }
# Fail closed: if the input cannot be read, still ask rather than let the run through silently.
try { $in = [Console]::In.ReadToEnd() | ConvertFrom-Json -ErrorAction Stop } catch { Ask 'Routine guard could not read the tool input; confirm this run manually.' }
if (-not $in -or -not $in.tool_name) { Ask 'Routine guard got no tool name; confirm this run manually.' }
$tool = $in.tool_name
$ti = $in.tool_input
if ($tool -eq 'RemoteTrigger') {
  if ($ti.action -ne 'run') { exit 0 }
  $id = $ti.trigger_id
} elseif ($tool -like '*run_scheduled_task') {
  $id = $ti.taskId
} else { exit 0 }
if (-not $id) { Ask "Manual routine run with no trigger/task ID ($tool); confirm manually." }

$heavy = @('monthly-pmo-audit','monthly-self-improvement','monthly-tire-kick','trig_01DFtorzK5HJ9js31HhYun7L','trig_01N2UynTFCkPoNJbm6jiWgt3')
$medium = @('week-sotu','monthly-usage-report','daily-repo-sync','trig_01BbYVwcsZPFV4QrQrTZAhJb','trig_01LZ1JrGn9J2FRPBuTnrPxvA')
$tier = if ($heavy -contains $id) { 'HEAVY (multi-repo, can eat a large share of the 5-hour window)' } elseif ($medium -contains $id) { 'MEDIUM' } else { 'LIGHT' }

$today = (Get-Date).ToString('yyyy-MM-dd')
$again = ''
# The repeat check must not fail silently: if the log cannot be read or written, say so in the prompt.
try {
  $stateDir = Join-Path (Join-Path $env:USERPROFILE '.claude') 'state'
  New-Item -ItemType Directory -Force -Path $stateDir -ErrorAction Stop | Out-Null
  $log = Join-Path $stateDir 'routine-guard-runs.log'
  if ((Test-Path $log) -and (Select-String -Path $log -SimpleMatch "$today $id " -Quiet -ErrorAction Stop)) { $again = ' ALREADY FIRED MANUALLY TODAY: a repeat usually burns quota for the same result.' }
  Add-Content -Path $log -Value "$today $id $(Get-Date -Format HH:mm)" -ErrorAction Stop
  # Keep the log small. Trimming runs after the check and keeps the newest 500 lines, so today's entries survive.
  $lines = @(Get-Content -Path $log -ErrorAction Stop)
  if ($lines.Count -gt 500) { $lines | Select-Object -Last 500 | Set-Content -Path $log -ErrorAction Stop }
} catch { $again = ' (Repeat check unavailable: the run log could not be read or written.)' }

Ask "Manual routine run: $id, cost tier $tier.$again Check get_usage first. If the weekly window is above ~75% or the 5-hour window above ~50%, let ops-catchup schedule it after the Wed 05:00 UTC reset. Fire catch-ups one at a time, never several together."
