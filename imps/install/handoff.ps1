#!/usr/bin/env pwsh
#requires -Version 7.0
# Pack this main PC's imps state for the next one: history, settings and its own scheduled tasks. Copies only; secrets,
# logs and transcripts stay here. Run it when no imp is running, then use bootstrap.ps1 -Main -From <folder> there.
#   pwsh -File imps/install/handoff.ps1 [-To <folder>] [-Force]
[CmdletBinding()]
param(
    [string]$To = (Join-Path $env:USERPROFILE 'imps-handoff'),
    [string]$HomePath = $(if ($env:IMPS_HOME) { $env:IMPS_HOME } else { Join-Path $env:USERPROFILE '.imps' }),
    [string[]]$Tasks = @('imp-sweep', 'vuln-train', 'advisory-index-daily', 'routine-*'),
    [switch]$Force
)
$ErrorActionPreference = 'Stop'
if (-not $Force -and (Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'imps[\\/](dispatch|imp|fix|feed)\.mjs' })) { Write-Host 'imps are still running here; wait for them, or pass -Force.' -ForegroundColor Yellow; exit 2 }
if (Test-Path -LiteralPath $To) { Write-Host "$To already exists; move it away or pass another -To." -ForegroundColor Yellow; exit 2 }
$state = New-Item -ItemType Directory -Force -Path (Join-Path $To 'imps-home')
# Named files and folders only, so a token file that some tool leaves in the home is never picked up.
Get-ChildItem -LiteralPath $HomePath -File | Where-Object { $_.Name -match '\.(json|jsonl)$' -and $_.Name -notmatch 'token|secret|credential|\.env|auth' } | Copy-Item -Destination $state
foreach ($d in 'briefs', 'plan', 'metrics', 'pmo') {
    $src = Join-Path $HomePath $d
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination $state -Recurse }
}
Get-ChildItem -LiteralPath $state -Recurse -File | Where-Object { $_.Name -match 'token|secret|credential|^\.env' } | Remove-Item
# Names are not proof: leave out any file that holds something shaped like a key, and say so.
$keyLike = 'gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,}|\bsk-[A-Za-z0-9_-]{20,}|nvapi-[\w-]{20,}|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?://[^\s:/]+:[^\s@]+@'
foreach ($f in Get-ChildItem -LiteralPath $state -Recurse -File) {
    if (Select-String -LiteralPath $f.FullName -Pattern $keyLike -Quiet) { Remove-Item -LiteralPath $f.FullName; Write-Host "left out $($f.Name): something in it looks like a key" -ForegroundColor Yellow }
}
$xml = New-Item -ItemType Directory -Force -Path (Join-Path $To 'tasks')
foreach ($t in Get-ScheduledTask -TaskName $Tasks -ErrorAction SilentlyContinue) { Export-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath | Set-Content -LiteralPath (Join-Path $xml "$($t.TaskName).xml") }
$size = [math]::Round((Get-ChildItem -LiteralPath $To -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1)
Write-Host "packed $size MB in $To (nothing that looks like a key). Copy the folder to the new PC." -ForegroundColor Green
