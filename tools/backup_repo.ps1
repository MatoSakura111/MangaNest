# MangaNest 仓库整包备份脚本
# 使用 git bundle create 将仓库全部引用打包到仓库外部目录并执行 verify 校验。

param(
    [string]$OutDir = "",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$stamp = Get-Date -Format "yyyy-MM-dd"

if (-not $OutDir) {
    $OutDir = "D:\manganest-backup-$stamp"
}

$fullOut = [System.IO.Path]::GetFullPath($OutDir).TrimEnd('\', '/')
$fullRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
$sep = [System.IO.Path]::DirectorySeparatorChar
if (($fullOut + $sep).StartsWith($fullRoot + $sep, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "备份目录必须位于仓库外部：$fullOut"
}

$bundleName = "manganest-$stamp.bundle"
$bundlePath = Join-Path $fullOut $bundleName

Write-Host "== 仓库备份计划 ==" -ForegroundColor Cyan
Write-Host "  源仓库：$fullRoot"
Write-Host "  目标文件：$bundlePath"
Write-Host "  校验命令：git bundle verify `"$bundlePath`""

if ($DryRun) {
    Write-Host "[DryRun] 仅打印计划，未创建目录或 bundle 文件。" -ForegroundColor Green
    return
}

if (-not (Test-Path $fullOut)) {
    New-Item -ItemType Directory -Path $fullOut -Force | Out-Null
}

Push-Location $fullRoot
try {
    & git bundle create $bundlePath --all
    if ($LASTEXITCODE -ne 0) { throw "git bundle create 失败（exit=$LASTEXITCODE）" }

    & git bundle verify $bundlePath
    if ($LASTEXITCODE -ne 0) { throw "git bundle verify 失败（exit=$LASTEXITCODE）" }
} finally {
    Pop-Location
}

$sizeMB = (Get-Item $bundlePath).Length / 1MB
Write-Host ("备份并校验完成：{0}（{1:N1} MB）" -f $bundlePath, $sizeMB) -ForegroundColor Green
