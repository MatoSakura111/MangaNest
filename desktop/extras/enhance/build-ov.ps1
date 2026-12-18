# 构建 OpenVINO 插帧引擎（mh_rife_ov.dll）
#
# 只依赖 OpenVINO 的 C API 头 + openvino_c.lib；运行期 DLL 由插帧包装配。
# 用 MinGW 编译（与项目其它 DLL 一致），不引入 MSVC 运行时依赖。
#
# 用法（Windows PowerShell 5.1）：
#   powershell -ExecutionPolicy Bypass -File desktop\extras\enhance\build-ov.ps1 `
#       -OpenVinoRoot <OpenVINO 解压目录> -Out <输出目录>\mh_rife_ov.dll

param(
    [string]$OpenVinoRoot = "",
    [string]$Out = "mh_rife_ov.dll",
    [string]$Cxx = "g++.exe"
)

$ErrorActionPreference = "Stop"
if (-not $OpenVinoRoot) {
    $buildRoot = if ($env:MANGANEST_BUILD_DIR) { $env:MANGANEST_BUILD_DIR } else { Join-Path $env:TEMP "manganest-build" }
    $OpenVinoRoot = Join-Path $buildRoot "ov-wheel\x\openvino"
}
$here = Split-Path $PSScriptRoot -Parent
$src = Join-Path $PSScriptRoot "src\mh_rife_ov.cpp"
$inc = Join-Path $OpenVinoRoot "include"
$lib = Join-Path $OpenVinoRoot "libs\openvino_c.lib"

if (-not (Test-Path (Join-Path $inc "openvino\c\openvino.h"))) {
    throw "找不到 OpenVINO C 头：$inc\openvino\c\openvino.h"
}
if (-not (Test-Path $lib)) {
    throw "找不到 openvino_c.lib：$lib"
}

& $Cxx -shared -O2 -std=c++17 -I (Join-Path $here "extras\enhance\src") -I $inc `
    $src $lib -o $Out -static-libgcc -static-libstdc++
if ($LASTEXITCODE -ne 0) { throw "编译失败（exit=$LASTEXITCODE）" }

Write-Host "已生成：$Out" -ForegroundColor Green
