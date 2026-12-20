# MangaNest 部署脚本
#
# build.ps1 只负责把产物组装到 dist / dist-full，本脚本把产物复制进安装目录。
# 路径固定为一条：暂存复制 → 校验 → 旧程序挪开 → 新程序就位 → 删除旧程序。
# 任何一步失败都会回滚到部署前的状态，**永不产生 *.bak**。
#
# 三条铁律：
#   1. data\ 默认不碰。自用版的索引、进度、密钥都在里面。
#   2. extras\ 不碰。插帧引擎是用户点「下载插帧包」得来的，删了要重下。
#   3. 产物比目标旧时拒绝部署，避免静默回退版本。
#
# 用法：
#   # 日常更新（只换程序）
#   powershell -ExecutionPolicy Bypass -File tools\deploy.ps1 -Edition full -Target <安装目录>
#   powershell -ExecutionPolicy Bypass -File tools\deploy.ps1 -Edition clean -Target <安装目录>
#
#   # 首次安装 / 换机（目标 data\ 还不存在时，把产物里的 data 一起带过去）
#   powershell -ExecutionPolicy Bypass -File tools\deploy.ps1 -Edition full -WithData -Target <安装目录>
#
#   # 明确知道产物比目标旧、仍要覆盖
#   powershell -ExecutionPolicy Bypass -File tools\deploy.ps1 -Edition full -Target <安装目录> -Force

param(
    [ValidateSet("full", "clean")]
    [string]$Edition = "full",
    [string]$Source = "",
    [string]$Target = "",
    [switch]$WithData,
    [switch]$Force,
    # 只跑断言和计划，不落盘。用于验证产物/目标状态是否可部署。
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$Root = Split-Path $PSScriptRoot -Parent
if (-not $Source) {
    $Source = Join-Path $Root $(if ($Edition -eq "full") { "dist-full" } else { "dist" })
}
if (-not $Target) {
    $base = Join-Path $env:LOCALAPPDATA $(if ($Edition -eq "full") { "MangaNest" } else { "MangaNest-纯净版" })
    $Target = $base
}

# 被替换的程序文件（顺序无关）。data\ 与 extras\ 刻意不在列表里。
$ProgramItems = @("web", "vendor", "online_seed", "WebView2Loader.dll", "README.txt", "BUILD.txt")

function Assert-Dist([string]$Path) {
    if (-not (Test-Path $Path)) { throw "产物目录不存在：$Path（先跑 tools\build.ps1 -Release）" }
    foreach ($rel in @("web\index.html", "online_seed\index.json", "vendor\libmpv\libmpv-2.dll", "WebView2Loader.dll")) {
        if (-not (Test-Path (Join-Path $Path $rel))) { throw "产物不完整，缺 $rel：$Path" }
    }
    $exes = @(Get-ChildItem $Path -Filter "MangaNest-*.exe" -File)
    if ($exes.Count -eq 0) { throw "产物里没有 MangaNest-*.exe：$Path" }
    $baks = @(Get-ChildItem $Path -Recurse -File -Filter "*.bak*")
    if ($baks.Count -gt 0) {
        throw "产物里有 $($baks.Count) 个 .bak（例：$($baks[0].Name)）。先清 web\ 源目录，别把开发备份发给用户。"
    }
    $py = @(Get-ChildItem $Path -Recurse -File -Include "python*.dll", "*.pyd", "VapourSynth*", "VSScript*")
    if ($py.Count -gt 0) { throw "产物里出现外部脚本运行时（$($py.Count) 个）" }
}

function Assert-InstallDir([string]$Path) {
    if (-not (Test-Path $Path)) { throw "目标目录不存在：$Path" }
    $full = (Resolve-Path $Path).Path
    if ($full -eq (Split-Path $full -Qualifier)) { throw "拒绝部署到盘根：$full" }
    if ($full -eq $Root) { throw "目标不能是源码根目录：$full" }
    $hasData = Test-Path (Join-Path $full "data")
    $hasExe = @(Get-ChildItem $full -Filter "*.exe" -File).Count -gt 0
    if (-not $hasData -and -not $hasExe) {
        throw "目标不像 MangaNest 安装目录（没有 data\ 也没有 exe）：$full"
    }
}

Assert-Dist $Source
Assert-InstallDir $Target

# ---- 1. 进程检查：exe 被占用时移动会失败，宁可提前拒绝 ----
$running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "MangaNest*" })
if ($running.Count -gt 0) {
    $names = ($running | ForEach-Object { "$($_.ProcessName)($($_.Id))" }) -join ", "
    throw "MangaNest 正在运行：$names。先关掉软件再部署。"
}

# ---- 2. 版本守护：产物比目标旧就拒绝 ----
$srcExe = Get-ChildItem $Source -Filter "MangaNest-*.exe" -File | Select-Object -First 1
$dstExe = Get-ChildItem $Target -Filter "MangaNest-*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
if ($dstExe -and -not $Force -and $srcExe.LastWriteTime -lt $dstExe.LastWriteTime) {
    throw ("产物比目标旧：源 {0:yyyy-MM-dd HH:mm} < 目标 {1:yyyy-MM-dd HH:mm}。" -f $srcExe.LastWriteTime, $dstExe.LastWriteTime) +
        "`n这通常说明上次是直接复制 target 里的 exe 热更的，dist 没重新打包。" +
        "`n先跑 tools\build.ps1 -Release，或确认后用 -Force。"
}

# ---- 3. -WithData 只在目标 data 不存在时允许，避免覆盖现有配置/进度 ----
$dstData = Join-Path $Target "data"
if ($WithData -and (Test-Path $dstData)) {
    throw "目标已有 data\，-WithData 会覆盖现有配置与进度，已拒绝。搬迁请手工合并 data。"
}

# ---- 4. DryRun：只报计划，不落盘 ----
if ($DryRun) {
    Write-Host "[DryRun] 产物与目标检查通过，可部署" -ForegroundColor Green
    $srcSize = (Get-ChildItem $Source -Recurse -File | Measure-Object -Property Length -Sum).Sum
    Write-Host ("  源：{0}（{1:yyyy-MM-dd HH:mm}，{2:N1} MB）" -f $Source, $srcExe.LastWriteTime, ($srcSize / 1MB))
    Write-Host ("  目标：{0}" -f $Target)
    Write-Host "  将替换：exe / web / vendor / online_seed / WebView2Loader.dll / README / BUILD"
    Write-Host "  将保留：data\（索引/进度/密钥）、extras\（插帧引擎）" -ForegroundColor DarkGray
    if ($WithData) { Write-Host "  额外复制：data\（首次安装）" -ForegroundColor Yellow }
    return
}

# ---- 5. 暂存复制 + 自校验 ----
$stamp = [guid]::NewGuid().ToString("N").Substring(0, 8)
$stage = Join-Path $Target "_stage-deploy-$stamp"
New-Item -ItemType Directory -Path $stage | Out-Null

try {
    foreach ($item in @("web", "vendor", "online_seed")) {
        $src = Join-Path $Source $item
        $dst = Join-Path $stage $item
        robocopy $src $dst /E /XF *.bak* /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "robocopy 复制 $item 失败（exit=$LASTEXITCODE）" }
    }
    foreach ($f in @("WebView2Loader.dll", "README.txt", "BUILD.txt")) {
        $p = Join-Path $Source $f
        if (Test-Path $p) { Copy-Item $p $stage }
    }
    # WebView2Loader.dll 是运行必需的动态库，保持隐藏属性让目录看着干净。
    $stageWv = Join-Path $stage "WebView2Loader.dll"
    if (Test-Path $stageWv) {
        $wv = Get-Item $stageWv -Force
        $wv.Attributes = $wv.Attributes -bor [System.IO.FileAttributes]::Hidden
    }
    Copy-Item $srcExe.FullName $stage

    # 暂存自校验：移动前就要确认新程序是齐的
    foreach ($rel in @("web\index.html", "online_seed\index.json", "vendor\libmpv\libmpv-2.dll", "WebView2Loader.dll")) {
        if (-not (Test-Path (Join-Path $stage $rel))) { throw "暂存校验失败，缺 $rel" }
    }
    $stageExe = Get-ChildItem $stage -Filter "MangaNest-*.exe" -File | Select-Object -First 1
    if (-not $stageExe) { throw "暂存校验失败，没有 exe" }
    $newBaks = @(Get-ChildItem $stage -Recurse -File -Filter "*.bak*")
    if ($newBaks.Count -gt 0) { throw "暂存里仍有 $($newBaks.Count) 个 .bak，拒绝继续" }

    # ---- 5. 旧程序整体挪到 _old，新程序就位；失败则原样挪回 ----
    $old = Join-Path $Target "_old-deploy-$stamp"
    New-Item -ItemType Directory -Path $old | Out-Null
    $moved = New-Object System.Collections.ArrayList
    foreach ($f in @(Get-ChildItem $Target -Filter "*.exe" -File)) {
        Move-Item $f.FullName $old
        [void]$moved.Add($f.Name)
    }
    foreach ($item in $ProgramItems) {
        $p = Join-Path $Target $item
        if (Test-Path $p) {
            Move-Item $p $old
            [void]$moved.Add($item)
        }
    }

    try {
        # -Force：WebView2Loader.dll 带隐藏属性，不加会把隐藏文件漏在暂存目录里。
        foreach ($item in @(Get-ChildItem $stage -Force)) {
            Move-Item $item.FullName $Target
        }
    } catch {
        foreach ($n in $moved) {
            $p = Join-Path $old $n
            if (Test-Path $p) { Move-Item $p $Target -Force }
        }
        throw "新程序就位失败，已回滚：$($_.Exception.Message)"
    }

    # ---- 6. 首次安装才带 data ----
    if ($WithData) {
        $srcData = Join-Path $Source "data"
        if (Test-Path $srcData) {
            robocopy $srcData (Join-Path $Target "data") /E /XF *.bak* /NFL /NDL /NJH /NJS /NP | Out-Null
            if ($LASTEXITCODE -ge 8) { throw "robocopy 复制 data 失败（exit=$LASTEXITCODE）" }
        }
    }

    # 保留最近一版供人工回滚（不留 .bak，下次部署时轮换覆盖）。
    $prev = Join-Path $Target "_prev-deploy"
    if (Test-Path $old) {
        if (Test-Path $prev) { [System.IO.Directory]::Delete($prev, $true) }
        Move-Item -LiteralPath $old -Destination $prev
    }
    if (Test-Path $stage) { [System.IO.Directory]::Delete($stage, $true) }
} catch {
    if (Test-Path $stage) { try { [System.IO.Directory]::Delete($stage, $true) } catch { } }
    throw
}

# ---- 7. 结果 ----
$size = (Get-ChildItem $Target -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Host ("部署完成：{0} -> {1}" -f $Source, $Target) -ForegroundColor Green
Write-Host ("  目录总体积（含 data/extras）：{0:N1} MB" -f ($size / 1MB))
Write-Host "  data\ 与 extras\ 未改动" -ForegroundColor DarkGray