# Dot-sourced by join.ps1 -Main: run 9router on this PC from its own compose file. A missing .env is
# made here with random secrets; none is printed. Uses Ok, Bad and Note from join.ps1.
# 9router is third-party code that holds every provider key, so nothing newer runs until these change here. v0.6.13.
$RouterCommit = '42a5751f63e938d7d5159a2c5f6882ac182c5c66'
$RouterImage = 'decolua/9router@sha256:aef0a6ed8ebdbd644eb5343c240524d14a58480ab09939797d8862bab9e70a5b'
$HeadroomImage = 'ghcr.io/chopratejas/headroom@sha256:50b85d8e320cfcdf1b38919bb7ae067b93ff7a8de0a93f05b2c1246370200d1c'
function Start-RouterHere([string]$Dir, [string]$Url, [bool]$Look) {
    $envFile = Join-Path $Dir '.env'
    if ($Look) {
        if (Test-Path -LiteralPath $envFile) { Ok "9router settings found ($envFile)" } else { Note "9router is not set up yet: this will clone it and make its .env" }
        return
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Dir 'docker-compose.yml'))) {
        # Already installed some other way: join.ps1 asks it for its models next, so a stranger on the port is caught there.
        $tcp = [Net.Sockets.TcpClient]::new()
        try { $tcp.Connect('127.0.0.1', ([Uri]$Url).Port); $taken = $tcp.Connected } catch { $taken = $false } finally { $tcp.Dispose() }
        if ($taken) { Ok "9router already runs here; left as it is"; return }
        & git clone -q https://github.com/decolua/9router.git $Dir
        if ($LASTEXITCODE -ne 0) { Bad 'could not clone 9router' "Delete $Dir if it is half-made, then rerun."; return }
        & git -C $Dir checkout -q $RouterCommit
        if ($LASTEXITCODE -ne 0) { Bad 'could not check out the pinned 9router' "Delete $Dir, then rerun."; return }
    }
    if (-not (Test-Path -LiteralPath $envFile)) {
        # Random per PC. Provider logins and API keys are in 9router's database, so an import from another PC works with these.
        $lines = foreach ($n in 'JWT_SECRET', 'API_KEY_SECRET', 'MACHINE_ID_SALT', 'INITIAL_PASSWORD') {
            $bytes = [byte[]]::new($(if ($n -eq 'INITIAL_PASSWORD') { 12 } else { 32 }))
            [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
            "$n=$([Convert]::ToHexString($bytes).ToLower())"
        }
        $lines | Set-Content -LiteralPath $envFile -Encoding utf8NoBOM
        $script:RouterNew = $true
        Ok "made $envFile. The first sign-in password for the 9router page is INITIAL_PASSWORD in that file."
    }
    $override = Join-Path $Dir 'docker-compose.override.yml'
    if (-not (Test-Path -LiteralPath $override)) {
        # 9router holds a streamed reply until its first visible text, up to 45 s per combo level; imps time out on that.
        # Only this PC can reach it; a worker needs the `ports` line removed (README).
        @"
services:
  9router:
    image: $RouterImage
    ports: !override ["127.0.0.1:20128:20128"]
    environment:
      EMPTY_PEEK_DEADLINE_MS: "4000"
  headroom:
    image: $HeadroomImage
"@ | Set-Content -LiteralPath $override -Encoding utf8NoBOM
    }
    & docker compose --project-directory $Dir up -d
    if ($LASTEXITCODE -ne 0) { Bad '9router did not start' "Read the docker output above; port 20128 must be free."; return }
    foreach ($i in 1..20) {
        try { $up = [int](Invoke-WebRequest "$Url/v1/models" -TimeoutSec 5 -SkipHttpErrorCheck).StatusCode -lt 500 } catch { $up = $false }
        if ($up) { return }
        Start-Sleep -Seconds 3
    }
}

# Puts the old main PC's state (handoff.ps1) in place, with this PC's paths. A home that already ran imps is left alone.
function Copy-OldState([string]$From, [string]$HomePath, [string]$CodePath) {
    $state = Join-Path $From 'imps-home'
    New-Item -ItemType Directory -Force -Path $HomePath | Out-Null
    Copy-Item -Path (Join-Path $state '*') -Destination $HomePath -Recurse -Force
    $path = Join-Path $HomePath 'config.json'
    $cfg = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    foreach ($p in 'runnerPath', 'kitCodePath', 'roles') { $cfg.PSObject.Properties.Remove($p) }
    $cfg | Add-Member -NotePropertyName codePath -NotePropertyValue $CodePath -Force
    $cfg | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $path -Encoding utf8NoBOM
    Ok "copied the old main PC's history and settings"
}
