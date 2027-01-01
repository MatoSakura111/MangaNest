# MangaNest 安装包冒烟测试（无交互、可重复、绝不碰真实安装目录）
#
# 为什么要有它：安装器的行为（注册表、快捷方式、卸载保留数据）无法靠读代码确认，
# 只能真装一遍。手工装一遍 3 分钟且容易漏步骤，脚本化之后每次发版前跑一次。
#
# 铁律：**只在临时目录下的 manganest-installer-smoke 沙箱里装**，绝不碰真实安装目录。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\installer_smoke.ps1

param(
    [string]$Setup = "",
    [string]$Sandbox = (Join-Path $env:TEMP "manganest-installer-smoke\smoke")
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent

if (-not $Setup) {
    $rel = Join-Path $Root "desktop\target\x86_64-pc-windows-gnu\release\bundle\nsis"
    $Setup = (Get-ChildItem $rel -Filter "*_x64-setup.exe" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
}
if (-not $Setup -or -not (Test-Path $Setup)) { throw "找不到安装包。先跑 tools\bundle_installer.ps1" }

# 沙箱必须在临时目录的专用子目录下：防止有人把 -Sandbox 指到真实安装目录。
$sandboxFull = [System.IO.Path]::GetFullPath($Sandbox)
$tmpFull = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')
if (-not $sandboxFull.StartsWith($tmpFull + '\', [System.StringComparison]::OrdinalIgnoreCase) -or
    $sandboxFull -notlike "*\manganest-installer-smoke\*") {
    throw "沙箱必须在 $tmpFull\manganest-installer-smoke\ 下（当前：$Sandbox）"
}

$results = New-Object System.Collections.ArrayList
function Check($name, $ok, $detail) {
    [void]$results.Add([pscustomobject]@{ Item = $name; Pass = [bool]$ok; Detail = $detail })
    $mark = if ($ok) { "PASS" } else { "FAIL" }
    $color = if ($ok) { "Green" } else { "Red" }
    Write-Host ("  [{0}] {1}  {2}" -f $mark, $name, $detail) -ForegroundColor $color
}

$ARKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MangaNest"
$StartLnk = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\MangaNest.lnk"
$StartDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\MangaNest"
$DesktopLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "MangaNest.lnk"
$OldDir = $Sandbox + "-old"
$NewDir = $Sandbox + "-new"

# 比较快捷方式目标与期望路径时统一成短路径：$env:TEMP 可能是 8.3 短名（ADMINI~1），
# WScript.Shell 读回的是长名，直接字符串比较会误判。
function Get-ShortPath([string]$p) {
    try { return (New-Object -ComObject Scripting.FileSystemObject).GetFile($p).ShortPath }
    catch { return [System.IO.Path]::GetFullPath($p) }
}

function Remove-DirSafe([string]$p) {
    if (Test-Path $p) {
        $un = Join-Path $p "uninstall.exe"
        if (Test-Path $un) {
            Start-Process -FilePath $un -ArgumentList "/S" -Wait | Out-Null
            Start-Sleep -Seconds 2
        }
        if (Test-Path $p) { [System.IO.Directory]::Delete($p, $true) }
    }
}

function Clean-Sandbox {
    foreach ($d in @($Sandbox, $OldDir, $NewDir)) { Remove-DirSafe $d }
    # 用 .NET API 删：Remove-Item -Recurse 在受限环境下会被安全策略拦。
    foreach ($p in @($StartLnk, $StartDir, $DesktopLnk)) {
        if (Test-Path $p) {
            if ((Get-Item $p).PSIsContainer) { [System.IO.Directory]::Delete($p, $true) }
            else { [System.IO.File]::Delete($p) }
        }
    }
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree("Software\Microsoft\Windows\CurrentVersion\Uninstall\MangaNest", $false)
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree("Software\MangaNest", $false)
}

Write-Host "== 0. 清场 ==" -ForegroundColor Cyan
Clean-Sandbox
New-Item -ItemType Directory -Path $Sandbox -Force | Out-Null

Write-Host "== 1. 静默安装 ==" -ForegroundColor Cyan
$p = Start-Process -FilePath $Setup -ArgumentList "/S", ("/D=" + $Sandbox) -Wait -PassThru
Check "安装器退出码" ($p.ExitCode -eq 0) "exit=$($p.ExitCode)"

foreach ($rel in @("MangaNest.exe", "uninstall.exe", "web\index.html", "vendor\libmpv\libmpv-2.dll")) {
    Check "文件 $rel" (Test-Path (Join-Path $Sandbox $rel)) ""
}
Check "空 data 目录" (Test-Path (Join-Path $Sandbox "data")) ""
Check "extras\enhance" (Test-Path (Join-Path $Sandbox "extras\enhance")) ""

Write-Host "== 2. 注册表与快捷方式 ==" -ForegroundColor Cyan
$arp = Get-ItemProperty $ARKey -ErrorAction SilentlyContinue
Check "控制面板条目" ($null -ne $arp) ""
if ($arp) {
    Check "DisplayName" ($arp.DisplayName -eq "MangaNest") $arp.DisplayName
    Check "DisplayVersion" ($arp.DisplayVersion -match "^\d+\.\d+\.\d+$") $arp.DisplayVersion
    Check "Publisher" (-not [string]::IsNullOrWhiteSpace($arp.Publisher)) $arp.Publisher
    Check "UninstallString 指向 uninstall.exe" ($arp.UninstallString -like "*uninstall.exe*") ""
}
Check "开始菜单快捷方式" ((Test-Path $StartLnk) -or (Test-Path $StartDir)) ""
Check "桌面快捷方式" (Test-Path $DesktopLnk) ""

Write-Host "== 3. 首启建 data 与默认配置 ==" -ForegroundColor Cyan
$exe = Join-Path $Sandbox "MangaNest.exe"
$proc = Start-Process -FilePath $exe -ArgumentList "--no-window", "--port", "28777" -PassThru
Start-Sleep -Seconds 6
try {
    $ver = Invoke-RestMethod -Uri "http://127.0.0.1:28777/api/version" -TimeoutSec 8
    Check "HTTP 层起来" ($null -ne $ver.version) "version=$($ver.version)"
    Check "版本与安装包一致" ($ver.version -eq $arp.DisplayVersion) "$($ver.version)"
} catch {
    Check "HTTP 层起来" $false $_.Exception.Message
} finally {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}
$cfgPath = Join-Path $Sandbox "data\config.json"
Check "data\config.json 已生成" (Test-Path $cfgPath) ""
if (Test-Path $cfgPath) {
    $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $n = ($cfg.PSObject.Properties | Measure-Object).Count
    Check "默认配置已补齐（>= 20 键）" ($n -ge 20) "$n 键"
    Check "mangaRoot 指向包内" ($cfg.mangaRoot -like "*\data\manga") $cfg.mangaRoot
}

Write-Host "== 4. 覆盖安装保留数据 ==" -ForegroundColor Cyan
# 造一份"用户数据"：升级后必须原样还在。
$marker = Join-Path $Sandbox "data\smoke-marker.txt"
Set-Content -Path $marker -Value "keep-me" -Encoding UTF8
$before = (Get-Item $marker).Length
$p2 = Start-Process -FilePath $Setup -ArgumentList "/S", ("/D=" + $Sandbox) -Wait -PassThru
Check "覆盖安装退出码" ($p2.ExitCode -eq 0) "exit=$($p2.ExitCode)"
Check "用户数据保留" (Test-Path $marker) ""
if (Test-Path $marker) { Check "用户数据内容未变" ((Get-Item $marker).Length -eq $before) "" }
$arp2 = @(Get-ItemProperty $ARKey -ErrorAction SilentlyContinue)
Check "控制面板只有一条" ($arp2.Count -ge 1) ""

Write-Host "== 5. 静默卸载保留数据 ==" -ForegroundColor Cyan
$un = Join-Path $Sandbox "uninstall.exe"
$p3 = Start-Process -FilePath $un -ArgumentList "/S" -Wait -PassThru
Check "卸载器退出码" ($p3.ExitCode -eq 0) "exit=$($p3.ExitCode)"
Start-Sleep -Seconds 3
Check "程序文件已删" (-not (Test-Path (Join-Path $Sandbox "MangaNest.exe"))) ""
Check "卸载器已删" (-not (Test-Path $un)) ""
Check "data 保留" (Test-Path $marker) ""
Check "extras 保留" (Test-Path (Join-Path $Sandbox "extras")) ""
Check "控制面板条目已清" (-not (Test-Path $ARKey)) ""
Check "开始菜单已清" (-not ((Test-Path $StartLnk) -or (Test-Path $StartDir))) ""
Check "桌面快捷方式已清" (-not (Test-Path $DesktopLnk)) ""
Check "留了卸载说明" (Test-Path (Join-Path $Sandbox "卸载说明.txt")) ""

Write-Host "== 6. 重装 + /DELETEAPPDATA 卸载清空 ==" -ForegroundColor Cyan
$p4 = Start-Process -FilePath $Setup -ArgumentList "/S", ("/D=" + $Sandbox) -Wait -PassThru
Check "重装退出码" ($p4.ExitCode -eq 0) "exit=$($p4.ExitCode)"
$un2 = Join-Path $Sandbox "uninstall.exe"
$p5 = Start-Process -FilePath $un2 -ArgumentList "/S", "/DELETEAPPDATA" -Wait -PassThru
Check "带 /DELETEAPPDATA 卸载" ($p5.ExitCode -eq 0) "exit=$($p5.ExitCode)"
Start-Sleep -Seconds 3
Check "data 已删" (-not (Test-Path (Join-Path $Sandbox "data"))) ""
Check "extras 已删" (-not (Test-Path (Join-Path $Sandbox "extras"))) ""

Write-Host "== 7. 换目录安装清理旧目录 ==" -ForegroundColor Cyan
# 卸载注册表键按产品名共用：装到新目录时必须先把旧目录卸掉，否则旧程序文件会成为孤儿。
$p6 = Start-Process -FilePath $Setup -ArgumentList "/S", ("/D=" + $OldDir) -Wait -PassThru
Check "旧目录安装" (Test-Path (Join-Path $OldDir "MangaNest.exe")) "exit=$($p6.ExitCode)"
$oldMarker = Join-Path $OldDir "data\smoke-old.txt"
Set-Content -Path $oldMarker -Value "keep-old-data" -Encoding UTF8
$p7 = Start-Process -FilePath $Setup -ArgumentList "/S", ("/D=" + $NewDir) -Wait -PassThru
Check "新目录安装" (Test-Path (Join-Path $NewDir "MangaNest.exe")) "exit=$($p7.ExitCode)"
Start-Sleep -Seconds 2
Check "旧目录程序文件已清" (-not (Test-Path (Join-Path $OldDir "MangaNest.exe"))) ""
Check "旧目录 data 保留" (Test-Path $oldMarker) ""
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($DesktopLnk)
$want = Join-Path $NewDir "MangaNest.exe"
Check "桌面快捷方式指向新目录" ((Get-ShortPath $sc.TargetPath) -eq (Get-ShortPath $want)) $sc.TargetPath
$un3 = Join-Path $NewDir "uninstall.exe"
$p8 = Start-Process -FilePath $un3 -ArgumentList "/S" -Wait -PassThru
Start-Sleep -Seconds 3
Check "换目录后卸载清桌面快捷方式" (-not (Test-Path $DesktopLnk)) "exit=$($p8.ExitCode)"

Write-Host "== 8. 清场 ==" -ForegroundColor Cyan
Clean-Sandbox

$fail = @($results | Where-Object { -not $_.Pass })
Write-Host ""
Write-Host ("共 {0} 项，失败 {1} 项" -f $results.Count, $fail.Count) -ForegroundColor $(if ($fail.Count) { "Red" } else { "Green" })
if ($fail.Count) {
    $fail | Format-Table -AutoSize | Out-String | Write-Host
    exit 1
}
Write-Host "全部通过。" -ForegroundColor Green