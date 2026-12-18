# 构建 Rust 插帧引擎（mh_rife_rs.dll）
#
# 与 mh_rife.h 同一个 C ABI；滤镜按 <engine-dir>/mh_rife_rs.dll 加载。
# 只依赖 Rust 工具链（x86_64-pc-windows-gnu），不引入 MSVC / OpenVINO 运行时。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File desktop\extras\enhance\build-rs.ps1
#   powershell -ExecutionPolicy Bypass -File desktop\extras\enhance\build-rs.ps1 `
#       -Out <输出目录>\mh_rife_rs.dll

param(
    [string]$Out = "",
    [string]$Cargo = "cargo"
)

$ErrorActionPreference = "Stop"
$crate = Join-Path $PSScriptRoot "rs"
$mingwCmd = Get-Command "x86_64-w64-mingw32-gcc.exe" -ErrorAction SilentlyContinue
if ($mingwCmd) { $env:PATH = "$(Split-Path $mingwCmd.Source);$env:PATH" }

Push-Location $crate
try {
    & $Cargo build --release
    if ($LASTEXITCODE -ne 0) { throw "cargo build 失败（exit=$LASTEXITCODE）" }
} finally {
    Pop-Location
}

$dll = Join-Path $crate "target\x86_64-pc-windows-gnu\release\mh_rife_rs.dll"
if (-not (Test-Path $dll)) { throw "找不到产物：$dll" }

if ($Out) {
    Copy-Item $dll $Out -Force
    Write-Host "已生成：$Out" -ForegroundColor Green
} else {
    Write-Host "已生成：$dll" -ForegroundColor Green
}
