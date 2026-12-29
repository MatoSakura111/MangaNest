# MangaNest 桌面端日常更新脚本（路径 A）
# 自动判定是否需要重编 release exe，组装并部署自用版与纯净版，默认收尾启动自用版。

param(
    [switch]$SkipBuild,
    [switch]$ForceBuild,
    [switch]$NoLaunch,
    [switch]$DryRun,
    # 默认在验证通过后自动优雅关闭运行中的 MangaNest* 再组装/部署/重启；指定 -NoClose 才恢复“运行中报错”旧行为。
    [switch]$NoClose,
    # 显式声明本次改动范围：frontend 强制不重编 Rust；auto 按未提交 diff 推断。
    [ValidateSet("auto", "frontend", "rust")]
    [string]$Kind = "auto",
    # 日常快速更新：只更新自用版（除非 -AlsoClean）、走 -CodeOnly、跳过预烘焙与 data 复制；
    # Rust 改动默认用 dev-opt profile，传 -FullRelease 可改用正式 release profile。
    [switch]$Fast,
    [switch]$AlsoClean,
    [switch]$FullRelease,
    # 里程碑统一验收：本批次改动在构建前只跑一次 verify.py --milestone；非 -Fast 标准路径默认开启。
    # -Fast 预览迭代默认只跑秒级 --changed（不跑测试套件），可用 -Milestone 显式指定本次为里程碑。
    [switch]$Milestone,
    [switch]$SkipVerify,
    [string]$FullTarget = "D:\MangaNest\MangaNest-3.0.0",
    [string]$CleanTarget = "D:\MangaNest\MangaNest-3.0.0-纯净版",
    [string]$FullData = "D:\MangaNest\MangaNest-3.0.0\data"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$BuildScript = Join-Path $PSScriptRoot "build.ps1"
$DeployScript = Join-Path $PSScriptRoot "deploy.ps1"

if ($SkipBuild -and $ForceBuild) {
    throw "不能同时指定 -SkipBuild 与 -ForceBuild。"
}

function Test-RustChanged([string]$RepoRoot) {
    $patterns = @("desktop/crates/", "desktop/src-tauri/", "desktop/Cargo.toml", "desktop/Cargo.lock")
    $changed = New-Object System.Collections.Generic.List[string]
    Push-Location $RepoRoot
    try {
        foreach ($cmd in @(
            @("diff", "--name-only"),
            @("diff", "--cached", "--name-only"),
            @("ls-files", "--others", "--exclude-standard")
        )) {
            $lines = @(& git @cmd 2>$null)
            foreach ($line in $lines) {
                if ($line) { $changed.Add($line.Replace("\", "/")) }
            }
        }
    } finally {
        Pop-Location
    }
    foreach ($file in $changed) {
        foreach ($p in $patterns) {
            if ($file.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase)) {
                return $true
            }
        }
    }
    return $false
}

$updateClean = (-not $Fast) -or [bool]$AlsoClean

$needBuild = $true
if ($ForceBuild) {
    $needBuild = $true
    $reason = "指定了 -ForceBuild"
} elseif ($SkipBuild) {
    $needBuild = $false
    $reason = "指定了 -SkipBuild"
} elseif ($Kind -eq "frontend") {
    $needBuild = $false
    $reason = "指定 -Kind frontend，跳过 cargo build"
} elseif ($Kind -eq "rust") {
    $needBuild = $true
    $reason = "指定 -Kind rust，重编 Rust"
} else {
    $rustDirty = Test-RustChanged $Root
    $needBuild = $rustDirty
    $reason = if ($rustDirty) { "检测到 Rust/Tauri/Cargo 改动（跨阶段残留请用 -Kind 显式声明）" } else { "未检测到 Rust/Tauri/Cargo 改动，自动跳过 cargo build" }
}

# 仅在真正重编 Rust 的 Fast 构建下使用 dev-opt；纯前端/跳过重编复用现有 release 二进制，避免要求 dev-opt 已编译。
$profileArgs = @("-Release")
if ($needBuild -and $Fast -and -not $FullRelease) { $profileArgs = @("-BuildProfile", "dev-opt") }

# 正式路径不复用上次 -Fast 组装留下的 dev-opt 产物，避免 dev-opt 二进制混入正式交付。
if (-not $Fast -and -not $needBuild -and -not $ForceBuild) {
    $lastBuildTxt = Join-Path $Root "dist-full\BUILD.txt"
    if (Test-Path $lastBuildTxt) {
        $lastProfileLine = Get-Content $lastBuildTxt -Encoding UTF8 | Where-Object { $_ -like "profile=*" } | Select-Object -First 1
        if ($lastProfileLine -and $lastProfileLine -ne "profile=release") {
            $needBuild = $true
            $reason = "上次组装为非正式 profile（$lastProfileLine），正式路径强制重编 release"
        }
    }
}

$fullBuildArgs = @("-ExecutionPolicy", "Bypass", "-File", $BuildScript) + $profileArgs + @("-Full", "-FullData", $FullData)
if (-not $needBuild) { $fullBuildArgs += "-SkipBuild" }
if ($Fast) { $fullBuildArgs += @("-SkipPrebake", "-SkipDataStage") }
$cleanBuildArgs = @("-ExecutionPolicy", "Bypass", "-File", $BuildScript) + $profileArgs + @("-Clean", "-SkipBuild", "-FullData", $FullData)
if ($Fast) { $cleanBuildArgs += @("-SkipPrebake", "-SkipDataStage") }
$fullDeployArgs = @("-ExecutionPolicy", "Bypass", "-File", $DeployScript, "-Edition", "full", "-Target", $FullTarget)
$cleanDeployArgs = @("-ExecutionPolicy", "Bypass", "-File", $DeployScript, "-Edition", "clean", "-Target", $CleanTarget)
if ($Fast) {
    $fullDeployArgs += "-CodeOnly"
    $cleanDeployArgs += "-CodeOnly"
    if (-not $needBuild) {
        $fullDeployArgs += "-NoExe"
        $cleanDeployArgs += "-NoExe"
    }
}
$launchExe = Join-Path $FullTarget "MangaNest-自用版.exe"

Write-Host "== 路径 A 更新计划 ==" -ForegroundColor Cyan
$doMilestoneVerify = ($Milestone -or (-not $Fast)) -and (-not $SkipVerify)
$doFastChangedCheck = (-not $doMilestoneVerify) -and (-not $SkipVerify)
Write-Host ("  验证批次：{0}" -f $(if ($doMilestoneVerify) { "里程碑统一验证 --milestone（本批次一次）" } elseif ($doFastChangedCheck) { "日常秒检 --changed（无测试套件）" } else { "跳过验证（-SkipVerify）" }))
Write-Host ("  模式：{0}" -f $(if ($Fast) { "Fast 日常快更（CodeOnly + SkipPrebake + SkipDataStage）" } else { "标准完整交付" }))
Write-Host ("  构建决策：{0}（{1}）" -f $(if ($needBuild) { "执行 cargo build（" + ($profileArgs -join ' ') + "）" } else { "跳过 build" }), $reason)
if (-not $NoClose) {
    Write-Host "  （将自动优雅关闭运行中的 MangaNest* 进程；传 -NoClose 则改为检测到运行即报错）" -ForegroundColor DarkGray
}
Write-Host "  1. powershell $($fullBuildArgs -join ' ')"
if ($updateClean) { Write-Host "  2. powershell $($cleanBuildArgs -join ' ')" }
Write-Host "  3. powershell $($fullDeployArgs -join ' ')"
if ($updateClean) { Write-Host "  4. powershell $($cleanDeployArgs -join ' ')" } else { Write-Host "  - 纯净版本次不同步（传 -AlsoClean 可一并更新）" -ForegroundColor DarkGray }
if (-not $NoLaunch) {
    Write-Host "  5. 启动 $launchExe"
} else {
    Write-Host "  5. -NoLaunch：跳过启动" -ForegroundColor DarkGray
}

if ($DryRun) {
    Write-Host "[DryRun] 仅打印计划，未执行构建/部署/启动。" -ForegroundColor Green
    return
}

if ($SkipVerify -and $Milestone) { throw "不能同时指定 -SkipVerify 与 -Milestone。" }

$VerifyScript = Join-Path $PSScriptRoot "verify.py"
if ($doMilestoneVerify) {
    Write-Host "== 里程碑统一验证（本批次只跑这一次） ==" -ForegroundColor Cyan
    & python $VerifyScript --milestone
    if ($LASTEXITCODE -ne 0) { throw "里程碑统一验证未通过（exit=$LASTEXITCODE），已中止部署。" }
} elseif ($doFastChangedCheck) {
    Write-Host "== 日常秒级静态检查（--changed，不跑测试套件） ==" -ForegroundColor Cyan
    & python $VerifyScript --changed
    if ($LASTEXITCODE -ne 0) { throw "日常静态检查未通过（exit=$LASTEXITCODE），已中止部署。" }
}

if ($NoClose) {
    $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "MangaNest*" })
    if ($running.Count -gt 0) {
        $names = ($running | ForEach-Object { "$($_.ProcessName)($($_.Id))" }) -join ", "
        throw "MangaNest 正在运行：$names。指定 -NoClose 时请先手动关闭后再运行 update_desktop.ps1。"
    }
} else {
    $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "MangaNest*" })
    if ($running.Count -gt 0) {
        $running | ForEach-Object { try { $null = $_.CloseMainWindow() } catch {} }
        $deadline = (Get-Date).AddSeconds(8)
        while ((Get-Date) -lt $deadline -and (@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "MangaNest*" }).Count -gt 0)) {
            Start-Sleep -Milliseconds 400
        }
        $still = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "MangaNest*" })
        if ($still.Count -gt 0) {
            $still | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 1500
        }
        $closed = ($running | ForEach-Object { "$($_.ProcessName)($($_.Id))" }) -join ", "
        Write-Host ("已自动关闭运行中的 MangaNest 进程：{0}；部署完成后按 -NoLaunch 决定是否重启。" -f $closed) -ForegroundColor Yellow
    }
}

Write-Host "== 组装自用版 ==" -ForegroundColor Cyan
& pwsh @fullBuildArgs
if ($LASTEXITCODE -ne 0) { throw "自用版 build.ps1 失败（exit=$LASTEXITCODE）" }

if ($updateClean) {
    Write-Host "== 组装纯净版（复用同一 exe） ==" -ForegroundColor Cyan
    & pwsh @cleanBuildArgs
    if ($LASTEXITCODE -ne 0) { throw "纯净版 build.ps1 失败（exit=$LASTEXITCODE）" }
}

Write-Host "== 部署自用版 ==" -ForegroundColor Cyan
& pwsh @fullDeployArgs
if ($LASTEXITCODE -ne 0) { throw "自用版 deploy.ps1 失败（exit=$LASTEXITCODE）" }

if ($updateClean) {
    Write-Host "== 部署纯净版 ==" -ForegroundColor Cyan
    & pwsh @cleanDeployArgs
    if ($LASTEXITCODE -ne 0) { throw "纯净版 deploy.ps1 失败（exit=$LASTEXITCODE）" }
}

if (-not $NoLaunch) {
    if (-not (Test-Path $launchExe)) { throw "部署完成但找不到启动文件：$launchExe" }
    Write-Host "== 启动自用版 ==" -ForegroundColor Green
    Start-Process -FilePath $launchExe -WorkingDirectory $FullTarget | Out-Null
}

Write-Host "路径 A 更新完成。" -ForegroundColor Green
