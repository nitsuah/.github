# Runs join.ps1 or bootstrap.ps1 ("script" in the scenario) against fakes, for join.test.mjs. Every outside command is a function here and PATH is
# empty, so a tool is "installed" only when the scenario says so. Nothing outside -Root is written.
#   pwsh -NoProfile -File imps/install/join.harness.ps1 -Root <empty dir> -Scenario '{"have":["git"]}'
param([Parameter(Mandatory)][string]$Root, [string]$Scenario = '{}')
$ErrorActionPreference = 'Stop'
$global:S = $Scenario | ConvertFrom-Json
$global:FakeRoot = $Root
$global:UserEnv = @{}
$envFile = Join-Path $Root 'user-env.json'
if (Test-Path $envFile) { (Get-Content $envFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $UserEnv[$_.Name] = $_.Value } }
foreach ($d in 'imps/install', 'appdata', 'local', 'profile', 'nopath') { New-Item -ItemType Directory -Force (Join-Path $Root $d) | Out-Null }
Copy-Item (Join-Path $PSScriptRoot 'join.ps1') (Join-Path $Root 'imps/install/join.ps1') -Force
Copy-Item (Join-Path $PSScriptRoot 'router-here.ps1') (Join-Path $Root 'imps/install/router-here.ps1') -Force
Copy-Item (Join-Path $PSScriptRoot '../bootstrap.ps1') (Join-Path $Root 'imps/bootstrap.ps1') -Force
'Add-Content (Join-Path $global:FakeRoot "calls.txt") "setup.ps1 $args"; exit 0' | Set-Content (Join-Path $Root 'imps/install/setup.ps1')
if ($null -ne $S.trial) { '' | Set-Content (Join-Path $Root 'imps/model-trial.mjs') }
foreach ($v in 'IMPS_CLI_CONTEXT_TOKENS', 'NINEROUTER_URL', 'NINEROUTER_KEY', 'IMPS_HOME', 'IMPS_CODE', 'IMPS_CLAUDE_BIN') { Remove-Item "env:$v" -ErrorAction SilentlyContinue }
$env:APPDATA = Join-Path $Root 'appdata'; $env:LOCALAPPDATA = Join-Path $Root 'local'; $env:USERPROFILE = Join-Path $Root 'profile'
$env:COMPUTERNAME = 'NEWPC'; $env:PATH = Join-Path $Root 'nopath'

function global:Log($line) { Add-Content (Join-Path $FakeRoot 'calls.txt') $line }
function global:Get-UserEnv($n) { $UserEnv[$n] }
function global:Set-UserEnv($n, $v) { Log "setenv $n"; if ($null -eq $v) { $UserEnv.Remove($n) } else { $UserEnv[$n] = $v } }
function global:Add-Claude { $d = Join-Path $env:APPDATA 'npm/node_modules/@anthropic-ai/claude-code/bin'; New-Item -ItemType Directory -Force $d | Out-Null; 'x' | Set-Content (Join-Path $d 'claude.exe') }
$global:Fakes = @{
    git    = { Log "git $args"; $global:LASTEXITCODE = 0; if ($args -contains 'rev-parse' -and $args[1] -like '*broken*') { $global:LASTEXITCODE = 1 }; if ("$args" -like 'clone*9router*') { New-Item -ItemType Directory -Force $args[3] | Out-Null; 'x' | Set-Content (Join-Path $args[3] 'docker-compose.yml') } }
    node   = { Log "node $args"; $global:LASTEXITCODE = [int]$S.trial }
    npm    = { Log "npm $args"; Add-Claude }
    pwsh   = { Log "pwsh $args"; $global:LASTEXITCODE = 0 }
    wsl    = { Log "wsl $args"; $global:LASTEXITCODE = if ($S.noWsl) { 1 } else { 0 } }
    docker = { Log "docker $args"; $global:LASTEXITCODE = if ($S.dockerDown) { 1 } else { 0 } }
    gh     = {
        Log "gh $args"; $global:LASTEXITCODE = 0; $line = "$args"
        if ($line -eq 'auth status') {
            if ($S.signedOut -and -not $global:SignedIn) { $global:LASTEXITCODE = 1 } else { "Token scopes: 'repo', 'workflow'" }
        }
        elseif ($line -like 'auth login*') { $global:SignedIn = $true }
        elseif ($line -like 'issue list*') { @($S.beats) | Where-Object { $_ } }
        elseif ($line -like 'api -i*' -and -not ($S.signedOut -and -not $global:SignedIn)) { "Date: $([DateTime]::UtcNow.ToString('r'))" }
        elseif ($line -like 'repo list nitsuah *') { 'alpha', 'broken', 'gone', 'security-program' }
        elseif ($line -like 'repo clone*gone*') { $global:LASTEXITCODE = 1 }
        elseif ($line -like 'repo clone*') { New-Item -ItemType Directory -Force $args[3] | Out-Null }
    }
}
foreach ($t in @($S.have | Where-Object { $_ })) { if ($Fakes[$t]) { Set-Item "function:global:$t" $Fakes[$t] } elseif ($t -eq 'claude') { Add-Claude } }
function global:winget {
    Log "winget $args"; $global:LASTEXITCODE = 0
    $name = @{ 'Git.Git' = 'git'; 'OpenJS.NodeJS.LTS' = 'node'; 'GitHub.cli' = 'gh'; 'Docker.DockerDesktop' = 'docker'; 'Microsoft.PowerShell' = 'pwsh' }[$args[3]]
    if ($name) { Set-Item "function:global:$name" $Fakes[$name]; if ($name -eq 'node') { Set-Item function:global:npm $Fakes.npm; Set-Item function:global:npm.cmd $Fakes.npm } }
}
function global:Update-Path { }
function global:Start-Process { Log "start $args" }
if (@($S.have) -contains 'npm') { Set-Item function:global:npm.cmd $Fakes.npm }
function global:powercfg { Log "powercfg $args"; $global:LASTEXITCODE = 0 }
function global:Get-CimInstance($class) { [pscustomobject]@{ TotalPhysicalMemory = 32GB; NumberOfLogicalProcessors = 16; HypervisorPresent = -not $S.noVirtualization; VirtualizationFirmwareEnabled = -not $S.noVirtualization } }
function global:Read-Host { Log 'read-host'; ConvertTo-SecureString "$(if ($S.badKey) { 'bad' } else { 'good' })" -AsPlainText -Force }
function global:Invoke-WebRequest($Uri, $Headers, $TimeoutSec, [switch]$SkipHttpErrorCheck, $Method, $Body, $ContentType) {
    Log "web $Uri"
    if ($S.routerDown) { throw 'unreachable' }
    $key = if ($Headers) { $Headers['x-api-key'] }
    $ok = $key -in 'good', ('ab' * 32)
    if ($S.gateNoMessages -and "$Uri" -like '*/messages') { $ok = $false }
    [pscustomobject]@{ StatusCode = $(if ($ok) { 200 } else { 401 }); Content = "{`"data`":[{`"id`":`"$(if ($S.max) { 'MAX' } else { 'local-coder:30b' })`"}]}" }
}

if ($S.script -eq 'live') {
    $stateDir = Join-Path $Root 'home'; New-Item -ItemType Directory -Force $stateDir | Out-Null
    $runner = $Root; $router = @{ BaseUrl = 'http://router/v1' }; $claudeBin = 'fake-claude'; $failed = $false
    function Ok($m) { "ok $m" }
    function Bad($m) { "!! $m"; $script:failed = $true }
    function Info($m) { ".. $m" }
    function fake-claude { Log "claude $env:ANTHROPIC_BASE_URL $args"; $global:LASTEXITCODE = 0; if (-not $S.silent) { 'ready' } }
    function schtasks { Log "schtasks $args"; $global:LASTEXITCODE = 0; if ($args[0] -eq '/Run') { @($S.taskSees) | Set-Content (Join-Path $stateDir 'task-probe.txt') } }
    function docker { $global:LASTEXITCODE = 0 }
    function node { "heartbeat -> fake ($env:COMPUTERNAME)" }
    function Start-Sleep { }
    . (Join-Path $PSScriptRoot 'doctor-live.ps1')
    exit [int]$failed
}

$params = @{}
if ($S.params) { $S.params.PSObject.Properties | ForEach-Object { $params[$_.Name] = $_.Value } }
$target = if ($S.script -eq 'bootstrap') { 'imps/bootstrap.ps1' } else { 'imps/install/join.ps1' }
if ($S.script -ne 'bootstrap') { $params.HomePath = Join-Path $Root 'home'; $params.CodePath = Join-Path $Root 'code' }
$global:LASTEXITCODE = 0
& (Join-Path $Root $target) @params
$code = $LASTEXITCODE
$UserEnv | ConvertTo-Json | Set-Content $envFile
exit $code
