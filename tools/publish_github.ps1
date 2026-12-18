# 一键把仓库推到 GitHub
#
# 用法（在仓库根目录下）：
#   powershell -ExecutionPolicy Bypass -File tools\publish_github.ps1 -Repo 用户名/MangaNest
#
# 它会做四件事：
#   1. 确认没有把 data/、dist/、bundle/、日志、备份混进来；
#   2. 把当前改动提交到 main（本地提交，可回退）；
#   3. 按 desktop/Cargo.toml 的版本号打 tag（例如 v0.1.0）；
#   4. 添加 origin 并推送 main 与 tag。
#
# 首次推送时 Windows 会弹出 GitHub 登录窗口（Git Credential Manager）：
# 选 "Sign in with browser" → 浏览器里登录 / 授权即可，脚本不接触你的密码。

param(
    [Parameter(Mandatory = $true)]
    [string]$Repo,
    [string]$Message = "",
    [switch]$SkipVerify
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

function Fail([string]$msg) {
    Write-Host ""
    Write-Host "失败：$msg" -ForegroundColor Red
    exit 1
}

# ---------- 0. 仓库地址规范化 ----------
$Repo = $Repo.Trim()
if ($Repo -match '^https?://') {
    $Url = $Repo
    if ($Url -notmatch '\.git$') { $Url = "$Url.git" }
    $Slug = ($Url -replace '^https?://github\.com/', '') -replace '\.git$', ''
} elseif ($Repo -match '^git@') {
    $Url = $Repo
    $Slug = ($Url -replace '^git@github\.com:', '') -replace '\.git$', ''
} else {
    $Slug = $Repo.Trim('/')
    $Url = "https://github.com/$Slug.git"
}
if ($Slug -notmatch '^[^/\s]+/[^/\s]+$') {
    Fail "仓库写法应为 用户名/仓库名（例如 alice/MangaNest），收到：$Repo"
}
$Owner = $Slug.Split('/')[0]

# ---------- 1. 版本号 ----------
$cargoToml = Get-Content (Join-Path $Root "desktop\Cargo.toml") -Raw
if ($cargoToml -notmatch '(?s)\[workspace\.package\].*?version\s*=\s*"([^"]+)"') {
    Fail "读不到 desktop\Cargo.toml 的版本号"
}
$AppVer = $Matches[1]
$Tag = "v$AppVer"

# ---------- 2. 验证（除非明确跳过） ----------
if (-not $SkipVerify) {
    Write-Host "== 1/5 运行校验（python tools\verify.py）==" -ForegroundColor Cyan
    python tools\verify.py
    if ($LASTEXITCODE -ne 0) { Fail "verify.py 未通过，先修好再推" }
}

# ---------- 3. 提交 ----------
Write-Host "== 2/5 检查要提交的内容 ==" -ForegroundColor Cyan
git add -A
$staged = @(git diff --cached --name-only)
if ($staged.Count -eq 0) {
    Write-Host "  工作区干净，没有新改动需要提交" -ForegroundColor Yellow
} else {
    $bad = @($staged | Where-Object {
        $_ -match '^(dist|dist-full|bundle|webapp/dist|webapp/\.prebake-cache)/' -or
        $_ -match '(^|/)data/' -or
        $_ -match '\.(log|bak|exe|zip|7z)$' -or
        $_ -match '(^|/)config\.json$' -or
        $_ -match '(^|/)\.env'
    })
    if ($bad.Count -gt 0) {
        Write-Host "  以下文件不该进 git：" -ForegroundColor Red
        $bad | Select-Object -First 10 | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
        git reset > $null
        Fail "请先检查 .gitignore 或把这些文件移出仓库（数据 / 密钥 / 构建产物禁止提交）"
    }
    if (-not $Message) { $Message = "MangaNest $Tag" }
    git commit -m $Message
    if ($LASTEXITCODE -ne 0) { Fail "git commit 失败" }
}

# 本地没有 git 身份时给一个仓库级默认值（不影响你全局配置）
$userName = git config user.name
if (-not $userName) { git config user.name "MangaNest Dev" }
$userEmail = git config user.email
if (-not $userEmail) { git config user.email "$Owner@users.noreply.github.com" }

# ---------- 4. 分支与 tag ----------
Write-Host "== 3/5 整理分支与标签 ==" -ForegroundColor Cyan
$branch = (git rev-parse --abbrev-ref HEAD).Trim()
if ($branch -ne "main") {
    git branch -M main
    if ($LASTEXITCODE -ne 0) { Fail "切换分支到 main 失败" }
}
$hasTag = git tag -l $Tag
if (-not $hasTag) {
    git tag -a $Tag -m "MangaNest $Tag"
    Write-Host "  已创建标签 $Tag"
} else {
    Write-Host "  标签 $Tag 已存在，跳过创建"
}

# ---------- 5. 推送 ----------
Write-Host "== 4/5 配置远程并推送 ==" -ForegroundColor Cyan
$existing = git remote
if ($existing -contains "origin") {
    git remote set-url origin $Url
} else {
    git remote add origin $Url
}
Write-Host "  origin -> $Url"
Write-Host "  首次推送会弹出 GitHub 登录窗口：选 Sign in with browser 授权。" -ForegroundColor Yellow
git push -u origin main --tags
if ($LASTEXITCODE -ne 0) {
    Fail @"
推送失败。常见原因：
  1. GitHub 上还没有这个仓库 → 先打开 https://github.com/new 新建一个**空仓库**（名字与 $Slug 一致，不要勾选 README/.gitignore/License）；
  2. 没有完成登录授权 → 重新运行本脚本，在弹窗里完成登录；
  3. 仓库地址写错 → 确认是 $Url
"@
}

Write-Host ""
Write-Host "== 5/5 完成 ==" -ForegroundColor Green
Write-Host "  代码与标签已推到 https://github.com/$Slug"
Write-Host ""
Write-Host "还差一步：把安装包与便携 zip 挂到 Release（网页操作）" -ForegroundColor Cyan
Write-Host "  1. 打开 https://github.com/$Slug/releases"
Write-Host "  2. 点 Draft a new release → 选择标签 $Tag"
Write-Host "  3. 标题填 MangaNest $AppVer，正文从 CHANGELOG.md 复制本版条目"
Write-Host "  4. 把安装包与便携 zip 拖进附件区 → Publish release"
