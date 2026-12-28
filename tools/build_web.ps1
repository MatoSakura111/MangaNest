# Assemble MangaNest Web (webapp/dist) directly from desktop/web + desktop/online_seed + webapp/web-shim.
# Single source of truth: desktop/web/ is mirrored verbatim, and CSS/JS are bundled into
# 3 immutable versioned files (bundle-*.css, web-shim-*.js, app-*.js) so cold load uses 4 requests instead of 85.
$ErrorActionPreference = "Stop"

$Root = Split-Path $PSScriptRoot -Parent
# esbuild 统一走 tools/package-lock.json 锁定的本地版本（禁止裸 npx --yes 拉最新版）。
$EsbuildExe = Join-Path $Root "tools\node_modules\.bin\esbuild.cmd"
if (-not (Test-Path $EsbuildExe)) {
    throw "未找到锁定版 esbuild：请先运行 npm ci --prefix tools（期望路径 $EsbuildExe）"
}
$DesktopWeb = Join-Path $Root "desktop\web"
$OnlineSeed = Join-Path $Root "desktop\online_seed"
$WebAppDir = Join-Path $Root "webapp"
$ShimDir = Join-Path $WebAppDir "web-shim"
$OutDir = Join-Path $WebAppDir "dist"
$Utf8NoBom = New-Object System.Text.UTF8Encoding $false

if (-not (Test-Path $DesktopWeb)) {
    throw "Missing desktop/web directory: $DesktopWeb"
}

if (Test-Path $OutDir) {
    [System.IO.Directory]::Delete($OutDir, $true)
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# 1. Mirror desktop/web verbatim (skip *.test.js and AGENTS.md)
Copy-Item -Path (Join-Path $DesktopWeb "*") -Destination $OutDir -Recurse -Force
Get-ChildItem -Path $OutDir -Recurse -Filter "*.test.js" -File | ForEach-Object { Remove-Item -Path $_.FullName -Force }
Get-ChildItem -Path $OutDir -Recurse -Filter "AGENTS.md" -File | ForEach-Object { Remove-Item -Path $_.FullName -Force }

# 2. Mirror desktop/online_seed and enrich index.json with each source's JS class name (`cls`)
if (Test-Path $OnlineSeed) {
    $SeedOut = Join-Path $OutDir "online_seed"
    New-Item -ItemType Directory -Force -Path $SeedOut | Out-Null
    Copy-Item -Path (Join-Path $OnlineSeed "*") -Destination $SeedOut -Recurse -Force

    $OnsrcSitesSrc = Join-Path $OnlineSeed "onsrc_sites.json"
    if (Test-Path $OnsrcSitesSrc) {
        Copy-Item -Path $OnsrcSitesSrc -Destination (Join-Path $OutDir "onsrc_sites.json") -Force
    }
    $IdxPath = Join-Path $SeedOut "index.json"
    if (Test-Path $IdxPath) {
        $RawIdx = [System.IO.File]::ReadAllText($IdxPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        $Enriched = @()
        foreach ($row in $RawIdx) {
            $fname = if ($row.fileName) { $row.fileName } else { "$($row.key).js" }
            $jsPath = Join-Path $SeedOut $fname
            $cls = ""
            if (Test-Path $jsPath) {
                $jsText = [System.IO.File]::ReadAllText($jsPath, [System.Text.Encoding]::UTF8)
                if ($jsText -match 'class\s+([A-Za-z0-9_$]+)\s+extends\s+ComicSource') {
                    $cls = $Matches[1]
                }
            }
            $obj = [ordered]@{
                key         = $row.key
                name        = $row.name
                version     = $row.version
                fileName    = $fname
                file        = $fname
                cls         = $cls
                description = if ($row.description) { $row.description } else { "" }
                builtin     = $true
                missing     = $false
            }
            $Enriched += $obj
        }
        $JsonOut = $Enriched | ConvertTo-Json -Depth 4
        [System.IO.File]::WriteAllText($IdxPath, $JsonOut, $Utf8NoBom)
    }
}

# 3. Copy web-shim runtime (keeps thumb-worker.js & vendor/* intact) & PWA manifest
$ShimOut = Join-Path $OutDir "web-shim"
New-Item -ItemType Directory -Force -Path $ShimOut | Out-Null
Copy-Item -Path (Join-Path $ShimDir "*") -Destination $ShimOut -Recurse -Force

$ManifestSrc = Join-Path $WebAppDir "manifest.json"
if (Test-Path $ManifestSrc) {
    Copy-Item -Path $ManifestSrc -Destination (Join-Path $OutDir "manifest.json") -Force
}

$AdminSrc = Join-Path $WebAppDir "admin.html"
if (Test-Path $AdminSrc) {
    Copy-Item -Path $AdminSrc -Destination (Join-Path $OutDir "admin.html") -Force
}

$BuildId = (Get-Date).ToUniversalTime().ToString("yyyyMMddHHmmss")

function Get-ShortHash([string]$FilePath) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.IO.File]::ReadAllBytes($FilePath)
        $hash = $sha.ComputeHash($bytes)
        return ([System.BitConverter]::ToString($hash).Replace("-", "").ToLowerInvariant()).Substring(0, 10)
    } finally {
        $sha.Dispose()
    }
}
$SwSrc = Join-Path $WebAppDir "sw.js"
if (Test-Path $SwSrc) {
    $SwText = [System.IO.File]::ReadAllText($SwSrc, [System.Text.Encoding]::UTF8)
    $SwText = $SwText.Replace("__BUILD_ID__", $BuildId)
    [System.IO.File]::WriteAllText((Join-Path $OutDir "sw.js"), $SwText, $Utf8NoBom)
}

# 3b. Pre-bake Bangumi season & shelf static JSON into dist/prebaked/ for instant 0ms first paint
$PrebakeScript = Join-Path $PSScriptRoot "prebake_bgm.mjs"
if (Test-Path $PrebakeScript) {
    try {
        node $PrebakeScript (Join-Path $OutDir "prebaked")
    } catch {
        Write-Warning "[build_web] prebake_bgm skipped: $_"
    }
}

# 3c. Pre-bake danmaku JSON into dist/prebaked/danmaku/（B站 + 巴哈，本机烤；缓存复用）
$DanmakuScript = Join-Path $PSScriptRoot "prebake_danmaku.mjs"
if ((Test-Path $DanmakuScript) -and (-not $env:MH_SKIP_DM_PREBAKE)) {
    try {
        node $DanmakuScript (Join-Path $OutDir "prebaked\danmaku")
    } catch {
        Write-Warning "[build_web] prebake_danmaku skipped: $_"
    }
}

$PrebakeCoverUrls = @()
$PrebakeDir = Join-Path $OutDir "prebaked"
$SeenCovers = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
foreach ($pbFile in @("bgm-season.json", "bgm-shelf.json")) {
    $pbPath = Join-Path $PrebakeDir $pbFile
    if (-not (Test-Path $pbPath)) { continue }
    try {
        $pbDoc = [System.IO.File]::ReadAllText($pbPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        $lists = @()
        if ($pbDoc.days) {
            foreach ($d in $pbDoc.days) { if ($d.items) { $lists += ,$d.items } }
        }
        if ($pbDoc.groups) {
            foreach ($g in @("recommend", "classic", "top")) {
                $grp = $pbDoc.groups.$g
                if ($grp -and $grp.items) { $lists += ,$grp.items }
            }
        }
        foreach ($lst in $lists) {
            foreach ($it in $lst) {
                $cv = [string]$it.cover
                if ($cv.StartsWith("/prebaked/covers/") -and $SeenCovers.Add($cv)) {
                    # 运行时 DPR 1~1.5 实际请求 m 档：preload/SW 预缓存与运行时选档对齐
                    $PrebakeCoverUrls += ("/prebaked/covers/m/" + $cv.Substring("/prebaked/covers/".Length))
                    if ($PrebakeCoverUrls.Count -ge 6) { break }
                }
            }
            if ($PrebakeCoverUrls.Count -ge 6) { break }
        }
    } catch { }
    if ($PrebakeCoverUrls.Count -ge 6) { break }
}

# 4. Bundle CSS (flatten style.css @imports + web-shim.css into 1 immutable file)
$CssParts = New-Object System.Text.StringBuilder
$StyleCssPath = Join-Path $DesktopWeb "style.css"
$StyleLines = [System.IO.File]::ReadAllLines($StyleCssPath, [System.Text.Encoding]::UTF8)
foreach ($line in $StyleLines) {
    if ($line -match '^\s*@import\s+["'']([^"'']+)["'']\s*;') {
        $rel = $Matches[1].Replace("/", "\")
        $impPath = Join-Path $DesktopWeb $rel
        if (-not (Test-Path $impPath)) { throw "Missing CSS import: $impPath" }
        [void]$CssParts.AppendLine("/* === $rel === */")
        [void]$CssParts.AppendLine([System.IO.File]::ReadAllText($impPath, [System.Text.Encoding]::UTF8))
    } elseif ($line.Trim() -ne "") {
        [void]$CssParts.AppendLine($line)
    }
}
$ShimCssPath = Join-Path $ShimDir "web-shim.css"
if (Test-Path $ShimCssPath) {
    [void]$CssParts.AppendLine("/* === web-shim.css === */")
    [void]$CssParts.AppendLine([System.IO.File]::ReadAllText($ShimCssPath, [System.Text.Encoding]::UTF8))
}
$CssTmpPath = Join-Path $OutDir "bundle.tmp.css"
[System.IO.File]::WriteAllText($CssTmpPath, $CssParts.ToString(), $Utf8NoBom)
& $EsbuildExe $CssTmpPath --minify --outfile=$CssTmpPath --allow-overwrite
if ($LASTEXITCODE -ne 0) { throw "esbuild minify failed for bundle.css" }
$CssHash = Get-ShortHash $CssTmpPath
$CssBundleName = "bundle-$CssHash.css"
$CssBundlePath = Join-Path $OutDir $CssBundleName
Move-Item -Force $CssTmpPath $CssBundlePath

$MobileCssName = ""
$MobileCssOrder = @(
    "mobile\css\01-base.css",
    "mobile\css\01b-base-canvas.css",
    "mobile\css\02-controls.css",
    "mobile\css\02b-controls-drawers.css",
    "mobile\css\03-library.css",
    "mobile\css\03b-library-sheets.css",
    "mobile\css\04-pages.css",
    "mobile\css\05-prefs.css",
    "mobile\css\05b-prefs-sections.css",
    "mobile\css\06-media.css"
)
$MobCssParts = New-Object System.Text.StringBuilder
foreach ($mcf in $MobileCssOrder) {
    $mcp = Join-Path $ShimDir $mcf
    if (-not (Test-Path $mcp)) { throw "Missing mobile CSS module: $mcp" }
    [void]$MobCssParts.AppendLine("/* === web-shim/$($mcf.Replace('\', '/')) === */")
    [void]$MobCssParts.AppendLine([System.IO.File]::ReadAllText($mcp, [System.Text.Encoding]::UTF8))
}
if ($MobCssParts.Length -gt 0) {
    $MobCssTmp = Join-Path $OutDir "mobile.tmp.css"
    [System.IO.File]::WriteAllText($MobCssTmp, $MobCssParts.ToString(), $Utf8NoBom)
    & $EsbuildExe $MobCssTmp --minify --outfile=$MobCssTmp --allow-overwrite
    if ($LASTEXITCODE -ne 0) { throw "esbuild minify failed for mobile CSS modules" }
    $MobCssHash = Get-ShortHash $MobCssTmp
    $MobileCssName = "mobile-$MobCssHash.css"
    Move-Item -Force $MobCssTmp (Join-Path $OutDir $MobileCssName)
}

# 5. Bundle web-shim JS (PC core -> web-shim-*.js; mobile/* -> mobile-*.js)
$ShimOrder = @(
    "idb.js",
    "device.js",
    "zip-stream.js",
    "image-pool.js",
    "thumb-queue.js",
    "ass-mkv.js",
    "ass-renderer.js",
    "online-bridge.js",
    "webdav.js",
    "sync-snapshot-core.js",
    "sync-manager.js",
    "vfs-mounts.js",
    "vfs-archive.js",
    "vfs-scan-manga.js",
    "vfs-scan-anime.js",
    "vfs.js",
    "surface-dom.js",
    "surface-open.js",
    "surface-cmd.js",
    "player-surface.js",
    "online-search.js",
    "online-onsrc.js",
    "online-detail.js",
    "online-anime.js",
    "virtual-core.js",
    "virtual-anime-helpers.js",
    "virtual-routes-core_cfg.js",
    "virtual-routes-vfs_lib.js",
    "virtual-routes-anime1.js",
    "virtual-routes-anime2.js",
    "virtual-routes-misc.js",
    "virtual-api.js",
    "boot-images.js",
    "boot-shim.js"
)
$ShimJs = New-Object System.Text.StringBuilder
$OnsrcSitesSrc = Join-Path $OnlineSeed "onsrc_sites.json"
if (-not (Test-Path $OnsrcSitesSrc)) { throw "Missing shared site registry: $OnsrcSitesSrc" }
$OnsrcSitesRaw = [System.IO.File]::ReadAllText($OnsrcSitesSrc, [System.Text.Encoding]::UTF8).Trim()
$null = $OnsrcSitesRaw | ConvertFrom-Json
[void]$ShimJs.AppendLine("/* === desktop/online_seed/onsrc_sites.json (SSOT) === */")
[void]$ShimJs.AppendLine("window.__MH_ONSRC_SITES = $OnsrcSitesRaw;")
foreach ($sf in $ShimOrder) {
    $sp = Join-Path $ShimDir $sf
    if (-not (Test-Path $sp)) { throw "Missing web-shim script: $sp" }
    [void]$ShimJs.AppendLine("/* === web-shim/$sf === */")
    [void]$ShimJs.AppendLine([System.IO.File]::ReadAllText($sp, [System.Text.Encoding]::UTF8))
    [void]$ShimJs.AppendLine(";")
}
$ShimTmpPath = Join-Path $OutDir "web-shim.tmp.js"
[System.IO.File]::WriteAllText($ShimTmpPath, $ShimJs.ToString(), $Utf8NoBom)

$MobileJsName = ""
$MobileJsOrder = @(
    "mobile\core.js",
    "mobile\gestures.js",
    "mobile\back-history.js",
    "mobile\back-stack.js",
    "mobile\chrome-sheets.js",
    "mobile\chrome-keyboard.js",
    "mobile\chrome.js",
    "mobile\look.js",
    "mobile\settings.js",
    "mobile\adjuster.js",
    "mobile\cards-sheet.js",
    "mobile\cards.js",
    "mobile\media.js",
    "mobile\detail.js",
    "mobile\index.js"
)
$MobJsParts = New-Object System.Text.StringBuilder
foreach ($mjf in $MobileJsOrder) {
    $mjp = Join-Path $ShimDir $mjf
    if (-not (Test-Path $mjp)) { throw "Missing mobile JS module: $mjp" }
    [void]$MobJsParts.AppendLine("/* === web-shim/$($mjf.Replace('\', '/')) === */")
    [void]$MobJsParts.AppendLine([System.IO.File]::ReadAllText($mjp, [System.Text.Encoding]::UTF8))
    [void]$MobJsParts.AppendLine(";")
}
if ($MobJsParts.Length -gt 0) {
    $MobJsTmp = Join-Path $OutDir "mobile.tmp.js"
    [System.IO.File]::WriteAllText($MobJsTmp, $MobJsParts.ToString(), $Utf8NoBom)
    & $EsbuildExe $MobJsTmp --minify --target=es2020 --outfile=$MobJsTmp --allow-overwrite
    if ($LASTEXITCODE -ne 0) { throw "esbuild minify failed for mobile JS modules" }
    node --check $MobJsTmp
    if ($LASTEXITCODE -ne 0) { throw "Syntax error in mobile JS modules" }
    $MobJsHash = Get-ShortHash $MobJsTmp
    $MobileJsName = "mobile-$MobJsHash.js"
    Move-Item -Force $MobJsTmp (Join-Path $OutDir $MobileJsName)
}

# 6. Split desktop JS into critical app-*.js and deferred lazy-*.js (exact index.html order preserved)
$LazySet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
@(
    "Sortable.min.js",
    "pinyin.js",
    "reader.js",
    "player/input.js",
    "player/extras.js",
    "player/danmaku-net.js",
    "player/danmaku-track.js",
    "player/danmaku.js",
    "player/stage.js",
    "player/menu-ui.js",
    "player/paint.js",
    "player/enhance-prompt.js",
    "player/menu-enh.js",
    "player/chapters-next.js",
    "player/danmaku-ui.js",
    "player/look.js",
    "player/keys.js",
    "player/context-menu.js",
    "player/dom-bind.js",
    "player-dock-onsrc.js",
    "player-dock.js",
    "wizard/steps.js",
    "wizard/cloud.js",
    "wizard/bind.js",
    "wizard.js",
    "dev-qa-hud.js",
    "selfcheck.js"
) | ForEach-Object { [void]$LazySet.Add($_) }

$IndexPath = Join-Path $OutDir "index.html"
$Html = [System.IO.File]::ReadAllText($IndexPath, [System.Text.Encoding]::UTF8)

$ScriptMatches = [regex]::Matches($Html, '<script\s+src="/([^"]+)"\s*></script>')
$AppJs = New-Object System.Text.StringBuilder
$LazyJs = New-Object System.Text.StringBuilder
$AppScripts = @()
foreach ($m in $ScriptMatches) {
    $rel = $m.Groups[1].Value
    if ($rel -eq "veil.js") { continue }
    $fp = Join-Path $DesktopWeb ($rel.Replace("/", "\"))
    if (-not (Test-Path $fp)) { throw "Missing desktop script referenced in index.html: $fp" }
    $AppScripts += $m.Value
    $targetSb = if ($LazySet.Contains($rel)) { $LazyJs } else { $AppJs }
    [void]$targetSb.AppendLine("/* === $rel === */")
    [void]$targetSb.AppendLine([System.IO.File]::ReadAllText($fp, [System.Text.Encoding]::UTF8))
    [void]$targetSb.AppendLine(";")
}
$AppTmpPath = Join-Path $OutDir "app.tmp.js"
[System.IO.File]::WriteAllText($AppTmpPath, $AppJs.ToString(), $Utf8NoBom)

$LazyTmpPath = Join-Path $OutDir "lazy.tmp.js"
[System.IO.File]::WriteAllText($LazyTmpPath, $LazyJs.ToString(), $Utf8NoBom)

# Minify & syntax-check generated JS bundles with esbuild + node --check
foreach ($bp in @($ShimTmpPath, $AppTmpPath, $LazyTmpPath)) {
    & $EsbuildExe $bp --minify --target=es2020 --outfile=$bp --allow-overwrite
    if ($LASTEXITCODE -ne 0) { throw "esbuild minify failed for $bp" }
    node --check $bp
    if ($LASTEXITCODE -ne 0) { throw "Syntax error in $bp" }
}
$ShimBundleName = "web-shim-$(Get-ShortHash $ShimTmpPath).js"
$ShimBundlePath = Join-Path $OutDir $ShimBundleName
Move-Item -Force $ShimTmpPath $ShimBundlePath

$AppBundleName = "app-$(Get-ShortHash $AppTmpPath).js"
$AppBundlePath = Join-Path $OutDir $AppBundleName
Move-Item -Force $AppTmpPath $AppBundlePath

$LazyBundleName = "lazy-$(Get-ShortHash $LazyTmpPath).js"
$LazyBundlePath = Join-Path $OutDir $LazyBundleName
Move-Item -Force $LazyTmpPath $LazyBundlePath

# 6b. Extract lossless 128x128 PNG frame directly from desktop/web/icon.ico (crisp on HiDPI, 4.3x smaller than 98KB .ico)
$IconHref = "/icon.ico"
$IcoSrc = Join-Path $DesktopWeb "icon.ico"
$PngDst = Join-Path $OutDir "icon-128.png"
if (Test-Path $IcoSrc) {
    try {
        $icoBytes = [System.IO.File]::ReadAllBytes($IcoSrc)
        $cnt = [System.BitConverter]::ToUInt16($icoBytes, 4)
        $pickedOff = -1
        $pickedSz = 0
        for ($i = 0; $i -lt $cnt; $i++) {
            $eOff = 6 + ($i * 16)
            $w = $icoBytes[$eOff]; if ($w -eq 0) { $w = 256 }
            $h = $icoBytes[$eOff + 1]; if ($h -eq 0) { $h = 256 }
            $sz = [System.BitConverter]::ToInt32($icoBytes, $eOff + 8)
            $off = [System.BitConverter]::ToInt32($icoBytes, $eOff + 12)
            $isPng = ($off + 4 -le $icoBytes.Length) -and ($icoBytes[$off] -eq 0x89) -and ($icoBytes[$off + 1] -eq 0x50) -and ($icoBytes[$off + 2] -eq 0x4E) -and ($icoBytes[$off + 3] -eq 0x47)
            if ($isPng -and ($w -eq 128 -or ($pickedOff -lt 0 -and $w -ge 64))) {
                $pickedOff = $off
                $pickedSz = $sz
                if ($w -eq 128) { break }
            }
        }
        if ($pickedOff -ge 0 -and $pickedSz -gt 0) {
            $pngBytes = New-Object byte[] $pickedSz
            [System.Buffer]::BlockCopy($icoBytes, $pickedOff, $pngBytes, 0, $pickedSz)
            [System.IO.File]::WriteAllBytes($PngDst, $pngBytes)
            $IconHref = "/icon-128.png"
            # Generate 192x192 and 512x512 PWA icons and remove 98KB icon.ico
            try {
                python -c "from PIL import Image; im=Image.open(r'$PngDst').convert('RGBA'); im.resize((192,192), Image.Resampling.LANCZOS).save(r'$(Join-Path $OutDir 'icon-192.png')'); im.resize((512,512), Image.Resampling.LANCZOS).save(r'$(Join-Path $OutDir 'icon-512.png')')" 2>$null
            } catch { }
            if (-not (Test-Path (Join-Path $OutDir 'icon-192.png')) -or -not (Test-Path (Join-Path $OutDir 'icon-512.png'))) {
                try {
                    Add-Type -AssemblyName System.Drawing
                    $srcImg = [System.Drawing.Image]::FromFile($PngDst)
                    foreach ($isz in 192, 512) {
                        $bmp = New-Object System.Drawing.Bitmap($isz, $isz)
                        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
                        $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                        $gfx.DrawImage($srcImg, 0, 0, $isz, $isz)
                        $bmp.Save((Join-Path $OutDir "icon-$isz.png"), [System.Drawing.Imaging.ImageFormat]::Png)
                        $gfx.Dispose()
                        $bmp.Dispose()
                    }
                    $srcImg.Dispose()
                } catch {
                    Write-Warning "[build_web] PWA icon resize failed: $_"
                }
            }
            $global:LASTEXITCODE = 0
            $IcoOut = Join-Path $OutDir "icon.ico"
            if (Test-Path $IcoOut) { Remove-Item -Force $IcoOut }
        }
    } catch {
        Write-Warning "[build_web] icon-128.png extraction skipped: $_"
    }
}

# 7. Inline synchronous /veil.js & rewrite dist/index.html to use deferred parallel bundles
$VeilInline = @"
<script>
(function () {
  var fallback = { bg: '#0d1524', accent: '#4fc3f7', tone: 'dark', darkMode: true };
  try {
    var raw = localStorage.getItem('mh_web_look') || localStorage.getItem('look');
    var local = raw ? JSON.parse(raw) : null;
    var sd = window.MH_SITE_DEFAULTS;
    var isMob = false;
    try {
      var nav = navigator || {};
      var ua = nav.userAgent || '';
      var mm = window.matchMedia ? window.matchMedia.bind(window) : null;
      isMob = !!(
        (nav.userAgentData && nav.userAgentData.mobile === true) ||
        /iPhone|iPod|Windows Phone|BlackBerry|Mobile Safari|Android.*Mobile|HarmonyOS.*Phone|\bMobile\b|iPad|Tablet|Android(?!.*Mobile)/i.test(ua) ||
        ((/Macintosh/i.test(ua) || nav.platform === 'MacIntel') && (Number(nav.maxTouchPoints) || 0) > 1) ||
        (mm && mm('(pointer: coarse)').matches && mm('(hover: none)').matches) ||
        (window.innerWidth > 0 && window.innerWidth <= 768)
      );
    } catch (e2) { }
    if (isMob) {
      if ("$MobileCssName") {
        var mc = document.createElement('link');
        mc.rel = 'stylesheet';
        mc.href = '/$MobileCssName';
        document.head.appendChild(mc);
      }
      if ("$MobileJsName") {
        var ms = document.createElement('script');
        ms.async = false;
        ms.defer = true;
        ms.src = '/$MobileJsName';
        document.head.appendChild(ms);
      }
    }
    var slot = (sd && isMob && sd.mobile && sd.mobile.look) ? sd.mobile : sd;
    var site = slot && slot.look;
    window.MH_LOOK = (local && local.bg) ? local : ((site && site.bg) ? site : fallback);
    if (sd && !local) {
      var isMobSlot = (slot !== sd);
      var wHas = (isMobSlot && slot.bgFrom === 'desktop') ? !!sd.hasBg : !!(slot && slot.hasBg);
      var wVer = (isMobSlot && slot.bgFrom === 'desktop') ? sd.bgVersion : (slot && slot.bgVersion);
      var wMob = isMobSlot && slot.bgFrom !== 'desktop';
      if (wHas && wVer) {
        var lnk = document.createElement('link');
        lnk.rel = 'preload';
        lnk.as = 'image';
        lnk.fetchPriority = 'high';
        lnk.href = '/api/site-defaults/bg?v=' + encodeURIComponent(String(wVer)) + (wMob ? '&profile=mobile' : '');
        document.head.appendChild(lnk);
      }
    }
  } catch (e) {
    window.MH_LOOK = fallback;
  }
})();
</script>
"@

if ($Html -notmatch '</head>') {
    throw "Invalid index.html: missing </head> tag"
}

$Patched = $Html.Replace('<link rel="stylesheet" href="/style.css">', "<link rel=`"stylesheet`" href=`"/$CssBundleName`">")
$Patched = $Patched.Replace('<meta name="viewport" content="width=device-width,initial-scale=1">', '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' + "`n" + '<meta name="mobile-web-app-capable" content="yes">' + "`n" + '<meta name="apple-mobile-web-app-capable" content="yes">')
$Patched = $Patched.Replace('<script src="/veil.js"></script>', $VeilInline)
if ($IconHref -ne "/icon.ico") {
    $Patched = $Patched.Replace('src="/icon.ico"', "src=`"$IconHref`"")
}

$PreloadCoverTags = ""
$TopPreloadCount = [Math]::Min(6, $PrebakeCoverUrls.Count)
for ($pi = 0; $pi -lt $TopPreloadCount; $pi++) {
    $PreloadCoverTags += "<link rel=`"preload`" as=`"image`" href=`"$($PrebakeCoverUrls[$pi])`">`n"
}
$PrefetchJsonScript = '<script>(function(){var p=window.__MH_PREFETCH=window.__MH_PREFETCH||{};["/prebaked/bgm-season.json","/prebaked/bgm-shelf.json"].forEach(function(u){p[u]=fetch(u,{cache:"default"}).then(function(r){return r&&r.ok?r.json():null;}).catch(function(){return null;});});})();</script>'

$HeadInject = @"
<link rel="icon" type="image/png" href="$IconHref">
<link rel="manifest" href="/manifest.json">
$PreloadCoverTags$PrefetchJsonScript
<script>window.__MH_LAZY="/$LazyBundleName";</script>
<script defer src="/$ShimBundleName"></script>
<script defer src="/$AppBundleName"></script>
</head>
"@
$Patched = $Patched -replace '</head>', $HeadInject

# Remove individual desktop <script> tags (already loaded via deferred app/lazy bundles)
foreach ($tag in $AppScripts) {
    $Patched = $Patched.Replace($tag, "")
}
[System.IO.File]::WriteAllText($IndexPath, $Patched, $Utf8NoBom)

# 7b. Remove redundant unbundled desktop JS/CSS sources from dist/ (keep runtime workers, vendor, assets)
$DesktopLazyFiles = @("Sortable.min.js", "pinyin.js")
Get-ChildItem -Path $OutDir -File -Filter "*.js" | Where-Object {
    $_.Name -notin (@($ShimBundleName, $AppBundleName, $LazyBundleName, $MobileJsName, "look-core.js", "sw.js") + $DesktopLazyFiles)
} | ForEach-Object { [System.IO.File]::Delete($_.FullName) }
foreach ($lf in $DesktopLazyFiles) {
    if (-not (Test-Path (Join-Path $OutDir $lf))) {
        throw "build_web 暂存产物缺少按需脚本：$lf"
    }
}
Get-ChildItem -Path $OutDir -File -Filter "*.css" | Where-Object {
    $_.Name -notin @($CssBundleName, $MobileCssName)
} | ForEach-Object { [System.IO.File]::Delete($_.FullName) }
foreach ($sub in @("css", "player")) {
    $subPath = Join-Path $OutDir $sub
    if (Test-Path $subPath) { [System.IO.Directory]::Delete($subPath, $true) }
}
Get-ChildItem -Path $ShimOut -File | Where-Object {
    $_.Name -ne "thumb-worker.js"
} | ForEach-Object { [System.IO.File]::Delete($_.FullName) }
$ShimMobOut = Join-Path $ShimOut "mobile"
if (Test-Path $ShimMobOut) { [System.IO.Directory]::Delete($ShimMobOut, $true) }

# Update sw.js with exact content-hashed bundle names & top prebaked covers (m tier, aligned with runtime)
$SwOutPath = Join-Path $OutDir "sw.js"
if (Test-Path $SwOutPath) {
    $PrecacheCoversJs = ($PrebakeCoverUrls | ForEach-Object { "  '$_'," }) -join "`n"
    $SwFinal = [System.IO.File]::ReadAllText($SwOutPath, [System.Text.Encoding]::UTF8)
    $SwFinal = $SwFinal.Replace("__BUNDLE_CSS__", $CssBundleName).Replace("__WEB_SHIM_JS__", $ShimBundleName).Replace("__APP_JS__", $AppBundleName).Replace("__LAZY_JS__", $LazyBundleName).Replace("__MOBILE_CSS__", $MobileCssName).Replace("__MOBILE_JS__", $MobileJsName).Replace("__PRECACHE_COVERS__", $PrecacheCoversJs)
    [System.IO.File]::WriteAllText($SwOutPath, $SwFinal, $Utf8NoBom)
}

# 8. Write Cloudflare Pages _headers for long-term immutable caching of bundles
$HeadersContent = @"
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: SAMEORIGIN
  Content-Security-Policy: default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https:; img-src 'self' http: https: data: blob:; media-src 'self' http: https: blob:; font-src 'self' data: https:; connect-src 'self' http: https: ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'
  Strict-Transport-Security: max-age=15552000
  Permissions-Policy: camera=(), microphone=(), geolocation=()

/bundle-*.css
  Cache-Control: public, max-age=31536000, immutable

/mobile-*.css
  Cache-Control: public, max-age=31536000, immutable

/mobile-*.js
  Cache-Control: public, max-age=31536000, immutable

/web-shim-*.js
  Cache-Control: public, max-age=31536000, immutable

/app-*.js
  Cache-Control: public, max-age=31536000, immutable

/lazy-*.js
  Cache-Control: public, max-age=31536000, immutable

/web-shim/vendor/*
  Cache-Control: public, max-age=31536000, immutable

/onsrc_sites.json
  Cache-Control: public, max-age=600, stale-while-revalidate=3600

/online_seed/*
  Cache-Control: public, max-age=604800

/prebaked/covers/*
  Cache-Control: public, max-age=604800, stale-while-revalidate=604800

/prebaked/danmaku/*
  Cache-Control: public, max-age=604800, stale-while-revalidate=604800

/prebaked/bgm-season.json
  Cache-Control: public, max-age=600, stale-while-revalidate=3600

/prebaked/bgm-shelf.json
  Cache-Control: public, max-age=600, stale-while-revalidate=3600

/icon-128.png
  Cache-Control: public, max-age=86400

/index.html
  Cache-Control: no-cache

/admin.html
  Cache-Control: no-cache

/sw.js
  Cache-Control: no-cache
"@
[System.IO.File]::WriteAllText((Join-Path $OutDir "_headers"), $HeadersContent, $Utf8NoBom)

# 8b. 只让动态路由进 Functions：静态资源（JS/CSS/预烤封面等约 4700 个文件）直接由 Pages 静态层返回，
# 不消耗 Workers 请求额度；否则爬虫扫一遍静态资源就会把 Functions 免费额度打满。
$RoutesContent = @"
{
  "version": 1,
  "include": ["/", "/index.html", "/api/*", "/enhance/*"],
  "exclude": []
}
"@
[System.IO.File]::WriteAllText((Join-Path $OutDir "_routes.json"), $RoutesContent, $Utf8NoBom)

# 8c. robots.txt：禁止爬虫扫接口、管理页、插帧包与预烤资源，降低被刷请求的概率。
$RobotsContent = @"
User-agent: *
Disallow: /api/
Disallow: /admin.html
Disallow: /enhance/
Disallow: /prebaked/
"@
[System.IO.File]::WriteAllText((Join-Path $OutDir "robots.txt"), $RobotsContent, $Utf8NoBom)

$CssKB = [math]::Round((Get-Item (Join-Path $OutDir $CssBundleName)).Length / 1KB, 1)
$ShimKB = [math]::Round((Get-Item $ShimBundlePath).Length / 1KB, 1)
$AppKB = [math]::Round((Get-Item $AppBundlePath).Length / 1KB, 1)
$LazyKB = [math]::Round((Get-Item $LazyBundlePath).Length / 1KB, 1)
$FileCount = (Get-ChildItem -Path $OutDir -Recurse -File).Count
Write-Host "[build_web] Assembled $FileCount files into $OutDir (bundles: $CssBundleName ${CssKB}KB, $ShimBundleName ${ShimKB}KB, $AppBundleName ${AppKB}KB, $LazyBundleName ${LazyKB}KB)" -ForegroundColor Green
