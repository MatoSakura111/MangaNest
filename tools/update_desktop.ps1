# MangaNest 桌面端日常更新脚本（路径 A）
# 自动判定是否需要重编 release exe，组装并部署自用版与纯净版，默认收尾启动自用版。

param(
    [switch]$SkipBuild,
    [switch]$ForceBuild,
    [switch]$NoLaunch,
    [switch]$DryRun,
    [string]$FullTarget = "D:\MangaNest-3.0.0",
    [string]$CleanTarget = "D:\MangaNest-3.0.0-纯净版",
    [string]$FullData = "D:\MangaNest-3.0.0\data"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$BuildScript = Join-Path $PSScriptRoot "build.ps1"
$DeployScript = Join-Path $PSScriptRoot "deploy.ps1"

if ($SkipBuild -and $ForceBuild) {
    throw "不能同时指定 -SkipBuild 与 -ForceBuild。"
}

function Test-RustChanged([string]$RepoRoot) {
    $patterns = @("desktop/crates/", "desktop/src-tauri/", "desktop/Cargo.toml", "desktop/Cargo.lock")
    $changed = New-Object System.Collections.Generic.List[string]
    Push-Location $RepoRoot
    try {
        foreach ($cmd in @(
            @("diff", "--name-only"),
            @("diff", "--cached", "--name-only"),
            @("ls-files", "--others", "--exclude-standard")
        )) {
            $lines = @(& git @cmd 2>$null)
            foreach ($line in $lines) {
                if ($line) { $changed.Add($line.Replace("\", "/")) }
            }
        }
    } finally {
        Pop-Location
    }
    foreach ($file in $changed) {
        foreach ($p in $patterns) {
            if ($file.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase)) {
                return $true
            }
        }
    }
    return $false
}

$needBuild = $true
if ($ForceBuild) {
    $needBuild = $true
    $reason = "指定了 -ForceBuild"
} elseif ($SkipBuild) {
    $needBuild = $false
    $reason = "指定了 -SkipBuild"
} else {
    $rustDirty = Test-RustChanged $Root
    $needBuild = $rustDirty
    $reason = if ($rustDirty) { "检测到 Rust/Tauri/Cargo 改动" } else { "未检测到 Rust/Tauri/Cargo 改动，自动跳过 cargo build" }
}

$fullBuildArgs = @("-ExecutionPolicy", "Bypass", "-File", $BuildScript, "-Release", "-Full", "-FullData", $FullData)
if (-not $needBuild) { $fullBuildArgs += "-SkipBuild" }
$cleanBuildArgs = @("-ExecutionPolicy", "Bypass", "-File", $BuildScript, "-Release", "-Clean", "-SkipBuild", "-FullData", $FullData)
$fullDeployArgs = @("-ExecutionPolicy", "Bypass", "-File", $DeployScript, "-Edition", "full", "-Target", $FullTarget)
$cleanDeployArgs = @("-ExecutionPolicy", "Bypass", "-File", $DeployScript, "-Edition", "clean", "-Target", $CleanTarget)
$launchExe = Join-Path $FullTarget "MangaNest-自用版.exe"

Write-Host "== 路径 A 更新计划 ==" -ForegroundColor Cyan
Write-Host ("  构建决策：{0}（{1}）" -f $(if ($needBuild) { "执行 cargo build" } else { "跳过 build" }), $reason)
Write-Host "  1. powershell $($fullBuildArgs -join ' ')"
Write-Host "  2. powershell $($cleanBuildArgs -join ' ')"
Write-Host "  3. powershell $($fullDeployArgs -join ' ')"
Write-Host "  4. powershell $($cleanDeployArgs -join ' ')"
if (-not $NoLaunch) {
    Write-Host "  5. 启动 $launchExe"
} else {
    Write-Host "  5. -NoLaunch：跳过启动" -ForegroundColor DarkGray
}

if ($DryRun) {
    Write-Host "[DryRun] 仅打印计划，未执行构建/部署/启动。" -ForegroundColor Green
    return
}

$running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "MangaNest*" })
if ($running.Count -gt 0) {
    $names = ($running | ForEach-Object { "$($_.ProcessName)($($_.Id))" }) -join ", "
    throw "MangaNest 正在运行：$names。请先关闭后再运行 update_desktop.ps1。"
}

Write-Host "== 1/4 组装自用版 ==" -ForegroundColor Cyan
& powershell @fullBuildArgs
if ($LASTEXITCODE -ne 0) { throw "自用版 build.ps1 失败（exit=$LASTEXITCODE）" }

Write-Host "== 2/4 组装纯净版（复用同一 exe） ==" -ForegroundColor Cyan
& powershell @cleanBuildArgs
if ($LASTEXITCODE -ne 0) { throw "纯净版 build.ps1 失败（exit=$LASTEXITCODE）" }

Write-Host "== 3/4 部署自用版 ==" -ForegroundColor Cyan
& powershell @fullDeployArgs
if ($LASTEXITCODE -ne 0) { throw "自用版 deploy.ps1 失败（exit=$LASTEXITCODE）" }

Write-Host "== 4/4 部署纯净版 ==" -ForegroundColor Cyan
& powershell @cleanDeployArgs
if ($LASTEXITCODE -ne 0) { throw "纯净版 deploy.ps1 失败（exit=$LASTEXITCODE）" }

if (-not $NoLaunch) {
    if (-not (Test-Path $launchExe)) { throw "部署完成但找不到启动文件：$launchExe" }
    Write-Host "== 启动自用版 ==" -ForegroundColor Green
    Start-Process -FilePath $launchExe -WorkingDirectory $FullTarget | Out-Null
}

Write-Host "路径 A 更新完成。" -ForegroundColor Green
