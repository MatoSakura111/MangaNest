# 统一修改版本号（三处唯一真源 + CHANGELOG 新节）
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\set_version.ps1 -Version 0.1.0
#   powershell -ExecutionPolicy Bypass -File tools\set_version.ps1 -Version 0.1.0 -NoChangelog
#
# 改哪些地方：
#   · desktop\Cargo.toml                  [workspace.package] version（Rust 包版本 / /api/version 的唯一来源）
#   · desktop\src-tauri\tauri.conf.json   version（Tauri 与 NSIS 安装包版本）
#   · desktop\web\core.js                 var APP_VER（前端兜底版本）
#   · CHANGELOG.md                        顶部插入 `## [新版本] - 日期`（已存在同名节则跳过）
#
# 不改 Cargo.lock：下次 cargo build / cargo check 会自动同步。

param(
    [Parameter(Mandatory = $true)]
    [string]$Version,
    [switch]$NoChangelog
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$Version = $Version.Trim().TrimStart('v')

if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    Write-Host "版本号格式应为 X.Y.Z（例如 0.1.0），收到：$Version" -ForegroundColor Red
    exit 1
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Update-File([string]$rel, [string]$pattern, [string]$replacement, [string]$label) {
    $p = Join-Path $Root $rel
    if (-not (Test-Path $p)) { throw "找不到 $rel" }
    $text = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
    $rx = [regex]$pattern
    if (-not $rx.IsMatch($text)) { throw "$rel 里找不到要改的位置（$label）" }
    $new = $rx.Replace($text, $replacement, 1)
    if ($new -eq $text) {
        Write-Host "  未变化  $rel（已是 $Version）" -ForegroundColor Yellow
        return
    }
    [System.IO.File]::WriteAllText($p, $new, $utf8NoBom)
    Write-Host "  已更新  $rel（$label）" -ForegroundColor Green
}

Write-Host "== 设置版本号为 $Version ==" -ForegroundColor Cyan
Update-File "desktop\Cargo.toml" `
    '(?m)(^version\s*=\s*")[^"]+(")' `
    "`${1}$Version`${2}" "workspace.package.version"

Update-File "desktop\src-tauri\tauri.conf.json" `
    '("version"\s*:\s*")[^"]+(")' `
    "`${1}$Version`${2}" "tauri.conf.json version"

Update-File "desktop\web\core.js" `
    "(var APP_VER = ')[^']+(')" `
    "`${1}$Version`${2}" "APP_VER"

if (-not $NoChangelog) {
    $cl = Join-Path $Root "CHANGELOG.md"
    $text = [System.IO.File]::ReadAllText($cl, [System.Text.Encoding]::UTF8)
    $heading = "## [$Version]"
    if ($text.Contains($heading)) {
        Write-Host "  CHANGELOG.md 已有 $heading，跳过" -ForegroundColor Yellow
    } else {
        $today = Get-Date -Format "yyyy-MM-dd"
        $idx = $text.IndexOf("`n## [")
        if ($idx -lt 0) {
            Write-Host "  CHANGELOG.md 里找不到已有版本节，未插入" -ForegroundColor Yellow
        } else {
            $block = "`n## [$Version] - $today`n`n### 新增`n`n- （待填写）`n"
            $new = $text.Insert($idx, $block)
            [System.IO.File]::WriteAllText($cl, $new, $utf8NoBom)
            Write-Host "  已插入  CHANGELOG.md 的 [$Version] 节（记得补内容）" -ForegroundColor Green
        }
    }
}

Write-Host ""
Write-Host "下一步：" -ForegroundColor Cyan
Write-Host "  1. 补 CHANGELOG.md 里 [$Version] 的内容"
Write-Host "  2. python tools\verify.py"
Write-Host "  3. powershell -ExecutionPolicy Bypass -File tools\bundle_installer.ps1"
Write-Host "  4. powershell -ExecutionPolicy Bypass -File tools\installer_smoke.ps1"
Write-Host "  5. powershell -ExecutionPolicy Bypass -File tools\publish_github.ps1 -Repo 用户名/MangaNest"
