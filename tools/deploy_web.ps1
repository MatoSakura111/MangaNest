# MangaNest Web 一键构建并部署到 Cloudflare Pages（含同源 /api/proxy 代理）
param(
    [string]$ProjectName = "manganest-web",
    [switch]$Login
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$WebDir = Join-Path $Root "webapp"
$WranglerToml = Join-Path $WebDir "wrangler.toml"

# 总是采用 Windows 系统代理：父进程环境里残留的 HTTP_PROXY 常常是别的工具
# （抓包/内网代理）的地址，Cloudflare API 走不通 → whoami 失败 → 脚本又去
# wrangler login 弹浏览器，用户看到的就是「反复打开 Cloudflare 授权页却没动作」。
$regProxy = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
if ($regProxy -and $regProxy.ProxyEnable -eq 1 -and $regProxy.ProxyServer) {
    $pUrl = $regProxy.ProxyServer
    if ($pUrl -notmatch '^https?://') { $pUrl = "http://$pUrl" }
    $env:HTTP_PROXY = $pUrl
    $env:HTTPS_PROXY = $pUrl
    $env:http_proxy = $pUrl
    $env:https_proxy = $pUrl
}

Write-Host "== 0. 运行网页版单元测试 ==" -ForegroundColor Cyan
node --test (Join-Path $WebDir "tests\*.test.mjs")
if ($LASTEXITCODE -ne 0) { throw "网页版单元测试未通过，中止部署" }

Write-Host "== 1. 从 desktop/web 组装 1:1 网页版产物 (webapp/dist) ==" -ForegroundColor Cyan
& (Join-Path $PSScriptRoot "build_web.ps1")
if ($LASTEXITCODE -ne 0) { throw "网页版构建失败，中止部署" }

Set-Location $WebDir

Write-Host "== 1. 检查 Cloudflare 登录状态 ==" -ForegroundColor Cyan
npx --yes wrangler whoami | Out-Null
if ($LASTEXITCODE -ne 0) {
    # 默认**不自动弹浏览器登录**：多半只是代理不通，弹了也白弹、还会反复打断。
    if ($Login) {
        Write-Host "尚未登录 Cloudflare，正在打开浏览器授权..." -ForegroundColor Yellow
        npx --yes wrangler login
        if ($LASTEXITCODE -ne 0) { throw "Cloudflare 登录失败" }
    } else {
        throw "Cloudflare 未登录或代理不通（当前代理 $env:HTTPS_PROXY）。检查系统代理后重试，确需登录加 -Login。"
    }
}

if (-not (Test-Path $WranglerToml)) {
    $tomlContent = @"
name = "$ProjectName"
compatibility_date = "2026-01-01"
pages_build_output_dir = "dist"

# 请将 <YOUR_KV_NAMESPACE_ID> 替换为 Cloudflare Pages 的 SITE_DEFAULTS KV ID
[[kv_namespaces]]
binding = "SITE_DEFAULTS"
id = "<YOUR_KV_NAMESPACE_ID>"

# 插帧包下载（/enhance/current/*）用的 R2 桶，先执行：
#   npx wrangler r2 bucket create <你的桶名>
[[r2_buckets]]
binding = "ENHANCE"
bucket_name = "<YOUR_ENHANCE_BUCKET>"
"@
    [System.IO.File]::WriteAllText($WranglerToml, $tomlContent, (New-Object System.Text.UTF8Encoding $false))
}

Write-Host "== 2. 确保 Pages 项目存在并部署 dist/ + functions/ ==" -ForegroundColor Cyan
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
npx --yes wrangler pages project create $ProjectName --production-branch main 2>&1 | Out-Null
$ErrorActionPreference = $prevEap
npx --yes wrangler pages deploy dist --project-name $ProjectName --branch main
if ($LASTEXITCODE -ne 0) { throw "Cloudflare Pages 部署失败" }

Write-Host "部署完成！你的 1:1 桌面移植纯网页版已上线。" -ForegroundColor Green
