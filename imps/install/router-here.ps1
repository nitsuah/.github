# Dot-sourced by join.ps1 -Main: run 9router on this PC from its own compose file. It never makes, reads or prints a
# secret: .env comes from the old main PC, by hand. Uses Ok, Bad and Note from join.ps1.
function Start-RouterHere([string]$Dir, [string]$Url, [bool]$Look) {
    $envFile = Join-Path $Dir '.env'
    if ($Look) {
        if (Test-Path -LiteralPath $envFile) { Ok "9router settings found ($envFile)" } else { Note "9router is not set up yet: this will clone it, then ask for its .env" }
        return
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Dir 'docker-compose.yml'))) {
        & git clone -q https://github.com/decolua/9router.git $Dir
        if ($LASTEXITCODE -ne 0) { Bad 'could not clone 9router' "Delete $Dir if it is half-made, then rerun."; return }
    }
    if (-not (Test-Path -LiteralPath $envFile)) { Bad 'no .env for 9router' "Copy code\9router\.env from the old main PC to $envFile yourself (it holds secrets: USB stick or a private share, not chat or mail), then rerun."; return }
    $override = Join-Path $Dir 'docker-compose.override.yml'
    if (-not (Test-Path -LiteralPath $override)) {
        # 9router holds a streamed reply until its first visible text, up to 45 s per combo level; imps time out on that.
        "services:`n  9router:`n    environment:`n      EMPTY_PEEK_DEADLINE_MS: `"4000`"`n" | Set-Content -LiteralPath $override -Encoding utf8NoBOM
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
