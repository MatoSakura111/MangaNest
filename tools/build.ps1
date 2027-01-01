# MangaNest 构建脚本
#
# 用法： powershell -ExecutionPolicy Bypass -File tools\build.ps1
#        powershell -ExecutionPolicy Bypass -File tools\build.ps1 -Release
#
# 为什么用 PowerShell 而不是 bash：要读 exe 版本、算 SHA256、写 BUILD.txt，
# 这些在 Windows 上用 pwsh 最省事。逻辑本身不依赖 shell 特性。

param(
    [switch]$Release,
    [string]$OutDir = "",
    # 进程内播放内核的来源目录：默认 vendor\libmpv（libmpv-2.dll + 全部依赖 DLL）。
    [string]$LibmpvDir = "",
    # 自用构建：把本机 data 整份复制进 dist-full\data（**含个人配置与密钥**）。
    # 纯净版：-Clean，只带连接配置；不指定 -FullData 时不读取任何个人数据。
    # 不传任何一个 = 自用构建。
    [switch]$Full,
    [string]$FullData = "",
    # 纯净版：只带连接配置，库是空的；指定 -FullData 时从其 config.json 取 17 项连接配置。
    [switch]$Clean,
    # 打完包顺手压 ZIP（纯净 / 自用自动换名）。
    [switch]$Zip,
    # 压 ZIP 时排除 web\prebaked\covers 与 danmaku（约 320MB，运行时走远程回退）。
    [switch]$Slim,
    # 两版分两次组装时，第二次不要再跑 cargo build。
    # tauri_build::build() 每次链接都会产出不同二进制（资源段），
    # 两次 cargo build 会让自用版/纯净版的 exe 哈希不一致 —— 两版本该
    # 是同一份程序。用法：build -Full 之后 build -Clean -SkipBuild。
    [switch]$SkipBuild,
    # 可选：用 esbuild 把暂存目录 dist*\web 的 JS 与 CSS @import 打成单文件（省略 dev-qa-hud.js）。
    [switch]$BundleWeb,
    # 日常快速更新跳过联网预烘焙；目标已有的 web\prebaked 在 CodeOnly 部署中原样保留。
    [switch]$SkipPrebake,
    # 日常桌面更新跳过把 FullData 整份复制进 dist-full\data（deploy 默认不部署 data）。
    [switch]$SkipDataStage,
    # 指定 Cargo 自定义 profile（如 dev-opt）；非空时优先于 -Release，输出目录取同名 profile。
    [string]$BuildProfile = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
# esbuild 统一走 tools/package-lock.json 锁定的本地版本（禁止裸 npx --yes 拉最新版）。
$EsbuildExe = Join-Path $Root "tools\node_modules\.bin\esbuild.cmd"
if ($BuildProfile -and $BuildProfile -notmatch '^[A-Za-z0-9_-]+$') {
    throw "-BuildProfile 只允许字母、数字、下划线与连字符：$BuildProfile"
}
$DesktopRoot = Join-Path $Root "desktop"

# 版本号唯一真源：desktop/Cargo.toml 的 [workspace.package] version。
# BUILD.txt / 安装说明 / 前端兜底都跟它对齐，避免程序与说明版本不一致。
$cargoToml = Get-Content (Join-Path $DesktopRoot "Cargo.toml") -Raw
if ($cargoToml -notmatch '(?s)\[workspace\.package\].*?version\s*=\s*"([^"]+)"') {
    throw "读不到 desktop/Cargo.toml 的 [workspace.package] version"
}
$AppVer = $Matches[1]
# ⚠ 必须显式 -Encoding UTF8：PowerShell 5.1 的 Get-Content 默认按 ANSI(GBK) 读，
# tauri.conf.json 里有中文（shortDescription / longDescription），
# 不指定编码会读成乱码、ConvertFrom-Json 直接报 Invalid object passed in。
$tauriVer = (Get-Content (Join-Path $DesktopRoot "src-tauri\tauri.conf.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($tauriVer -ne $AppVer) {
    throw "版本不一致：desktop/Cargo.toml=$AppVer，desktop/src-tauri/tauri.conf.json=$tauriVer"
}
$coreJs = Get-Content (Join-Path $DesktopRoot "web\core.js") -Raw
if ($coreJs -notmatch "var APP_VER = '([^']+)'") {
    throw "desktop/web/core.js 里找不到 APP_VER"
}
if ($Matches[1] -ne $AppVer) {
    throw "版本不一致：desktop/Cargo.toml=$AppVer，desktop/web/core.js 的 APP_VER=$($Matches[1])"
}

# 两种产物绝不能互相覆盖：自用构建 dist-full / 发布构建 dist。
# 默认是自用构建；`-Clean` 才出可公开分发的纯净版。
$mode = if ($Clean) { "clean" } else { "full" }
# 两版的可执行文件**必须不同名**：同名 exe 在两个目录里，桌面快捷方式、任务管理器、
# 报错截图全都分不清是哪一个；exe 名就是给用户看的那张脸。
$exeSuffix = if ($mode -eq "full") { "自用版" } else { "纯净版" }
$exeName = "MangaNest-$exeSuffix.exe"
if (-not $PSBoundParameters.ContainsKey("OutDir")) {
    $OutDir = if ($mode -eq "full") { Join-Path $Root "dist-full" } else { Join-Path $Root "dist" }
} else {
    # 相对 -OutDir（如 desktop\dist-release-portable）必须在此处（切到 desktop 之前）锚定为绝对路径，
    # 否则后面 Set-Location $DesktopRoot 会让各路径相对基准漂移，导致 web 目录与写入位置不一致。
    $OutDir = [System.IO.Path]::GetFullPath($OutDir)
}
if (-not $FullData -and $mode -eq "full") {
    # 自用构建的数据源默认是当前用户安装目录（NSIS 安装版的位置）。
    $FullData = Join-Path $env:LOCALAPPDATA "MangaNest\data"
}

# MinGW 必须在 PATH 前面：否则会撞上 Git 自带的 `link.exe`（coreutils 的 link）。
# -SkipBuild 不调用 cargo/gcc，无需强制 MinGW 在 PATH（CodeOnly 前端快更依赖这一点）。
if (-not $SkipBuild) {
    $mingwCmd = Get-Command "x86_64-w64-mingw32-gcc.exe" -ErrorAction SilentlyContinue
    $mingwBin = if ($mingwCmd) { Split-Path $mingwCmd.Source } else { "" }
    if (-not $mingwBin) {
        foreach ($cand in @($env:MANGANEST_MINGW, "D:\mingw64\bin")) {
            if ($cand -and (Test-Path (Join-Path $cand "x86_64-w64-mingw32-gcc.exe"))) {
                $mingwBin = $cand
                break
            }
        }
    }
    if (-not $mingwBin) {
        throw "找不到 x86_64-w64-mingw32-gcc.exe：请把 MinGW-w64 加入 PATH，或安装到 D:\mingw64\bin（也可设 MANGANEST_MINGW）"
    }
    $env:PATH = "$mingwBin;$env:PATH"

    # librqbit 的 C 依赖要找带 target 前缀的 ar/ranlib；MinGW 只给了不带前缀的那份。
    foreach ($tool in @("ar", "ranlib")) {
        $prefixed = Join-Path $mingwBin "x86_64-w64-mingw32-$tool.exe"
        $plain = Join-Path $mingwBin "$tool.exe"
        if (-not (Test-Path $prefixed) -and (Test-Path $plain)) {
            Copy-Item $plain $prefixed
            Write-Host "  已补 $prefixed（librqbit 的 C 依赖需要）" -ForegroundColor Yellow
        }
    }
}

Set-Location $DesktopRoot

$profile = if ($BuildProfile) { $BuildProfile } elseif ($Release) { "release" } else { "debug" }
Write-Host "== 构建 $profile ==" -ForegroundColor Cyan
if ($SkipBuild) {
    Write-Host "  -SkipBuild：复用现有 target 产物（保证两版是同一份 exe）" -ForegroundColor Yellow
} else {
    if ($BuildProfile) {
        cargo build --profile $BuildProfile -p manganest
    } elseif ($Release) {
        cargo build --release -p manganest
    } else {
        cargo build -p manganest
    }
    if ($LASTEXITCODE -ne 0) { throw "cargo build 失败" }
}

$exe = Join-Path $DesktopRoot "target\x86_64-pc-windows-gnu\$profile\manganest.exe"
if (-not (Test-Path $exe)) { throw "找不到 $exe" }

Write-Host "== 组装 dist ==" -ForegroundColor Cyan
if (Test-Path $OutDir) { [System.IO.Directory]::Delete($OutDir, $true) }
New-Item -ItemType Directory -Path $OutDir | Out-Null

Copy-Item $exe (Join-Path $OutDir "MangaNest-$exeSuffix.exe")
# Tauri 壳动态依赖 WebView2Loader.dll；漏了会直接退出（127 / 0xc0000135）。
$wvLoader = Join-Path (Split-Path $exe) "WebView2Loader.dll"
if (-not (Test-Path $wvLoader)) { throw "缺 WebView2Loader.dll（Tauri 壳运行必需）" }
$wvOut = Join-Path $OutDir "WebView2Loader.dll"
Copy-Item $wvLoader $wvOut
# 运行必需但目录里看着碍眼：打隐藏属性，资源管理器默认不显示（程序照常加载）。
$wvItem = Get-Item $wvOut
$wvItem.Attributes = $wvItem.Attributes -bor [System.IO.FileAttributes]::Hidden
# web 源目录里常留开发期备份（`*.bak-*` 这种），Copy-Item 会原样带进发布包。
# 用 robocopy /XF 排掉；退出码 <8 都算成功（0=无变化，1=有复制）。
robocopy (Join-Path $DesktopRoot "web") (Join-Path $OutDir "web") /E /XF *.bak* AGENTS.md /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy 复制 web 失败（exit=$LASTEXITCODE）" }

# 内置在线漫画源种子目录：Rust 端按 web_root.parent()/online_seed 定位（state.rs）
$seedSrc = Join-Path $DesktopRoot "online_seed"
$seedDst = Join-Path $OutDir "online_seed"
if (-not (Test-Path (Join-Path $seedSrc "index.json"))) { throw "缺 desktop\online_seed\index.json（在线源内置源库）" }
robocopy $seedSrc $seedDst /E /XF *.bak* /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy 复制 online_seed 失败（exit=$LASTEXITCODE）" }
$seedJson = Get-Content (Join-Path $seedDst "index.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$seedCount = if ($seedJson -is [System.Array]) { $seedJson.Count } elseif ($seedJson) { 1 } else { 0 }
$onlineSeedState = "online_seed ($seedCount sources)"
Write-Host "  已带内置在线源：$seedCount 个"

# 开源许可：发布包根目录放 LICENSE / THIRD_PARTY_NOTICES.md / LICENSES/（便携 zip 直接可见）；
# 同时放进 web\licenses\ —— 安装包只带 web/ 与 vendor/ 资源，web 内一份让安装版也带上。
$licDir = Join-Path $OutDir "web\licenses"
New-Item -ItemType Directory -Force -Path $licDir | Out-Null
foreach ($lf in @("LICENSE", "THIRD_PARTY_NOTICES.md")) {
    $srcL = Join-Path $Root $lf
    if (Test-Path $srcL) {
        Copy-Item $srcL (Join-Path $OutDir $lf) -Force
        Copy-Item $srcL (Join-Path $licDir $lf) -Force
    }
}
$rootLic = Join-Path $Root "LICENSES"
if (Test-Path $rootLic) {
    New-Item -ItemType Directory -Force -Path (Join-Path $licDir "LICENSES") | Out-Null
    Copy-Item (Join-Path $rootLic "*") (Join-Path $licDir "LICENSES") -Recurse -Force
}

# 发布包 web 优化：默认保持未打包原样；传 -BundleWeb 时仅在暂存 dist*\web 内用 esbuild 打包。
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$distWeb = Join-Path $OutDir "web"
$distStyle = Join-Path $distWeb "style.css"
$distIndex = Join-Path $distWeb "index.html"
# 展平 style.css 会直接 WriteAllText 到 web\ 下的文件；幂等确保目录已存在（robocopy 之外再兜一层）。
New-Item -ItemType Directory -Force -Path $distWeb | Out-Null
$webBundleState = "raw"
if ($BundleWeb) {
    if (-not (Test-Path $EsbuildExe)) {
        throw "未找到锁定版 esbuild：请先运行 npm ci --prefix tools（期望路径 $EsbuildExe）"
    }
    Write-Host "== 打包暂存 web（-BundleWeb / esbuild）==" -ForegroundColor Cyan
    function Get-BundleShortHash([string]$FilePath) {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $bytes = [System.IO.File]::ReadAllBytes($FilePath)
            $hash = $sha.ComputeHash($bytes)
            return ([System.BitConverter]::ToString($hash).Replace("-", "").ToLowerInvariant()).Substring(0, 10)
        } finally {
            $sha.Dispose()
        }
    }

    $cssCount = 0
    $cssHash = ""
    if (Test-Path $distStyle) {
        $cssParts = New-Object System.Text.StringBuilder
        $styleLines = [System.IO.File]::ReadAllLines($distStyle, [System.Text.Encoding]::UTF8)
        foreach ($line in $styleLines) {
            if ($line -match '^\s*@import\s+(?:url\(\s*)?[''"]?([^''")]+)[''"]?\s*\)?\s*;') {
                $rel = $Matches[1].TrimStart('/')
                $impPath = Join-Path $distWeb ($rel.Replace('/', '\'))
                if (-not (Test-Path $impPath)) { throw "缺失 CSS @import：$impPath" }
                [void]$cssParts.AppendLine("/* === $rel === */")
                [void]$cssParts.AppendLine([System.IO.File]::ReadAllText($impPath, [System.Text.Encoding]::UTF8))
                $cssCount++
            } elseif ($line.Trim() -ne "") {
                [void]$cssParts.AppendLine($line)
            }
        }
        $cssBundlePath = Join-Path $distWeb "style.bundle.css"
        [System.IO.File]::WriteAllText($cssBundlePath, $cssParts.ToString(), $utf8NoBom)
        & $EsbuildExe $cssBundlePath --minify --outfile=$cssBundlePath --allow-overwrite
        if ($LASTEXITCODE -ne 0) { throw "esbuild 压缩 style.bundle.css 失败（exit=$LASTEXITCODE）" }
        $cssHash = Get-BundleShortHash $cssBundlePath
    }

    $jsCount = 0
    $jsHash = ""
    $bundledRel = New-Object System.Collections.Generic.List[string]
    if (Test-Path $distIndex) {
        $html = [System.IO.File]::ReadAllText($distIndex, [System.Text.Encoding]::UTF8)
        $scriptMatches = [regex]::Matches($html, '<script\s+src="/([^"]+)"\s*></script>')
        $appParts = New-Object System.Text.StringBuilder
        $removeTags = New-Object System.Collections.Generic.List[string]
        foreach ($m in $scriptMatches) {
            $rel = $m.Groups[1].Value
            # veil.js 必须在 #bootVeil 内联脚本之前同步执行，保留原位；mini-page.js 只由 mini.html 加载，不进主包。
            if ($rel -eq "veil.js" -or $rel -eq "mini-page.js") { continue }
            $removeTags.Add($m.Value)
            if ($rel -eq "dev-qa-hud.js") { continue }
            $fp = Join-Path $distWeb ($rel.Replace('/', '\'))
            if (-not (Test-Path $fp)) { throw "index.html 引用的暂存脚本不存在：$fp" }
            [void]$appParts.AppendLine("/* === $rel === */")
            [void]$appParts.AppendLine([System.IO.File]::ReadAllText($fp, [System.Text.Encoding]::UTF8))
            [void]$appParts.AppendLine(";")
            $bundledRel.Add($rel)
            $jsCount++
        }
        $jsBundlePath = Join-Path $distWeb "app.bundle.js"
        [System.IO.File]::WriteAllText($jsBundlePath, $appParts.ToString(), $utf8NoBom)
        & $EsbuildExe $jsBundlePath --minify --target=es2020 --outfile=$jsBundlePath --allow-overwrite
        if ($LASTEXITCODE -ne 0) { throw "esbuild 压缩 app.bundle.js 失败（exit=$LASTEXITCODE）" }
        node --check $jsBundlePath
        if ($LASTEXITCODE -ne 0) { throw "app.bundle.js 语法检查失败（exit=$LASTEXITCODE）" }
        $jsHash = Get-BundleShortHash $jsBundlePath

        if ($cssHash) {
            $html = $html.Replace('<link rel="stylesheet" href="/style.css">', "<link rel=`"stylesheet`" href=`"/style.bundle.css?v=$cssHash`">")
        }
        foreach ($tag in $removeTags) {
            $html = $html.Replace($tag, "")
        }
        $html = [regex]::Replace($html, "(?:\r?\n[ \t]*){2,}(?=</body>)", "`n")
        if ($html -notmatch '</body>') { throw "暂存 index.html 缺少 </body>" }
        $html = $html -replace '</body>', "<script src=`"/app.bundle.js?v=$jsHash`"></script>`n</body>"
        [System.IO.File]::WriteAllText($distIndex, $html, $utf8NoBom)

        # 清理暂存目录中已并入 bundle 的零散源码与 dev-qa-hud.js（绝不动源目录 desktop/web）。
        if ($cssHash) {
            if (Test-Path $distStyle) { Remove-Item -Force $distStyle }
            $distCssSub = Join-Path $distWeb "css"
            if (Test-Path $distCssSub) { [System.IO.Directory]::Delete($distCssSub, $true) }
        }
        foreach ($rel in $bundledRel) {
            $fp = Join-Path $distWeb ($rel.Replace('/', '\'))
            if (Test-Path $fp) { Remove-Item -Force $fp }
        }
        $miniHtmlPath = Join-Path $distWeb "mini.html"
        if (Test-Path $miniHtmlPath) {
            $miniHtml = [System.IO.File]::ReadAllText($miniHtmlPath, [System.Text.Encoding]::UTF8)
            foreach ($sm in [regex]::Matches($miniHtml, '<script[^>]+src="/([^"]+)"')) {
                $mrel = $sm.Groups[1].Value
                if ($mrel -eq "__mh_shim.js") { continue }
                if (-not (Test-Path (Join-Path $distWeb ($mrel.Replace('/', '\'))))) {
                    throw "-BundleWeb 暂存产物缺少 mini.html 引用的脚本：$mrel"
                }
            }
        }
        foreach ($lazy in @("Sortable.min.js", "pinyin.js")) {
            if (-not (Test-Path (Join-Path $distWeb $lazy))) {
                throw "-BundleWeb 暂存产物缺少懒加载脚本：$lazy"
            }
        }
        $hudPath = Join-Path $distWeb "dev-qa-hud.js"
        if (Test-Path $hudPath) { Remove-Item -Force $hudPath }
        Get-ChildItem -Path $distWeb -Directory -Recurse | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object {
            if (@(Get-ChildItem -Path $_.FullName -Force).Count -eq 0) {
                [System.IO.Directory]::Delete($_.FullName, $false)
            }
        }
    }

    $jsKB = if (Test-Path (Join-Path $distWeb "app.bundle.js")) { [math]::Round((Get-Item (Join-Path $distWeb "app.bundle.js")).Length / 1KB, 1) } else { 0 }
    $cssKB = if (Test-Path (Join-Path $distWeb "style.bundle.css")) { [math]::Round((Get-Item (Join-Path $distWeb "style.bundle.css")).Length / 1KB, 1) } else { 0 }
    $webBundleState = "esbuild (app.bundle.js?v=$jsHash, style.bundle.css?v=$cssHash)"
    Write-Host "  已打包：app.bundle.js?v=$jsHash（$jsCount 脚本，${jsKB}KB，已剔除 dev-qa-hud.js）、style.bundle.css?v=$cssHash（$cssCount @import，${cssKB}KB）" -ForegroundColor Green
} else {
    # 发布包 web 优化：展平 style.css 的 @import 为单文件，减少冷启 CSS 串联请求
    if (Test-Path $distStyle) {
        $flatCss = [regex]::Replace((Get-Content $distStyle -Raw -Encoding UTF8), '@import\s+url\([''"]?([^''")]+)[''"]?\)\s*;?', {
            param($m)
            $sub = Join-Path $distWeb ($m.Groups[1].Value.TrimStart('/'))
            if (Test-Path $sub) { return (Get-Content $sub -Raw -Encoding UTF8) }
            return $m.Value
        })
        [System.IO.File]::WriteAllText($distStyle, $flatCss, $utf8NoBom)
    }
}

# 预烘焙 Bangumi 季度表与三榜（0ms 首屏兜底；离线构包时静默跳过，不阻塞构建）
# 日常代码更新传 -SkipPrebake（或 MH_SKIP_PREBAKE=1）跳过联网抓取，正式打包默认仍执行。
$prebakeOut = Join-Path $OutDir "web\prebaked"
if ($SkipPrebake -or $env:MH_SKIP_PREBAKE) {
    Write-Host "  -SkipPrebake：跳过预烘焙生成（CodeOnly 部署保留目标已有 web\prebaked）" -ForegroundColor Yellow
} else {
    $prebakeScript = Join-Path $PSScriptRoot "prebake_bgm.mjs"
    if (Test-Path $prebakeScript) {
        try {
            node $prebakeScript $prebakeOut
        } catch {
            Write-Warning "  prebake_bgm 跳过：$_"
        }
    }

    $danmakuScript = Join-Path $PSScriptRoot "prebake_danmaku.mjs"
    if ((Test-Path $danmakuScript) -and (-not $env:MH_SKIP_DM_PREBAKE)) {
        try {
            node $danmakuScript (Join-Path $prebakeOut "danmaku")
        } catch {
            Write-Warning "  prebake_danmaku 跳过：$_"
        }
    }
}

# 播放内核：进程内 libmpv（LGPL 构建），外置 mpv.exe 不再随包。
# 依赖 DLL 必须和 libmpv-2.dll 同目录：Windows 不会自动搜「DLL 自己的目录」，
# 程序加载前会 SetDllDirectory 指过去（见 libmpv.rs）。
$libmpvSrc = if ($LibmpvDir) { $LibmpvDir } else { Join-Path $DesktopRoot "vendor\libmpv" }
if (-not (Test-Path (Join-Path $libmpvSrc "libmpv-2.dll"))) {
    throw "缺 libmpv-2.dll（$libmpvSrc）。先跑 tools/build-libmpv-lgpl.sh，或用 -LibmpvDir 指一个。"
}
$dllCount = @(Get-ChildItem $libmpvSrc -Filter *.dll).Count
if (@(Get-ChildItem $libmpvSrc -Filter "avcodec-*.dll").Count -eq 0) {
    throw "libmpv 依赖不齐：$libmpvSrc 里没有 avcodec-*.dll"
}
if ($dllCount -lt 30) {
    throw "libmpv 依赖只有 $dllCount 个 DLL（应 >= 30），打包会在用户机器上 0xc0000135。"
}
$libmpvDst = Join-Path $OutDir "vendor\libmpv"
New-Item -ItemType Directory -Path $libmpvDst -Force | Out-Null
Copy-Item (Join-Path $libmpvSrc "*") $libmpvDst -Recurse -Force
$libmpvState = "vendor/libmpv ($dllCount dll)"
Write-Host "  已带内置 libmpv：$libmpvSrc（$dllCount 个 DLL）"

# Anime4K 五档 shader（S/M/L/VL/UL，约 1.2 MB）：超分的安装源，必须随包走；
# 没有它，换一台没装 mpv.net 的机器就装不了超分。
$anime4kSrc = Join-Path $DesktopRoot "vendor\anime4k"
$anime4kState = "missing"
if (Test-Path (Join-Path $anime4kSrc "Anime4K_Clamp_Highlights.glsl")) {
    $anime4kDst = Join-Path $OutDir "vendor\anime4k"
    New-Item -ItemType Directory -Path (Split-Path $anime4kDst) -Force | Out-Null
    Copy-Item $anime4kSrc $anime4kDst -Recurse -Force
    $anime4kState = "vendor/anime4k"
    Write-Host "  已带 Anime4K 全档 shader（S/M/L/VL/UL）：$anime4kSrc"
} else {
    Write-Warning "没有找到 vendor\anime4k —— 超分模块换机器会退回本机 mpv.net。"
}

# 插帧：libmpv 原生滤镜 vf_rife，引擎（mh_rife_ncnn.dll + 模型）
# **不进主包**，由设置页从插帧包下载到 extras\enhance\current。
# 发布包里出现任何外部脚本运行时都算回归。
$vsState = "none (native vf_rife)"
Write-Host "  插帧走原生 vf_rife；引擎由插帧包下载（不进主包）"

# Rust 服务端（mh-server）独立运行；发布包不带外部后端。
# 它默认从 exe 同级找 web/ 和 data/（mh_server::state::resolve_dirs），解压即用。

# 自用构建：只搬"配置 / 收藏 / 云清单"，**不搬动画索引**。
# 旧索引里可能混有测试目录，首启按排除规则重扫一遍更干净。
$dataKind = $mode
if ($mode -eq "full") {
    $dataDst = Join-Path $OutDir "data"
    New-Item -ItemType Directory -Path $dataDst -Force | Out-Null
    if ($SkipDataStage) {
        # 日常更新只替换程序代码，不读取也不复制个人 data；BUILD.txt 标记 data=skipped。
        $dataKind = "skipped"
        Write-Host "  -SkipDataStage：不复制个人 data 到 dist-full（deploy 不会部署 data）" -ForegroundColor Yellow
    } else {
        if (-not (Test-Path $FullData)) { throw "找不到自用构建的数据目录：$FullData" }
        # 口径：自用构建 = 整份 data 副本，不做白名单。
        # 索引、封面缓存、合集、进度全都要带，否则打开就是空书架。
        # 只排除运行期缓存，其余逐文件复制。
        $excludeDirs = @("cache", "logs", "tmp", "backups",
            (Join-Path $FullData "online\cache"), (Join-Path $FullData "bt\dht"))
        # 备份/半成品配置/缓存索引不进包：`config.json.bak-2641-rail` 这种是调界面时
        # 留下的，用户看到一堆怪名字只会以为包坏了。发布包里一个 .bak 都不要。
        $excludeFiles = @("*.log", "*.bak", "*.bak-*", "*.bak.*", "config.json.tmp-*",
            "scan-cache-*.json", "cloud_cache.json")
        $rc = 0
        robocopy $FullData $dataDst /E /XD $excludeDirs /XF $excludeFiles /NFL /NDL /NJH /NJS /NP
        $rc = $LASTEXITCODE
        if ($rc -ge 8) { throw "robocopy 复制 data 失败（exit=$rc）" }
        $dataKind = "full"
        Write-Host "  自用构建 data 来源：$FullData（整份复制，排除 cache/logs/tmp）" -ForegroundColor Yellow
        Write-Host "  含个人配置与密钥：只可自用，不要公开分发" -ForegroundColor Yellow
    }
} else {
    # ---- 纯净版：只带连接配置 ----
    # 未指定 -FullData 时只写默认画质配置，不读取任何个人数据（可公开分发的空库）。
    $CONN_KEYS = @(
        'stores', 'defaultStore', 'storageBackend', 'runStore',
        'tgBotToken', 'tgChannelId', 'telegraphToken',
        'uploadChannel', 'uploadFolderPrefix', 'uploadNameType',
        'imgbedBase', 'workersBase', 'relayBase', 'authCode',
        'httpProxy', 'netProxy', 'sources'
    )
    $dataDst = Join-Path $OutDir "data"
    New-Item -ItemType Directory -Path $dataDst -Force | Out-Null
    $srcCfg = if ($FullData) { Join-Path $FullData "config.json" } else { "" }
    $keep = [ordered]@{}
    if ($srcCfg -and (Test-Path $srcCfg)) {
        $all = Get-Content $srcCfg -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($k in $CONN_KEYS) {
            $prop = $all.PSObject.Properties[$k]
            if ($prop -and $null -ne $prop.Value) { $keep[$k] = $prop.Value }
        }
        Write-Host "  纯净版 config 来源：$srcCfg（命中 $($keep.Keys.Count)/17 项）"
    } else {
        Write-Host "  纯净版未指定 -FullData：只写默认画质配置，不含连接配置"
    }
    # 纯净版默认画质配置；animeEnhancePromptAlways=true 表示每次启动播放器都弹增强引导。
    $keep['animeSuperRes'] = $true
    $keep['anime4kTier'] = 'vl'
    $keep['animeFrameMode'] = 'cpu'
    $keep['animeFrameHeight'] = 0
    $keep['animeRifeBackend'] = 'auto'
    $keep['animeEnhancePrompted'] = $false
    $keep['animeEnhancePromptAlways'] = $true
    $json = $keep | ConvertTo-Json -Depth 32
    $cfgPath = Join-Path $dataDst "config.json"
    [System.IO.File]::WriteAllText($cfgPath, $json, (New-Object System.Text.UTF8Encoding $false))
    # ⚠ 必须无 BOM：Rust 侧 read_to_string + serde_json 遇 BOM 直接解析失败，
    # 整个 config 退回默认值 —— 用户看到的就是"连接全没了"。
    Write-Host "  纯净版只带连接配置（库为空，首启走向导）：$cfgPath" -ForegroundColor Yellow
}

# 发布包检查：不许带外部脚本运行时（插帧已经走原生 vf_rife）。
if (Test-Path (Join-Path $OutDir "vendor\vs")) {
    throw "发布包里出现了 vendor\vs —— 插帧走原生 vf_rife，不应再带 vendor\vs。"
}
$pyFiles = @(Get-ChildItem $OutDir -Recurse -File -Include "python*.dll", "*.pyd", "VapourSynth*", "VSScript*")
if ($pyFiles.Count -gt 0) {
    $names = ($pyFiles | Select-Object -First 5 | ForEach-Object { $_.FullName.Substring($OutDir.Length + 1) }) -join ", "
    throw "发布包里出现了外部运行时文件（$($pyFiles.Count) 个）：$names"
}
Write-Host "  已断言：发布包无外部脚本运行时" -ForegroundColor Green


# 发布包里不允许出现 .bak 开发备份。
$bakFiles = @(Get-ChildItem $OutDir -Recurse -File -Filter "*.bak*")
if ($bakFiles.Count -gt 0) {
    $names = ($bakFiles | Select-Object -First 5 | ForEach-Object { $_.FullName.Substring($OutDir.Length + 1) }) -join ", "
    throw "发布包里出现了 $($bakFiles.Count) 个 .bak：$names。清掉 web\ 源目录里的开发备份再打包。"
}
Write-Host "  已断言：发布包无 .bak 备份" -ForegroundColor Green

# BUILD.txt：交付物必须能反查源码
$commit = (git rev-parse --short HEAD 2>$null)
if (-not $commit) { $commit = "no-git" }
$dirty = if ((git status --porcelain 2>$null)) { "-dirty" } else { "" }
$build = @"
version=$AppVer
commit=$commit$dirty
profile=$profile
built=$(Get-Date -Format "yyyy-MM-dd HH:mm:ss")
toolchain=$(rustc --version)
target=x86_64-pc-windows-gnu
shell=tauri
webview2=WebView2Loader.dll
mpv=libmpv in-process (LGPL)
libmpv=$libmpvState
online_seed=$onlineSeedState
anime4k=$anime4kState
vapoursynth=$vsState
enhance=download (extras/enhance/current)
data=$dataKind
web_bundle=$webBundleState
edition=$(if ($mode -eq 'full') { '自用版' } else { '纯净版' })
"@
Set-Content -Path (Join-Path $OutDir "BUILD.txt") -Value $build -Encoding UTF8

$readme = @"
MangaNest $AppVer（Windows x64，Tauri 桌面版）—— $(if ($mode -eq 'full') { '自用版' } else { '纯净版' })

怎么打开
  双击 $exeName。直接出现软件窗口。
  没有浏览器、没有黑色控制台。关闭窗口 = 退出。

数据在哪
  data\ 目录（首次启动自动建）。不要放在只读目录。

播放器
  内置 libmpv（进程内），不需要另装 mpv / VLC / PotPlayer。
  Anime4K 超分：设置 → 维护 → 动画播放与 BT，选档后点“安装”。
  shader 已随包提供，安装只是复制到数据目录。
  插帧：走 libmpv 原生滤镜（vf_rife），引擎不进主包；
  首次在设置里点“下载插帧包”，下完自动校验 SHA256 并放到
  extras\enhance\current，之后播放即生效。

注意
  不要删 vendor 目录；不要单独移动 $exeName（web 和 vendor 必须和它同级）。
"@
if ($mode -eq "full") {
    if ($dataKind -eq "skipped") {
        $readme += @"

自用版说明
  本目录以 -SkipDataStage 组装（未随包复制 data），供 -CodeOnly 日常代码更新使用。
  目标现有 data\（配置、索引、密钥等）不会被部署改动。
"@
    } else {
        $readme += @"

自用版说明
  data\ 里带着现有配置、索引、封面缓存、收藏与云清单，能直接继续用。
  其中 config.json 含账号/密钥；**只给自己用，不要公开分发**。
  动画库第一次打开会按现有索引直接上屏，缺的再扫描。
"@
    }
} else {
    $readme += @"

纯净版说明
  data\ 里只有默认配置（或指定的连接配置），库是空的。
  首启会自动建 data\manga 并把 mangaRoot 指过去，书架空着，导入或扫描即可。
"@
}
Set-Content -Path (Join-Path $OutDir "README.txt") -Value $readme -Encoding UTF8

Write-Host "== 产物体积 ==" -ForegroundColor Cyan
$size = (Get-ChildItem $OutDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Host ("  {0:N1} MB  ->  {1}" -f ($size / 1MB), $OutDir)
if (($size / 1MB) -gt 63) {
    Write-Warning ("主包 {0:N1} MB，超过 63MB 目标（不含插帧包）。" -f ($size / 1MB))
}
Get-ChildItem $OutDir | Select-Object Name, Length | Format-Table -AutoSize

if ($Zip) {
    $zipName = if ($mode -eq "full") { "MangaNest-$AppVer-win64-full.zip" } else { "MangaNest-$AppVer-win64-portable.zip" }
    $zipPath = Join-Path (Split-Path $OutDir -Parent) $zipName
    New-Item -ItemType Directory -Force -Path (Split-Path $zipPath -Parent) | Out-Null
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Write-Host "== 压 ZIP ==" -ForegroundColor Cyan
    $zipSrc = $OutDir
    $stage = $null
    if ($Slim) {
        $stage = Join-Path $env:TEMP ("mh-zip-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        New-Item -ItemType Directory -Path $stage -Force | Out-Null
        robocopy $OutDir $stage /E /XD covers danmaku /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "robocopy 组装 ZIP 暂存失败（exit=$LASTEXITCODE）" }
        $zipSrc = $stage
    }
    try {
        Compress-Archive -Path (Join-Path $zipSrc "*") -DestinationPath $zipPath -CompressionLevel Optimal
    } finally {
        if ($stage -and (Test-Path $stage)) { [System.IO.Directory]::Delete($stage, $true) }
    }
    Write-Host ("  {0:N0} B  ->  {1}" -f (Get-Item $zipPath).Length, $zipPath)
}

Write-Host "完成。双击启动：" -ForegroundColor Green
Write-Host "  $OutDir\$exeName"