# 打包插帧包（ncnn / OpenVINO / Rust 三后端）
#
# 产出：
#   <OutDir>\enhance-<Version>.zip        ncnn 基础包（所有机器必装）
#   <OutDir>\enhance-<Version>-ov.zip     Intel OpenVINO 增量包（仅 0x8086）
#   <OutDir>\enhance-<Version>-rs.zip     Intel Rust / DML 轻量包（可选，仅 0x8086）
#   <OutDir>\enhance.json                 清单：版本 / 总大小 / 每文件 SHA256 / backends
#
# 清单格式（下载器按这个校验，别改字段名）：
# {
# "version": "",
#   "totalBytes": 123,
#   "files": [ { "path": "mh_rife_ncnn.dll", "size": 23679545, "sha256": "..." } ],
#   "backends": [
# { "id": "ncnn", "vendorIds": [], "zip": "enhance-.zip",
#       "files": ["mh_rife_ncnn.dll", "models/rife-v4.6/flownet.param", ...] },
# { "id": "ov", "vendorIds": [32902], "zip": "enhance--ov.zip",
#       "files": ["mh_rife_ov.dll", "openvino.dll", ...] },
# { "id": "rs", "vendorIds": [32902], "zip": "enhance--rs.zip",
#       "files": ["mh_rife_rs.dll", "onnxruntime.dll", "models/rife-v4.6/rife-1280x720.onnx", ...] }
#   ]
# }
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\enhance_pack.ps1 `
# -EngineDir <引擎产物目录> -Version #
#   -Backend ncnn / ov / rs   只打某一个（排障用；正常发版用默认 all）
#   -Models "rife-v4.6"  只打指定模型目录

param(
    [string]$EngineDir = (Join-Path $env:TEMP "manganest-enhance-run"),
    [string]$ModelsDir = "",
    [string]$Version = "1.0.0",
    [string]$OutDir = "",
    [ValidateSet("all", "ncnn", "ov", "rs")][string]$Backend = "all",
    [string]$Models = "",
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "MangaNest\extras\enhance\current")
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
if (-not $OutDir) { $OutDir = Join-Path $Root "dist-enhance" }
if (-not $ModelsDir) { $ModelsDir = Join-Path $EngineDir "models" }

# ncnn 基础包：Vulkan + MinGW 运行库（少一个就是 0xc0000135 / 126）。
# MSVC 运行库是给 CPU 档的 mvtools 用的（VapourSynth.dll 依赖 MSVCP140），
# 基础包里必须带上，否则 CPU 插帧在没装 VC++ 运行库的机器上加载失败。
$NCNN_DLLS = @(
    "mh_rife_ncnn.dll",
    "mh_rife_mvt.dll",
    "glslang.dll",
    "SPIRV.dll",
    "libSPIRV-Tools.dll",
    "libSPIRV-Tools-opt.dll",
    "libstdc++-6.dll",
    "libgcc_s_seh-1.dll",
    "libwinpthread-1.dll",
    "vulkan-1.dll",
    "MSVCP140.dll",
    "VCRUNTIME140.dll",
    "VCRUNTIME140_1.dll"
)
# OpenVINO 增量包：只带 GPU 插件 + IR 前端 + VC 运行库
$OV_DLLS = @(
    "mh_rife_ov.dll",
    "openvino_c.dll",
    "openvino.dll",
    "openvino_intel_gpu_plugin.dll",
    "openvino_ir_frontend.dll",
    "tbb12.dll",
    "MSVCP140.dll",
    "VCRUNTIME140.dll",
    "VCRUNTIME140_1.dll"
)
# Rust / DirectML 轻量包：只带 Rust 引擎、ORT 运行时和 ONNX 模型。
# 模型与 OpenVINO IR / ncnn param 同名目录，但只取 rife-*.onnx。
$RS_DLLS = @(
    "mh_rife_rs.dll",
    "onnxruntime.dll",
    "onnxruntime_providers_shared.dll"
)

function New-Stage([string]$name) {
    $p = Join-Path $env:TEMP ("enhance-stage-" + $name + "-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $p -Force | Out-Null
    return $p
}

function Copy-Dlls([string]$stage, [string[]]$dlls) {
    $missing = @()
    foreach ($dll in $dlls) {
        $src = Join-Path $EngineDir $dll
        if (Test-Path $src) {
            Copy-Item $src $stage -Force
        } else {
            $missing += $dll
        }
    }
    if ($missing.Count -gt 0) {
        throw ("引擎目录缺少运行时 DLL： " + ($missing -join ", ") + "（在 $EngineDir）")
    }
}

function Get-ModelDirs {
    $want = if ($Models) { $Models.Split(",") | ForEach-Object { $_.Trim() } } else { $null }
    $dirs = @()
    foreach ($d in (Get-ChildItem $ModelsDir -Directory | Sort-Object Name)) {
        if ($want -and ($want -notcontains $d.Name)) { continue }
        $dirs += $d
    }
    if ($dirs.Count -eq 0) { throw "没有选中任何模型（$ModelsDir）" }
    return $dirs
}

function Copy-NcnnModels([string]$stage) {
    $modelRoot = Join-Path $stage "models"
    New-Item -ItemType Directory -Path $modelRoot -Force | Out-Null
    foreach ($d in (Get-ModelDirs)) {
        $dst = Join-Path $modelRoot $d.Name
        New-Item -ItemType Directory -Path $dst -Force | Out-Null
        foreach ($n in @("flownet.param", "flownet.bin")) {
            $src = Join-Path $d.FullName $n
            if (Test-Path $src) { Copy-Item $src $dst -Force }
        }
        if (-not (Test-Path (Join-Path $dst "flownet.param"))) {
            throw ("模型 " + $d.Name + " 缺 flownet.param")
        }
    }
}

function Copy-OvModels([string]$stage) {
    $modelRoot = Join-Path $stage "models"
    New-Item -ItemType Directory -Path $modelRoot -Force | Out-Null
    foreach ($d in (Get-ModelDirs)) {
        $dst = Join-Path $modelRoot $d.Name
        New-Item -ItemType Directory -Path $dst -Force | Out-Null
        $found = 0
        foreach ($f in (Get-ChildItem $d.FullName -File -Filter "rife-*.xml")) {
            $bin = [System.IO.Path]::ChangeExtension($f.FullName, ".bin")
            if (-not (Test-Path $bin)) { throw ("IR 缺权重：" + $f.FullName) }
            Copy-Item $f.FullName $dst -Force
            Copy-Item $bin $dst -Force
            $found++
        }
        if ($found -eq 0) { throw ("模型 " + $d.Name + " 没有任何 rife-<w>x<h>.xml（OpenVINO IR）") }
    }
}

function Copy-RsModels([string]$stage) {
    $modelRoot = Join-Path $stage "models"
    New-Item -ItemType Directory -Path $modelRoot -Force | Out-Null
    foreach ($d in (Get-ModelDirs)) {
        $dst = Join-Path $modelRoot $d.Name
        New-Item -ItemType Directory -Path $dst -Force | Out-Null
        $found = 0
        foreach ($f in (Get-ChildItem $d.FullName -File -Filter "rife-*.onnx")) {
            Copy-Item $f.FullName $dst -Force
            $found++
        }
        if ($found -eq 0) { throw ("模型 " + $d.Name + " 没有任何 rife-<w>x<h>.onnx（Rust 引擎模型）") }
    }
}

function Get-RelFiles([string]$stage) {
    $base = (Get-Item -LiteralPath $stage).FullName.TrimEnd("\")
    $out = @()
    Get-ChildItem $stage -Recurse -File | Sort-Object FullName | ForEach-Object {
        $out += $_.FullName.Substring($base.Length + 1).Replace("\", "/")
    }
    return $out
}

# 许可与第三方声明：每个插帧包都带（含 GPL-2.0 的 mvtools / LGPL 的 VapourSynth / Apache 的 OpenVINO 等）。
function Copy-Notices([string]$stage) {
    $dst = Join-Path $stage "LICENSES"
    New-Item -ItemType Directory -Path $dst -Force | Out-Null
    $srcLic = Join-Path $Root "LICENSES"
    if (Test-Path $srcLic) { Copy-Item (Join-Path $srcLic "*") $dst -Force }
    foreach ($nf in @("LICENSE", "THIRD_PARTY_NOTICES.md")) {
        $srcN = Join-Path $Root $nf
        if (Test-Path $srcN) { Copy-Item $srcN (Join-Path $stage $nf) -Force }
    }
}

function New-Zip([string]$stage, [string]$zipPath) {
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $stage, $zipPath,
        [System.IO.Compression.CompressionLevel]::Optimal, $false)
}

# CPU 档的 mvtools 运行时（插件基础包的一部分）：
#   mh_rife_mvt.dll + mvt\{VapourSynth.dll, portable.vs, vapoursynth64\plugins\{libmvtools,libfftw3f-3,vcomp140}}
# 只带 C 核，直接走 VapourSynth C API。
function Copy-MvtPack([string]$stage) {
    $dll = Join-Path $EngineDir "mh_rife_mvt.dll"
    $src = Join-Path $EngineDir "mvt"
    if (-not (Test-Path $dll)) { throw ("缺 mh_rife_mvt.dll（在 $EngineDir）") }
    if (-not (Test-Path (Join-Path $src "VapourSynth.dll"))) { throw ("缺 mvt\VapourSynth.dll（在 $src）") }
    if (-not (Test-Path (Join-Path $src "vapoursynth64\plugins\libmvtools.dll"))) {
        throw ("缺 mvt\vapoursynth64\plugins\libmvtools.dll（在 $src）")
    }
    Copy-Item $dll $stage -Force
    $dst = Join-Path $stage "mvt"
    New-Item -ItemType Directory -Path $dst -Force | Out-Null
    Copy-Item (Join-Path $src "*") $dst -Recurse -Force
    # VapourSynth.dll 加载时按 mvt\ 搜依赖；MSVC 运行库只在引擎根目录，
    # 不一起放进来会报 126（找不到指定模块）。
    foreach ($f in @("MSVCP140.dll", "VCRUNTIME140.dll", "VCRUNTIME140_1.dll")) {
        $p = Join-Path $EngineDir $f
        if (-not (Test-Path $p)) { throw ("缺 $f（在 $EngineDir）") }
        Copy-Item $p $dst -Force
    }
}

Write-Host "== 收集文件 ==" -ForegroundColor Cyan
# 母版与安装目录一致性：历史上出现过打包源比实装旧，用户装到旧引擎。
# 只警告不阻塞（排障时可能只打一部分后端），以 $EngineDir 为准。
function Compare-Engine([string]$master, [string]$installed) {
    if (-not (Test-Path $installed)) {
        Write-Warning "安装目录不存在，跳过一致性校验：$installed"
        return
    }
    $diff = @()
    foreach ($n in @("mh_rife_ncnn.dll", "mh_rife_mvt.dll", "mh_rife_ov.dll", "mh_rife_rs.dll", "onnxruntime.dll")) {
        $pa = Join-Path $master $n
        $pb = Join-Path $installed $n
        if (-not (Test-Path $pa)) { continue }
        if (-not (Test-Path $pb)) { $diff += "$n（安装目录缺）"; continue }
        if ((Get-FileHash $pa -Algorithm SHA256).Hash -ne (Get-FileHash $pb -Algorithm SHA256).Hash) { $diff += $n }
    }
    if ($diff.Count -gt 0) {
        Write-Warning ("母版与安装目录不一致（以 $master 为准）：" + ($diff -join ", "))
    } else {
        Write-Host "  母版与安装目录一致" -ForegroundColor Green
    }
}
Compare-Engine $EngineDir $InstallDir
$stageNcnn = $null
$stageOv = $null
$stageRs = $null
if ($Backend -eq "all" -or $Backend -eq "ncnn") {
    $stageNcnn = New-Stage "ncnn"
    Copy-Dlls $stageNcnn $NCNN_DLLS
    Copy-NcnnModels $stageNcnn
    Copy-MvtPack $stageNcnn
    Copy-Notices $stageNcnn
    Write-Host ("  ncnn：" + $stageNcnn)
}
if ($Backend -eq "all" -or $Backend -eq "ov") {
    $stageOv = New-Stage "ov"
    Copy-Dlls $stageOv $OV_DLLS
    Copy-OvModels $stageOv
    Copy-Notices $stageOv
    Write-Host ("  ov：" + $stageOv)
}
if ($Backend -eq "all" -or $Backend -eq "rs") {
    $stageRs = New-Stage "rs"
    Copy-Dlls $stageRs $RS_DLLS
    Copy-RsModels $stageRs
    Copy-Notices $stageRs
    Write-Host ("  rs：" + $stageRs)
}

# 清单：先把各后端的文件都算出来（同一文件不会同时属于多个后端）
Write-Host "== 算 SHA256 ==" -ForegroundColor Cyan
$all = @{}
function Add-StageFiles([string]$stage) {
    $base = (Get-Item -LiteralPath $stage).FullName.TrimEnd("\")
    Get-ChildItem $stage -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($base.Length + 1).Replace("\", "/")
        $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
        $all[$rel] = [ordered]@{ path = $rel; size = $_.Length; sha256 = $hash }
        Write-Host ("  {0,-52} {1,10:N0}  {2}" -f $rel, $_.Length, $hash.Substring(0, 12))
    }
}
if ($stageNcnn) { Add-StageFiles $stageNcnn }
if ($stageOv) { Add-StageFiles $stageOv }
if ($stageRs) { Add-StageFiles $stageRs }

$files = @($all.Values | Sort-Object { $_.path })
$backends = @()
if ($stageNcnn) {
    $backends += [ordered]@{
        id        = "ncnn"
        vendorIds = @()
        zip       = "enhance-$Version.zip"
        files     = @(Get-RelFiles $stageNcnn)
    }
}
if ($stageOv) {
    $backends += [ordered]@{
        id        = "ov"
        vendorIds = @(32902)
        zip       = "enhance-$Version-ov.zip"
        files     = @(Get-RelFiles $stageOv)
    }
}
if ($stageRs) {
    $backends += [ordered]@{
        id        = "rs"
        vendorIds = @(32902)
        zip       = "enhance-$Version-rs.zip"
        files     = @(Get-RelFiles $stageRs)
    }
}

# 压包
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
Write-Host "== 压缩 ==" -ForegroundColor Cyan
if ($stageNcnn) {
    $zip = Join-Path $OutDir "enhance-$Version.zip"
    New-Zip $stageNcnn $zip
    Write-Host ("  {0}（{1:N1} MB）" -f $zip, ((Get-Item $zip).Length / 1MB))
}
if ($stageOv) {
    $zip = Join-Path $OutDir "enhance-$Version-ov.zip"
    New-Zip $stageOv $zip
    Write-Host ("  {0}（{1:N1} MB）" -f $zip, ((Get-Item $zip).Length / 1MB))
}
if ($stageRs) {
    $zip = Join-Path $OutDir "enhance-$Version-rs.zip"
    New-Zip $stageRs $zip
    Write-Host ("  {0}（{1:N1} MB）" -f $zip, ((Get-Item $zip).Length / 1MB))
}

# 清单（⚠ 无 BOM：Rust 侧 serde_json 遇 BOM 直接失败）
$manifest = [ordered]@{
    version    = $Version
    totalBytes = [int64](($files | ForEach-Object { [int64]$_.size } | Measure-Object -Sum).Sum)
    files      = $files
    backends   = $backends
}
$jsonPath = Join-Path $OutDir "enhance.json"
$json = $manifest | ConvertTo-Json -Depth 8
[System.IO.File]::WriteAllText($jsonPath, $json, (New-Object System.Text.UTF8Encoding $false))
Write-Host "  清单：$jsonPath" -ForegroundColor Green

if ($stageNcnn) { Remove-Item $stageNcnn -Recurse -Force }
if ($stageOv) { Remove-Item $stageOv -Recurse -Force }
if ($stageRs) { Remove-Item $stageRs -Recurse -Force }
