# MangaNest 安装包构建脚本（面向最终用户）
#
# 为什么单独一个脚本、不并进 build.ps1：
#   build.ps1 产出的是**便携目录**（自用版/纯净版两套 zip 交付）；安装器是另一条
#   交付路径：只装程序、不带 data、卸载默认保留用户数据。两件事混在一个脚本里，
#   以后改任何一边都会担心碰坏另一边。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\bundle_installer.ps1
#   powershell -ExecutionPolicy Bypass -File tools\bundle_installer.ps1 -SkipBuild
#
# 前置：
#   · desktop\vendor\libmpv\libmpv-2.dll 与依赖 DLL（36 个）必须在；
#   · NSIS 3.13 由 tauri-cli 自动下载到 %LOCALAPPDATA%\tauri\NSIS-3.13；
#   · GNU 工具链下 cargo 需要 PATH 里有 MinGW-w64（x86_64-w64-mingw32-gcc.exe）。

param(
    # 复用现有 release 产物（改前端时用，省一次 3 分钟链接）。
    [switch]$SkipBuild,
    # 只组装、不压安装包（排查载荷用）。
    [switch]$NoBundle,
    # 代码签名证书指纹（没有证书就留空）。
    [string]$CertificateThumbprint = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$Desktop = Join-Path $Root "desktop"
$Tauri = Join-Path $Desktop "src-tauri"

# MinGW 必须在 PATH 前面：Tauri 的 build.rs 要 windres，
# 而 PATH 里 Git 自带的 link.exe 是 coreutils 的 link 命令。
$mingwCmd = Get-Command "x86_64-w64-mingw32-gcc.exe" -ErrorAction SilentlyContinue
if (-not $mingwCmd) {
    throw "PATH 里找不到 x86_64-w64-mingw32-gcc.exe，请先安装 MinGW-w64 并加入 PATH"
}
$env:PATH = "$(Split-Path $mingwCmd.Source);$env:PATH"
$env:CI = "true"

Write-Host "== 1. 版本号一致性 ==" -ForegroundColor Cyan
$cargoToml = Get-Content (Join-Path $Desktop "Cargo.toml") -Raw
if ($cargoToml -notmatch '(?s)\[workspace\.package\].*?version\s*=\s*"([^"]+)"') {
    throw "读不到 desktop/Cargo.toml 的 [workspace.package] version"
}
$AppVer = $Matches[1]
# PowerShell 5.1 的 Get-Content 默认按 ANSI(GBK) 读，UTF-8 中文会变成乱码、
# ConvertFrom-Json 直接报 "Invalid object passed in"。必须显式指定编码。
$tauriCfg = Get-Content (Join-Path $Tauri "tauri.conf.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$tauriVer = $tauriCfg.version
if ($tauriVer -ne $AppVer) {
    throw "版本不一致：desktop/Cargo.toml=$AppVer，tauri.conf.json=$tauriVer"
}
$coreJs = Get-Content (Join-Path $Desktop "web\core.js") -Raw -Encoding UTF8
if ($coreJs -notmatch "var APP_VER = '([^']+)'") { throw "core.js 里找不到 APP_VER" }
if ($Matches[1] -ne $AppVer) {
    throw "版本不一致：Cargo.toml=$AppVer，core.js APP_VER=$($Matches[1])"
}
Write-Host "  $AppVer"

Write-Host "== 2. 载荷前置检查 ==" -ForegroundColor Cyan
$libmpv = Join-Path $Desktop "vendor\libmpv"
if (-not (Test-Path (Join-Path $libmpv "libmpv-2.dll"))) {
    throw "缺 libmpv-2.dll（$libmpv）。先跑 tools/build-libmpv-lgpl.sh，或从安装目录复制。"
}
$dllCount = @(Get-ChildItem $libmpv -Filter *.dll).Count
if ($dllCount -lt 30) { throw "libmpv 依赖只有 $dllCount 个 DLL（应 >= 30）" }
$anime4k = Join-Path $Desktop "vendor\anime4k"
if (-not (Test-Path (Join-Path $anime4k "Anime4K_Clamp_Highlights.glsl"))) {
    throw "缺 vendor\anime4k（超分 shader 是安装源，必须随包）"
}
Write-Host "  libmpv $dllCount dll + anime4k"

Write-Host "== 3. 编译 ==" -ForegroundColor Cyan
if ($SkipBuild) {
    Write-Host "  -SkipBuild：复用现有 release 产物" -ForegroundColor Yellow
} else {
    Push-Location $Desktop
    try {
        cargo build --release -p manganest
        if ($LASTEXITCODE -ne 0) { throw "cargo build 失败" }
    } finally { Pop-Location }
}

# 载荷直接复用 build.ps1 的纯净版产物，而不是把 desktop/web 原样塞进安装包。
# 理由：build.ps1 已经把 web 优化过（style.css 的 @import 展平成单文件、
# 预烤 Bangumi 榜单与弹幕），并且排除了 *.bak 与外部脚本运行时。
# 安装版与便携版必须是同一份载荷，否则以后修一边漏一边。
#
# ⚠ 只取 dist 里的 web 与 vendor，**绝不取 data** —— 纯净版 dist\data 里
#    可能含连接配置与密钥，安装包不能带。
Write-Host "== 3b. 组装载荷（复用 build.ps1 -Clean） ==" -ForegroundColor Cyan
$DistClean = Join-Path $Root "dist"
& powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "build.ps1") -Release -Clean -SkipBuild
if ($LASTEXITCODE -ne 0) { throw "build.ps1 -Clean 失败" }
if (-not (Test-Path (Join-Path $DistClean "web\index.html"))) {
    throw "build.ps1 没有产出 dist\web（$DistClean）"
}

# `web\prebaked` 只带**数据**，不带封面与弹幕（两者都有远程来源）：
#   · `bgm-shelf.json` / `bgm-season.json`（共 94KB）必须随包 —— 它们是推荐番 /
#     经典老番 / 评分排行的**唯一数据源**，缺了三个区块直接空白；
#   · `tags/`（12.6MB）是标签页预烤结果，本地读盘 0ms；
#   · `covers/`（255MB）与 `danmaku/`（69MB）**不带**：封面缺本地文件时
#     `anime_covers/part_d.rs` 会跳转到 https://manganest-web.pages.dev 的同一张图
#     （WEB_PREBAKED_ORIGIN），弹幕未命中则走原有联网流程。为了 324MB 的静态
#     缓存把安装包从 22MB 撑到 292MB 不划算。
#
# ⚠ 只排除这两棵子树，其余 prebaked 全带 —— 漏掉 bgm-*.json 就是「装了和没装一样」。
$Payload = Join-Path $env:TEMP ("mh-payload-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $Payload -Force | Out-Null
robocopy (Join-Path $DistClean "web") (Join-Path $Payload "web") /E /XD covers danmaku /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制 web 载荷失败（exit=$LASTEXITCODE）" }
robocopy (Join-Path $DistClean "vendor") (Join-Path $Payload "vendor") /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制 vendor 载荷失败（exit=$LASTEXITCODE）" }
robocopy (Join-Path $DistClean "online_seed") (Join-Path $Payload "online_seed") /E /XF *.bak* /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制 online_seed 载荷失败（exit=$LASTEXITCODE）" }
if (-not (Test-Path (Join-Path $Payload "online_seed\index.json"))) { throw "载荷缺 online_seed\index.json" }
$webMB = ((Get-ChildItem (Join-Path $Payload "web") -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB
Write-Host ("  载荷：web {0:N1} MB（榜单 JSON + 标签预烤，封面/弹幕走远程）+ vendor" -f $webMB)

# Tauri 的 bundle 只认 `MangaNest.exe`（tauri.conf.json 的 mainBinaryName），
# 而 cargo 产出的是 `manganest.exe`。
#
# ⚠ 只能**改名**，不能"先删再改"：Windows 文件名不区分大小写，
# `MangaNest.exe` 与 `manganest.exe` 是同一个文件，`Remove-Item` 目标名会把
# 源文件一起删掉（踩过一次，cargo 下次照样说 Finished 却不产出 exe）。
$rel = Join-Path $Desktop "target\x86_64-pc-windows-gnu\release"
$built = Get-ChildItem $rel -Filter "*.exe" -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -eq "manganest.exe" } | Select-Object -First 1
if (-not $built) { throw "找不到 release exe（$rel\manganest.exe）。先跑不带 -SkipBuild 的构建。" }
if ($built.Name -cne "MangaNest.exe") {
    Rename-Item -LiteralPath $built.FullName -NewName "MangaNest.exe"
}
$dstExe = Join-Path $rel "MangaNest.exe"
Write-Host "  exe: $dstExe"

if ($NoBundle) {
    Write-Host "-NoBundle：到此为止（载荷已就位）" -ForegroundColor Yellow
    exit 0
}

Write-Host "== 4. 打 NSIS 安装包 ==" -ForegroundColor Cyan
if ($CertificateThumbprint) {
    Write-Host "  代码签名证书：$CertificateThumbprint" -ForegroundColor Yellow
    Write-Host "  （需本机有 signtool 与私钥；没有就留空，安装包会是 NotSigned）" -ForegroundColor Yellow
}
# resources 在 tauri.conf.json 里是相对 src-tauri 的 `../web/` 等路径；
# 这里用 --config 覆盖成 dist 的绝对路径（JSON 里反斜杠必须转义）。
$esc = { param($p) $p.Replace("\", "\\") }
$overlay = @{
    bundle = @{
        resources = @{
            (& $esc (Join-Path $Payload "web")) = "web/"
            (& $esc (Join-Path $Payload "online_seed")) = "online_seed/"
            (& $esc (Join-Path $Payload "vendor\libmpv")) = "vendor/libmpv/"
            (& $esc (Join-Path $Payload "vendor\anime4k")) = "vendor/anime4k/"
        }
    }
} | ConvertTo-Json -Depth 8
$overlayPath = Join-Path $env:TEMP ("mh-bundle-overlay-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".json")
[System.IO.File]::WriteAllText($overlayPath, $overlay, (New-Object System.Text.UTF8Encoding $false))

Push-Location $Tauri
try {
    & npx --yes @tauri-apps/cli@2 bundle --bundles nsis --target x86_64-pc-windows-gnu --config $overlayPath
    if ($LASTEXITCODE -ne 0) { throw "tauri bundle 失败" }
} finally {
    Pop-Location
    if (Test-Path $overlayPath) { Remove-Item $overlayPath -Force }
}

# Tauri 的 installMode="currentUser" 会生成 RequestExecutionLevel user（asInvoker），
# 部分 Windows 环境下非管理员双击安装器会因无法写临时目录报 NSIS Error。
# 这里保留 currentUser 的安装目录（%LOCALAPPDATA%\MangaNest）与 HKCU 注册表口径，
# 仅把生成的 installer.nsi 提权为 RequestExecutionLevel admin 后重编，避免改动官方模板。
$nsiDir = Join-Path $rel "nsis\x64"
$nsiFile = Join-Path $nsiDir "installer.nsi"
if (-not (Test-Path $nsiFile)) { throw "找不到生成的 NSIS 脚本：$nsiFile" }
$nsiText = [System.IO.File]::ReadAllText($nsiFile, [System.Text.Encoding]::UTF8)
if ($nsiText -notmatch '(?m)^\s*RequestExecutionLevel\s+user\s*$') {
    throw "installer.nsi 里未找到 RequestExecutionLevel user，无法改写为 admin"
}
$nsiText = [regex]::Replace($nsiText, '(?m)^(\s*)RequestExecutionLevel\s+user\s*$', '${1}RequestExecutionLevel admin')
[System.IO.File]::WriteAllText($nsiFile, $nsiText, (New-Object System.Text.UTF8Encoding $false))

$makensis = Get-ChildItem (Join-Path $env:LOCALAPPDATA "tauri") -Filter "makensis.exe" -Recurse -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty FullName
if (-not $makensis) {
    $cmd = Get-Command "makensis.exe" -ErrorAction SilentlyContinue
    if ($cmd) { $makensis = $cmd.Source }
}
if (-not $makensis) { throw "找不到 makensis.exe（$env:LOCALAPPDATA\tauri\NSIS-* 或 PATH）" }

& $makensis /V2 $nsiFile
if ($LASTEXITCODE -ne 0) { throw "makensis 重编安装包失败（exit=$LASTEXITCODE）" }
$rebuilt = Join-Path $nsiDir "nsis-output.exe"
if (-not (Test-Path $rebuilt)) { throw "makensis 未产出 $rebuilt" }

$setupTarget = Get-ChildItem (Join-Path $rel "bundle\nsis") -Filter "*_x64-setup.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $setupTarget) { throw "找不到 tauri bundle 产出的 *_x64-setup.exe" }
Move-Item -LiteralPath $rebuilt -Destination $setupTarget.FullName -Force

Write-Host "== 5. 产物断言 ==" -ForegroundColor Cyan
$setup = Get-ChildItem (Join-Path $rel "bundle\nsis") -Filter "*_x64-setup.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $setup) { throw "没有找到安装包（target\...\bundle\nsis\*_x64-setup.exe）" }
if ($setup.Name -notmatch [regex]::Escape($AppVer)) {
    throw "安装包版本与源码不一致：$($setup.Name) 不含 $AppVer"
}
$setupBytes = [System.IO.File]::ReadAllBytes($setup.FullName)
$setupAscii = [System.Text.Encoding]::ASCII.GetString($setupBytes)
if ($setupAscii -notmatch 'level="requireAdministrator"') {
    throw "安装包清单未包含 requireAdministrator：$($setup.Name)"
}
$sizeMB = $setup.Length / 1MB
# LZMA 对 47MB 的 libmpv DLL 压得很狠，安装包只有 ~22MB；
# 光看压缩体积判断不了载荷是否进包（少了整个 vendor 也还在 20MB 以上）。
# 所以这里**真装一遍**数文件，装完立刻卸掉。
if ($sizeMB -lt 15 -or $sizeMB -gt 120) {
    throw ("安装包 {0:N1} MB 不在 15~120 MB 区间，明显不对" -f $sizeMB)
}
Write-Host ("  {0}（压缩 {1:N1} MB）" -f $setup.Name, $sizeMB) -ForegroundColor Green

Write-Host "== 5b. 载荷实测（静默装到 tmp 再卸） ==" -ForegroundColor Cyan
$probe = Join-Path $env:TEMP ("mh-payload-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
try {
    Start-Process -FilePath $setup.FullName -ArgumentList "/S", ("/D=" + $probe) -Wait | Out-Null
    if (-not (Test-Path (Join-Path $probe "MangaNest.exe"))) { throw "装完没有 MangaNest.exe" }
    $files = @(Get-ChildItem $probe -Recurse -File)
    $unpacked = ($files | Measure-Object Length -Sum).Sum / 1MB
    $dlls = @(Get-ChildItem (Join-Path $probe "vendor\libmpv") -Filter *.dll -ErrorAction SilentlyContinue).Count
    $web = @(Get-ChildItem (Join-Path $probe "web") -Recurse -File -ErrorAction SilentlyContinue).Count
    $a4k = @(Get-ChildItem (Join-Path $probe "vendor\anime4k") -File -ErrorAction SilentlyContinue).Count
    Write-Host ("  展开 {0:N1} MB / {1} 文件（libmpv {2} dll，web {3}，anime4k {4}）" -f $unpacked, $files.Count, $dlls, $web, $a4k)
    if ($unpacked -lt 70) { throw ("展开只有 {0:N1} MB，载荷没进包" -f $unpacked) }
    if ($dlls -lt 30) { throw "libmpv 依赖只有 $dlls 个 DLL（应 >= 30）" }
    if (-not (Test-Path (Join-Path $probe "web\index.html"))) { throw "包里没有 web\index.html" }
    if (-not (Test-Path (Join-Path $probe "online_seed\index.json"))) { throw "包里没有 online_seed\index.json" }
    if ($a4k -lt 5) { throw "包里没有 anime4k shader（$a4k 个）" }
    if (-not (Test-Path (Join-Path $probe "uninstall.exe"))) { throw "包里没有 uninstall.exe" }
    # 首屏三个榜单区块的数据源与封面：缺了就是「装了和没装一样」。
    foreach ($pre in @("web\prebaked\bgm-shelf.json", "web\prebaked\bgm-season.json")) {
        if (-not (Test-Path (Join-Path $probe $pre))) { throw "包里缺 $pre（首屏榜单会是空的）" }
    }
    $cov = @(Get-ChildItem (Join-Path $probe "web\prebaked\covers") -Recurse -File -ErrorAction SilentlyContinue).Count
    if ($cov -gt 0) { throw "包里带了 $cov 张预烤封面（255MB）；封面应走远程，见脚本 3b 注释" }
    $tagN = @(Get-ChildItem (Join-Path $probe "web\prebaked\tags") -File -ErrorAction SilentlyContinue).Count
    if ($tagN -lt 10) { throw "包里预烤标签只有 $tagN 个" }
    # 安装器不许把开发备份或外部运行时带进用户机器。
    $bad = @(Get-ChildItem $probe -Recurse -File -Include "*.bak*", "python*.dll", "*.pyd", "VapourSynth*" -ErrorAction SilentlyContinue)
    if ($bad.Count) { throw ("包里混进了不该有的文件：" + (($bad | Select-Object -First 3 | ForEach-Object { $_.Name }) -join ", ")) }
    Write-Host "  载荷完整" -ForegroundColor Green
} finally {
    $un = Join-Path $probe "uninstall.exe"
    if (Test-Path $un) { Start-Process -FilePath $un -ArgumentList "/S", "/DELETEAPPDATA" -Wait | Out-Null; Start-Sleep -Seconds 2 }
    if (Test-Path $probe) { [System.IO.Directory]::Delete($probe, $true) }
}

$sha = (Get-FileHash $setup.FullName -Algorithm SHA256).Hash
Write-Host "  SHA256 $sha"

# 签名状态如实报：没有证书就是 NotSigned，不假装已签名。
$sig = Get-AuthenticodeSignature $setup.FullName
Write-Host "  Authenticode: $($sig.Status)" -ForegroundColor $(if ($sig.Status -eq "Valid") { "Green" } else { "Yellow" })

if (Test-Path $Payload) { [System.IO.Directory]::Delete($Payload, $true) }

Write-Host ""
Write-Host "完成。双击安装：" -ForegroundColor Green
Write-Host "  $($setup.FullName)"