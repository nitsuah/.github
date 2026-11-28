#!/usr/bin/env pwsh
# Sandbox test for claude/install.ps1: dry run, first apply, repeat apply, private tier.
# Runs against temp folders only; never touches the real ~/.claude.  pwsh -File claude/install.test.ps1
$ErrorActionPreference = 'Stop'
$kit = Split-Path -Parent $PSScriptRoot
$sb = Join-Path ([IO.Path]::GetTempPath()) "claude-kit-test-$PID"
$home_ = Join-Path $sb 'claude'; $priv = Join-Path $sb 'private'; $code = Join-Path $sb 'code'
$fails = 0
function Check($name, [bool]$ok) { if ($ok) { Write-Host "ok   $name" } else { Write-Host "FAIL $name"; $script:fails++ } }
function Run([switch]$Apply) {
    $a = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'install.ps1'), '-KitPath', $kit, '-ClaudeHome', $home_, '-PrivatePath', $priv, '-CodePath', $code)
    if ($Apply) { $a += '-Apply' }
    $out = & pwsh @a 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "install.ps1 exited $LASTEXITCODE`n$out" }
    $out
}
try {
    New-Item -ItemType Directory -Force -Path $home_, (Join-Path $priv 'skills\only-private'), (Join-Path $priv 'memory'), (Join-Path $priv 'scheduled-tasks') | Out-Null
    Set-Content (Join-Path $priv 'skills\only-private\SKILL.md') 'x'
    New-Item -ItemType Directory -Force -Path (Join-Path $priv 'skills\empty-dir') | Out-Null
    Set-Content (Join-Path $priv 'scheduled-tasks\t.md') 'task'
    '{"env":{"K":"v"},"model":"live"}' | Set-Content (Join-Path $home_ 'settings.json')
    '{"obsidian":{"headers":{"Authorization":"Bearer TEST"}}}' | Set-Content (Join-Path $home_ 'mcp.json')
    $tplHash = (Get-FileHash (Join-Path $kit 'claude\settings.base.json')).Hash

    $out = Run
    Check 'dry run says nothing changed' ($out -match 'Nothing changed')
    Check 'dry run writes no machine.json' (-not (Test-Path (Join-Path $home_ 'machine.json')))
    Check 'dry run keeps live settings' ((Get-Content (Join-Path $home_ 'settings.json') -Raw) -match '"live"')

    Run -Apply | Out-Null
    $m = Get-Content (Join-Path $home_ 'machine.json') -Raw | ConvertFrom-Json
    Check 'machine.json seeded with env and secret' ($m.settings.env.K -eq 'v' -and $m.secrets.OBSIDIAN_AUTH -eq 'Bearer TEST')
    $acl = Get-Acl (Join-Path $home_ 'machine.json')
    Check 'machine.json DACL is protected, owner only' ($acl.AreAccessRulesProtected -and @($acl.Access).Count -eq 1)
    $s = Get-Content (Join-Path $home_ 'settings.json') -Raw
    Check 'settings rendered with env, placeholders expanded' ($s -match '"K"' -and $s -notmatch '\{\{(HOME|CLAUDE|CODE|KIT)\}\}')
    $mj = Get-Content (Join-Path $home_ 'mcp.json') -Raw
    Check 'mcp secret expanded' ($mj -match 'Bearer TEST')
    $args_ = @(($mj | ConvertFrom-Json).PSObject.Properties.Value | Where-Object { $_.args } | ForEach-Object { $_.args })
    Check 'arrays render flat, not nested' ($args_.Count -gt 0 -and -not ($args_ | Where-Object { $_ -isnot [string] }))
    Check 'no nested arrays in rendered JSON' ($mj -notmatch '\[\s*\[' -and (Get-Content (Join-Path $home_ 'settings.json') -Raw) -notmatch '\[\s*\[')
    Check 'CLAUDE.md copied' (Test-Path (Join-Path $home_ 'CLAUDE.md'))
    $kitSkill = (Get-ChildItem (Join-Path $kit 'skills') -Directory | Select-Object -First 1).Name
    Check 'kit skill linked' ((Get-Item (Join-Path $home_ "skills\$kitSkill")).LinkType -eq 'Junction')
    Check 'private-only skill linked' ((Get-Item (Join-Path $home_ 'skills\only-private')).LinkType -eq 'Junction')
    Check 'empty private dir skipped' (-not (Test-Path (Join-Path $home_ 'skills\empty-dir')))
    $mem = Join-Path $home_ ('projects\' + ($code -replace '[:\\/]', '-') + '\memory')
    Check 'memory linked to private' ((Get-Item $mem).LinkType -eq 'Junction')
    Check 'scheduled-tasks restored' (Test-Path (Join-Path $home_ 'scheduled-tasks\t.md'))

    $backups = @(Get-ChildItem (Join-Path $home_ 'backups') -Directory -EA SilentlyContinue).Count
    Start-Sleep -Seconds 1
    Run -Apply | Out-Null
    Check 'repeat apply makes no new backups' (@(Get-ChildItem (Join-Path $home_ 'backups') -Directory -EA SilentlyContinue).Count -eq $backups)
    Check 'kit template unchanged' ((Get-FileHash (Join-Path $kit 'claude\settings.base.json')).Hash -eq $tplHash)
} finally {
    Get-ChildItem $sb -Recurse -Force -Attributes ReparsePoint -EA SilentlyContinue | ForEach-Object { [IO.Directory]::Delete($_.FullName, $false) }
    Remove-Item $sb -Recurse -Force -EA SilentlyContinue
}
if ($fails) { Write-Host "$fails failed"; exit 1 }
Write-Host 'all passed'
