# MangaNest 隔离预览：只编 mh-server（不编 Tauri 壳），用隔离 data 直连源码 web 目录。
# 前端改动刷新浏览器即生效；Rust 服务端改动重跑本脚本即重启预览，不影响正式安装版软件。

param(
    # 预览专用数据目录（禁止指向任何正式安装目录的 data）；默认放在构建临时目录下。
    [string]$DataDir = "",
    # 监听端口；0 表示自动挑选空闲端口。
    [int]$Port = 0,
    # 构建 profile：默认 dev-opt（opt-level=2 + thin LTO + 16 codegen-units + 增量编译，避免 debug 巨型二进制与 fat-LTO 慢链接）。
    [ValidateSet("dev-opt", "debug", "release")]
    [string]$Profile = "dev-opt",
    # 兼容旧参数：等价于 -Profile release（fat LTO 正式发布配置）。
    [switch]$Release,
    # 只停止由本脚本启动的预览进程。
    [switch]$Stop,
    # 预览就绪后自动打开浏览器。
    [switch]$Open,
    # 自定义 web 静态目录，默认直接读源码 desktop/web。
    [string]$WebDir = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$StateRoot = "D:\MangaNest\manganest-build\tmp\dev-preview"
if (-not (Test-Path $StateRoot)) { New-Item -ItemType Directory -Path $StateRoot -Force | Out-Null }
$StateFile = Join-Path $StateRoot "preview-state.json"
$StdoutLog = Join-Path $StateRoot "preview-stdout.txt"
$StderrLog = Join-Path $StateRoot "preview-stderr.txt"

function Stop-PreviewFromState {
    if (-not (Test-Path -LiteralPath $StateFile)) {
        Write-Host "没有本脚本记录的预览状态文件，无需停止。"
        return
    }
    $st = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($st.pid) {
        $proc = Get-Process -Id ([int]$st.pid) -ErrorAction SilentlyContinue
        if ($proc) {
            if ($proc.ProcessName -ne "mh-server") {
                throw "状态文件记录的 PID $($st.pid) 当前不是 mh-server（实际为 $($proc.ProcessName)），拒绝结束。"
            }
            Stop-Process -Id $proc.Id -Force
            $proc.WaitForExit(10000) | Out-Null
            Write-Host "已停止预览进程 mh-server（PID $($proc.Id)）。"
        } else {
            Write-Host "预览进程已不在运行。"
        }
    }
    # 顺带清理启动时的隐藏 cmd 重定向壳（正常在 mh-server 退出后自动退出）
    if ($st.launcherPid) {
        $launcher = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$st.launcherPid)" -ErrorAction SilentlyContinue
        if ($launcher -and $launcher.Name -eq "cmd.exe" -and $launcher.CommandLine -like "*$StateRoot*") {
            Stop-Process -Id $launcher.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
    Remove-Item -LiteralPath $StateFile -Force
}

if ($Stop) {
    Stop-PreviewFromState
    return
}

if ($DataDir) {
    $DataDirFull = [System.IO.Path]::GetFullPath($DataDir)
} else {
    $DataDirFull = Join-Path $StateRoot "data"
}
$forbidden = @(
    "D:\MangaNest\MangaNest-3.0.0\data",
    (Join-Path $env:LOCALAPPDATA "MangaNest\data"),
    "D:\MangaNest\MangaNest-3.0.0-纯净版\data",
    (Join-Path $Root "dist-full\data"),
    (Join-Path $Root "data")
)
foreach ($f in $forbidden) {
    $ff = [System.IO.Path]::GetFullPath($f).TrimEnd('\')
    if ($DataDirFull.TrimEnd('\') -eq $ff -or $DataDirFull.StartsWith($ff + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "禁止将预览数据目录指向正式或分发 data：$DataDirFull（请使用隔离临时目录）"
    }
}

if ($WebDir) {
    $WebDirFull = [System.IO.Path]::GetFullPath($WebDir)
} else {
    $WebDirFull = Join-Path $Root "desktop\web"
}
if (-not (Test-Path (Join-Path $WebDirFull "index.html"))) { throw "web 目录缺少 index.html：$WebDirFull" }

# 重启前先停掉上一次由本脚本启动的预览，避免旧进程占端口或锁 exe。
Stop-PreviewFromState

$profDir = if ($Release) { "release" } else { $Profile }
$mingwCmd = Get-Command "x86_64-w64-mingw32-gcc.exe" -ErrorAction SilentlyContinue
$mingwBin = if ($mingwCmd) { Split-Path $mingwCmd.Source } elseif (Test-Path "D:\mingw64\bin\x86_64-w64-mingw32-gcc.exe") { "D:\mingw64\bin" } else { "" }
if (-not $mingwBin) { throw "找不到 MinGW-w64 gcc，无法编译 mh-server；请先确认 D:\mingw64\bin 存在。" }
$env:PATH = "$mingwBin;$env:PATH"

$buildSw = [System.Diagnostics.Stopwatch]::StartNew()
Write-Host "== 编译 mh-server（不编 Tauri 壳，profile=$profDir） ==" -ForegroundColor Cyan
Push-Location (Join-Path $Root "desktop")
try {
    if ($profDir -eq "debug") {
        cargo build -p mh-server --bin mh-server
    } else {
        cargo build --profile $profDir -p mh-server --bin mh-server
    }
    if ($LASTEXITCODE -ne 0) { throw "cargo build mh-server 失败（exit=$LASTEXITCODE）" }
} finally {
    Pop-Location
}
$buildSw.Stop()
Write-Host ("编译耗时：{0:N1}s（profile={1}）" -f $buildSw.Elapsed.TotalSeconds, $profDir)

$exe = Join-Path $Root "desktop\target\x86_64-pc-windows-gnu\$profDir\mh-server.exe"
if (-not (Test-Path $exe)) { throw "找不到编译产物：$exe" }

if (-not (Test-Path (Join-Path $DataDirFull "config.json"))) {
    New-Item -ItemType Directory -Path $DataDirFull -Force | Out-Null
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $DataDirFull "config.json"), "{`"scanOnStart`":false}`n", $utf8NoBom)
}

if ($Port -le 0) {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $Port = $listener.LocalEndpoint.Port
    $listener.Stop()
}

$startSw = [System.Diagnostics.Stopwatch]::StartNew()
# 关键：不要用 Start-Process -RedirectStandardOutput 启动常驻预览进程——它会让子进程继承
# 父 PowerShell 的 stdout/stderr 匿名管道写句柄，导致调用方执行 `... | Out-String` 时永远等不到 EOF。
# 改为由 WMI（WmiPrvSE.exe）拉起隐藏 cmd 壳做文件重定向，子进程完全不继承本会话任何句柄。
$startupInfo = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$innerArgs = '"{0}" --web "{1}" --data "{2}" --port {3}' -f $exe, $WebDirFull, $DataDirFull, $Port
$cmdLine = 'cmd.exe /d /s /c "' + $innerArgs + ' 1>"' + $StdoutLog + '" 2>"' + $StderrLog + '""'
$create = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $cmdLine
    CurrentDirectory = $Root
    ProcessStartupInformation = $startupInfo
}
if ($create.ReturnValue -ne 0) { throw "Win32_Process.Create 启动预览失败（ReturnValue=$($create.ReturnValue)）" }
$cmdPid = [int]$create.ProcessId

$procId = 0
$pidDeadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $pidDeadline) {
    $child = Get-CimInstance Win32_Process -Filter "ParentProcessId = $cmdPid AND Name = 'mh-server.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and ([string]::Equals($_.ExecutablePath, $exe, [System.StringComparison]::OrdinalIgnoreCase)) } |
        Select-Object -First 1
    if ($child) { $procId = [int]$child.ProcessId; break }
    Start-Sleep -Milliseconds 100
}
if ($procId -le 0) {
    Stop-Process -Id $cmdPid -Force -ErrorAction SilentlyContinue
    throw "未找到新拉起的 mh-server 进程（cmd PID $cmdPid 可能提前退出），请检查 $StderrLog"
}

$state = @{ pid = $procId; launcherPid = $cmdPid; port = $Port; profile = $profDir; dataDir = $DataDirFull } | ConvertTo-Json
Set-Content -Path $StateFile -Value $state -Encoding UTF8

$url = "http://127.0.0.1:$Port"
$ready = $false
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { break }
    try {
        $r = Invoke-WebRequest -Uri "$url/api/version" -UseBasicParsing -TimeoutSec 2 -Proxy $null
        if ($r.StatusCode -eq 200) { $ready = $true; break }
    } catch {
        Start-Sleep -Milliseconds 200
    }
}
$startSw.Stop()
if (-not $ready) {
    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    Stop-Process -Id $cmdPid -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
    $errTail = if (Test-Path $StderrLog) { (Get-Content $StderrLog -Tail 20 -Encoding UTF8) -join "`n" } else { "" }
    $outTail = if (Test-Path $StdoutLog) { (Get-Content $StdoutLog -Tail 20 -Encoding UTF8) -join "`n" } else { "" }
    throw "预览服务启动超时或提前退出。`nstdout 末尾：`n$outTail`nstderr 末尾：`n$errTail"
}

Write-Host ("隔离预览已启动：{0}（启动耗时：{1:N2}s，PID {2}，profile={3}）" -f $url, $startSw.Elapsed.TotalSeconds, $procId, $profDir) -ForegroundColor Green
Write-Host "  数据目录：$DataDirFull（与正式版隔离，勿放真实云凭据测删除）"
Write-Host "  前端改动：直接刷新浏览器即可"
Write-Host "  Rust 改动：重新运行本脚本即可自动重编并重启预览（默认 dev-opt 增量）"
Write-Host "  停止预览：powershell -ExecutionPolicy Bypass -File tools\dev_preview.ps1 -Stop"
if ($Open) { Start-Process $url }
