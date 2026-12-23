# MangaNest Web (`webapp/`)

**桌面端 `desktop/web/` 的完整移植网页版（实验性 Beta）**（Local-First，书库数据只存浏览器；跨域代理与站点默认外观依赖 Cloudflare Pages Functions + KV，会产生函数请求与边缘带宽消耗）。

## 架构

- **唯一前端真源**：`tools/build_web.ps1` 直接镜像 `desktop/web/` 的全部 JS / CSS 模块、`index.html`、图标与 `desktop/online_seed/` 在线源脚本到 `webapp/dist/`，仅在 `<head>` 注入 `webapp/web-shim/`。
- **浏览器虚拟后端（`webapp/web-shim/`）**：
  - `boot-shim.js` + `virtual-api.js`：拦截全部 `/api/*` 请求与虚拟图片 `<img>` URL，并实现 `window.manganest.api` 宿主桥（`/api/proxy` 与 `/api/site-defaults` 直连同源 Cloudflare Pages Function）。
  - `vfs.js` + `zip-stream.js` + `thumb-queue.js` + `image-pool.js`：File System Access API / WebDAV / 拖放虚拟文件系统、ZIP/CBZ 中央目录按需单页解压、Web Worker 后台缩略图缓存、LRU ObjectURL 自动回收。
  - `player-surface.js` + `ass-renderer.js`：无缝挂接桌面端 `player-dock.js` 透明视频洞，提供 HTML5 `<video>` + HLS + ASS/SSA/SRT Canvas 字幕 + 0–200% 音量增益 + 截图 + 全屏，除桌面端独有的 GPU 超分与插帧外全部交互与桌面端一致。
  - `online-anime.js` + `online-bridge.js`：Bangumi 季度表/榜单/搜索/详情直连 + 轻量跨域扩展（`extension/`）在线源转发。
  - `sync-manager.js`：JSON 快照备份导入导出与按项合并（含 WebDAV 挂载与跨端迁移）。

## 构建与部署

```powershell
# 仅本地组装 webapp/dist
powershell -ExecutionPolicy Bypass -File tools\build_web.ps1

# 一键组装并部署到 Cloudflare Pages
powershell -ExecutionPolicy Bypass -File tools\deploy_web.ps1
```

首次部署会生成本地 `webapp/wrangler.toml`（已忽略，不进仓库），把其中的
`SITE_DEFAULTS` KV ID 与 `ENHANCE` R2 桶名按自己的资源填写（`SITE_DEFAULTS` 已进 git 跟踪的 `wrangler.toml`）。`ENHANCE` 桶只是静态分发通道，由 `functions/enhance/current/[[path]].js` 以 `/enhance/current/*` 供用户通过浏览器下载桌面安装包/资源（支持 Range 分片）。网页版自身是 HTML5 `<video>` 播放器，不消费也不下载桌面 libmpv 插帧包（播放器菜单、增强引导与设置页在网页端均已屏蔽，`mh_player_enhance` 返回不支持而非假成功）。

## 防滥用 / 成本防线

- **`dist/_routes.json`（构建生成）**：只有 `/`、`/index.html`、`/api/*`、`/enhance/*` 会调用 Functions；其余静态资源（约 4700 个文件）直接走 Pages 静态层，不消耗 Workers 请求额度。Service Worker 换代时保留上一代构建缓存，避免旧标签页懒加载旧 chunk 404。
- **`dist/robots.txt`（构建生成）**：禁止爬虫扫 `/api/`、`/admin.html`、`/enhance/`、`/prebaked/`。
- **Functions 内置限流**（`_shared/rate-limit.js`，只信 `CF-Connecting-IP`、不认 `X-Forwarded-For`）：isolate 内存窗口削峰 + 可选原生 `RATE_LIMITER` 绑定；主防线仍是 Cloudflare WAF 规则。
- **`/api/proxy` 目标白名单**（`_shared/proxy-policy.js`）：
  - 文本/接口/POST 仅放行内置漫画源种子、`onsrc_sites.json`、Bangumi 域名（`_headers`/`_routes.json` 与本节口径一致）以及下面三层动态/站长补充：
    1. **KV 动态白名单**：键 `proxy:allowed-hosts`（`SITE_DEFAULTS` 命名空间），由 `tools/sync_proxy_allowlist.mjs` 用站长凭据定期采集 JM 官方加密线路表与当前 `img_host` 后写入；Pages Function **只读**（`cacheTtl=300`），公网没有任何写白名单的入口。
    2. **环境变量 `PROXY_EXTRA_HOSTS`**（逗号/空格分隔域名）：追加站长自定义源的域名。
    3. 非白名单公网域名只放行 HLS 媒体能力（`.m3u8`/`.ts`/`.m4s`/`.mp4`/`.aac`/`.key`），且上游 `Content-Type` 必须是媒体或 `application/octet-stream`，网页/JSON 一律拒绝。
  - `.key` 解密密钥**绝不进公共缓存**（`no-store`、不设 `cacheEverything`），单次上限 1KB；非白名单媒体响应也不进公共缓存；重定向每一跳都重新校验私网地址与白名单。
  - 同步白名单方式（任选）：
    - 本机已登录 wrangler 时运行 `node tools/sync_proxy_allowlist.mjs --kv`；
    - GitHub Actions 工作流 `Proxy Allowlist Sync` 每 6 小时自动跑（需在仓库 Settings → Secrets 配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`，未配置时自动跳过）。
- **proxy 体量上限**：POST 请求体 ≤512KB、文本响应 ≤5MB、二进制 ≤20MB、GET 流式响应 ≤64MB；POST 仅允许 GET/POST/HEAD，且只有 Bangumi 公共域名 GET 响应进边缘缓存。
- **仍需在 Cloudflare 控制台手工开启**（代码无法配置）：
  1. Security → WAF → Rate limiting rules：对 `/api/*` 加规则（如 60 秒 120 次/IP，超出 Block 或 Managed Challenge）。
  2. Security → Bots → Bot Fight Mode（免费版即可）开启。
  3. 计费提醒：Billing → Notifications 打开 Workers/KV/R2 用量告警；Free 套餐是硬上限不会扣费，升级到 Paid 后超额才会计费。
- 构建时可设 `MH_SKIP_DM_PREBAKE=1` 跳过弹幕预烤（需要本机代理 `127.0.0.1:7890`，代理不通时会卡很久）。
