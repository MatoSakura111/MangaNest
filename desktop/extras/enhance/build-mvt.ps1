# 构建 MVTools 后端（mh_rife_mvt.dll）
#
# 与 mh_rife.h 同一个 C ABI；内部用 VapourSynth C API + mvtools 插件，
# 不依赖 Python。VapourSynth 头文件是外部 SDK，不进 git。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File desktop\extras\enhance\build-mvt.ps1
#   powershell -ExecutionPolicy Bypass -File desktop\extras\enhance\build-mvt.ps1 `
#       -Out <输出目录>\mh_rife_mvt.dll -VsHeaders <VapourSynth头文件目录>
param(
    [string]$Out = "",
    [string]$VsHeaders = "",
    [string]$Cxx = "g++.exe"
)

$ErrorActionPreference = "Stop"
$buildRoot = if ($env:MANGANEST_BUILD_DIR) { $env:MANGANEST_BUILD_DIR } else { Join-Path $env:TEMP "manganest-build" }
if (-not $Out) { $Out = Join-Path $buildRoot "enhance-run\mh_rife_mvt.dll" }
if (-not $VsHeaders) { $VsHeaders = Join-Path $buildRoot "vs-headers\include" }
$src = Join-Path $PSScriptRoot "src\mh_rife_mvt.cpp"
$inc = Join-Path $PSScriptRoot "src"

if (-not (Test-Path (Join-Path $VsHeaders "VapourSynth4.h"))) {
    throw "找不到 VapourSynth4.h：$VsHeaders"
}
if (-not (Test-Path $src)) {
    throw "找不到源码：$src"
}

$gargs = @(
    "-shared", "-O2", "-std=c++17",
    "-I", $inc, "-I", $VsHeaders,
    $src, "-o", $Out,
    "-static-libgcc", "-static-libstdc++", "-Wl,--export-all-symbols"
)
& $Cxx @gargs
if ($LASTEXITCODE -ne 0) { throw "编译失败（exit=$LASTEXITCODE）" }

Write-Host "已生成：$Out" -ForegroundColor Green