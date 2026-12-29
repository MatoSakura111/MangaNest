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
    [switch]$DryRun,
    # 日常代码快更：只换 web 代码（保留 prebaked）/ online_seed / 元数据与可选 exe，不动 vendor。
    # 仍走暂存 -> 校验 -> 同卷切换 -> 失败回滚，且永不触碰 data\ 与 extras\。
    [switch]$CodeOnly,
    # 配合 -CodeOnly：只更新前端代码与资源，不替换 exe、不比较 exe 时间戳。
    [switch]$NoExe
)

$ErrorActionPreference = "Stop"
if ($NoExe -and -not $CodeOnly) { throw "-NoExe 仅可与 -CodeOnly 一起使用。" }
if ($CodeOnly -and $WithData) { throw "-CodeOnly 不支持 -WithData（首次安装请走完整部署）。" }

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

if ($CodeOnly) {
    if (-not (Test-Path (Join-Path $Source "web\index.html"))) { throw "CodeOnly 源缺少 web\index.html：$Source" }
    if (-not $NoExe -and @(Get-ChildItem $Source -Filter "MangaNest-*.exe" -File).Count -eq 0) { throw "CodeOnly 源缺少 MangaNest-*.exe（纯前端更新请加 -NoExe）：$Source" }
} else {
    Assert-Dist $Source
}
Assert-InstallDir $Target
if ($CodeOnly -and -not (Test-Path (Join-Path $Target "web\index.html"))) {
    throw "目标尚未完整安装过 web，不能走 -CodeOnly，请先做一次完整部署。"
}

# ---- 1. 进程检查：exe 被占用时移动会失败，宁可提前拒绝 ----
$running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "MangaNest*" })
if ($running.Count -gt 0) {
    $names = ($running | ForEach-Object { "$($_.ProcessName)($($_.Id))" }) -join ", "
    throw "MangaNest 正在运行：$names。先关掉软件再部署。"
}

# ---- 2. 版本守护：产物比目标旧就拒绝（CodeOnly -NoExe 不替换 exe，跳过此项） ----
$srcExe = Get-ChildItem $Source -Filter "MangaNest-*.exe" -File | Select-Object -First 1
$dstExe = Get-ChildItem $Target -Filter "MangaNest-*.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
if ($dstExe -and -not $Force -and -not ($CodeOnly -and $NoExe) -and $srcExe.LastWriteTime -lt $dstExe.LastWriteTime) {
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
    Write-Host "  源：$Source"
    Write-Host ("  目标：{0}" -f $Target)
    if ($CodeOnly) {
        Write-Host "  模式：-CodeOnly（同卷切换 web 代码并保留 prebaked，不动 vendor）"
        if ($NoExe) { Write-Host "  将保留 exe（-NoExe 纯前端更新）" }
    } else {
        Write-Host "  将替换：exe / web / vendor / online_seed / WebView2Loader.dll / README / BUILD"
    }
    Write-Host "  将保留：data\（索引/进度/密钥）、extras\（插帧引擎）" -ForegroundColor DarkGray
    if ($WithData) { Write-Host "  额外复制：data\（首次安装）" -ForegroundColor Yellow }
    return
}

function Invoke-TrackedMove([string]$From, [string]$To, $Journal) {
    $parent = Split-Path -Parent $To
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Move-Item -LiteralPath $From -Destination $To
    [void]$Journal.Add(@($From, $To))
}

# ---- 4.5 CodeOnly 快路径：prebaked 同卷改名归位零复制，vendor/data/extras 不动 ----
if ($CodeOnly) {
    $Source = (Resolve-Path $Source).Path
    $Target = (Resolve-Path $Target).Path
    $stamp = [guid]::NewGuid().ToString("N").Substring(0, 8)
    $stage = Join-Path $Target "_stage-deploy-$stamp"
    $old = Join-Path $Target "_old-deploy-$stamp"
    New-Item -ItemType Directory -Path $stage | Out-Null
    New-Item -ItemType Directory -Path $old | Out-Null
    $journal = New-Object System.Collections.ArrayList
    $swapStarted = $false
    $rollbackOk = $true

    try {
        robocopy (Join-Path $Source "web") (Join-Path $stage "web") /E /XD prebaked /XF *.bak* /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "robocopy 暂存 web 失败（exit=$LASTEXITCODE）" }
        if (Test-Path (Join-Path $Source "online_seed\index.json")) {
            robocopy (Join-Path $Source "online_seed") (Join-Path $stage "online_seed") /E /XF *.bak* /NFL /NDL /NJH /NJS /NP | Out-Null
            if ($LASTEXITCODE -ge 8) { throw "robocopy 暂存 online_seed 失败（exit=$LASTEXITCODE）" }
        }
        foreach ($f in @("README.txt", "BUILD.txt")) {
            $p = Join-Path $Source $f
            if (Test-Path $p) { Copy-Item $p $stage }
        }
        if (-not $NoExe) {
            Copy-Item $srcExe.FullName $stage
            $wv = Join-Path $Source "WebView2Loader.dll"
            if (Test-Path $wv) {
                Copy-Item $wv $stage
                $wvItem = Get-Item (Join-Path $stage "WebView2Loader.dll") -Force
                $wvItem.Attributes = $wvItem.Attributes -bor [System.IO.FileAttributes]::Hidden
            }
        }
        if (-not (Test-Path (Join-Path $stage "web\index.html"))) { throw "暂存校验失败，缺 web\index.html" }
        if (@(Get-ChildItem $stage -Recurse -File -Filter "*.bak*").Count -gt 0) { throw "暂存里仍有 .bak，拒绝继续" }
        if (-not $NoExe -and @(Get-ChildItem $stage -Filter "MangaNest-*.exe" -File).Count -eq 0) { throw "暂存里没有 exe" }

        $swapStarted = $true
        Invoke-TrackedMove (Join-Path $Target "web") (Join-Path $old "web") $journal
        Invoke-TrackedMove (Join-Path $stage "web") (Join-Path $Target "web") $journal
        $oldPrebake = Join-Path $old "web\prebaked"
        if (Test-Path -LiteralPath $oldPrebake) {
            Invoke-TrackedMove $oldPrebake (Join-Path $Target "web\prebaked") $journal
        }
        foreach ($item in @("online_seed", "README.txt", "BUILD.txt", "WebView2Loader.dll")) {
            $st = Join-Path $stage $item
            if (Test-Path -LiteralPath $st) {
                $tg = Join-Path $Target $item
                if (Test-Path -LiteralPath $tg) { Invoke-TrackedMove $tg (Join-Path $old $item) $journal }
                Invoke-TrackedMove $st $tg $journal
            }
        }
        if (-not $NoExe) {
            foreach ($e in @(Get-ChildItem $Target -Filter "MangaNest-*.exe" -File)) {
                Invoke-TrackedMove $e.FullName (Join-Path $old $e.Name) $journal
            }
            foreach ($e in @(Get-ChildItem $stage -Filter "MangaNest-*.exe" -File)) {
                Invoke-TrackedMove $e.FullName (Join-Path $Target $e.Name) $journal
            }
        }
    } catch {
        $err = $_
        if ($swapStarted) {
            for ($i = $journal.Count - 1; $i -ge 0; $i--) {
                $pair = $journal[$i]
                $srcP = $pair[0]
                $dstP = $pair[1]
                try {
                    if (Test-Path -LiteralPath $dstP) { Move-Item -LiteralPath $dstP -Destination $srcP }
                } catch {
                    $rollbackOk = $false
                    Write-Warning "回滚单项失败：$dstP -> $srcP ：$_"
                }
            }
        }
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
        if ($rollbackOk -and (Test-Path -LiteralPath $old)) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
        if (-not $rollbackOk) { throw "CodeOnly 部署失败且部分回滚未完成，请检查 $old ：$err" }
        throw "CodeOnly 部署失败，已完整回滚：$err"
    }

    $prev = Join-Path $Target "_prev-deploy"
    if (Test-Path -LiteralPath $prev) { Remove-Item -LiteralPath $prev -Recurse -Force }
    Move-Item -LiteralPath $old -Destination $prev
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }

    Write-Host ("CodeOnly 部署完成：{0} -> {1}" -f $Source, $Target) -ForegroundColor Green
    if ($NoExe) { Write-Host "  已更新 web 代码与 online_seed；exe 未替换" } else { Write-Host "  已更新 web 代码、online_seed 与 exe" }
    Write-Host "  web\prebaked、vendor、data、extras 均未改动；旧代码（不含 prebaked）在 _prev-deploy" -ForegroundColor DarkGray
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

    # 保留最近一版供人工回滚（不留 .bak）：每次先删旧 _prev-deploy 再干净写入本次副本，
    # 绝不 merge 累积（旧实现若 merge 会新旧混杂、回滚也不可靠）。
    # prebaked 是可由预烘焙重建的缓存（约 342MB），不纳入回滚副本，避免每次完整部署都留下
    # 300MB+ 的 _prev-deploy 死占磁盘；仅当新 prebaked 已在目标就位时才丢弃旧副本，否则保守保留
    # （宁多占点也绝不丢用户缓存）。
    $oldPre = Join-Path $old "web\prebaked"
    $newPre = Join-Path $Target "web\prebaked"
    if ((Test-Path -LiteralPath $oldPre) -and (Test-Path -LiteralPath $newPre)) {
        Remove-Item -LiteralPath $oldPre -Recurse -Force -ErrorAction SilentlyContinue
    }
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