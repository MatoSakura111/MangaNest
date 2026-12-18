# Web edition launcher: starts `mh-server` so the same UI can be opened in a browser
# (phone / tablet / another PC on the LAN).
#
# Why a script instead of a new exe: the desktop shell and the web edition share one
# HTTP server. `mh-server` is that server without a window. Building a second launcher
# binary would be a second implementation of the same thing.
#
# ASCII only: PowerShell 5.1 reads this file as GBK unless it has a BOM.

param(
    # Install dir that holds `web\` and `data\`. Defaults to the current-user install.
    [string]$Root = (Join-Path $env:LOCALAPPDATA "MangaNest"),
    [int]$Port = 8765,
    # Empty = generated on first run and stored in <data>\auth.json
    [string]$Token = "",
    # Expose to the LAN (phone). Off = loopback only.
    [switch]$Lan,
    [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"

$exe = Join-Path $Root "mh-server.exe"
if (-not (Test-Path $exe)) {
    Write-Host "mh-server.exe not found: $exe" -ForegroundColor Red
    Write-Host "Build it with:  cargo build --release -p mh-server"
    Write-Host "Then copy target\x86_64-pc-windows-gnu\release\mh-server.exe into $Root"
    exit 2
}

$web = Join-Path $Root "web"
$data = Join-Path $Root "data"
if (-not (Test-Path $web)) {
    Write-Host "web folder not found: $web" -ForegroundColor Red
    exit 2
}

$cli = @("--web", $web, "--data", $data, "--port", "$Port")
if ($Lan) {
    $cli += @("--host", "0.0.0.0")
} else {
    $cli += @("--host", "127.0.0.1")
}
if ($Token -ne "") { $cli += @("--token", $Token) }
if (-not $NoBrowser) { $cli += "--open" }

# Refuse to start while the desktop app is running: both would share data\config.json
# and the desktop one holds libmpv's DLL.
$running = Get-Process -Name "MangaNest*" -ErrorAction SilentlyContinue
if ($running) {
    Write-Host "MangaNest desktop is running. Close it first (they share data\)." -ForegroundColor Yellow
    exit 3
}

Write-Host "Starting web edition..." -ForegroundColor Cyan
Write-Host "  web  : $web"
Write-Host "  data : $data"
Write-Host "  port : $Port"
if ($Lan) {
    Write-Host "  LAN  : http://<this-pc-ip>:$Port/   (token required)" -ForegroundColor Yellow
} else {
    Write-Host "  local: http://127.0.0.1:$Port/"
}

& $exe @cli
