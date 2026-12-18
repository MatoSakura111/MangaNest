# MangaNest Web (`webapp/`)

**桌面端 `desktop/web/` 的 1:1 完整移植纯网页版**（零服务器算力/带宽成本，部署于 Cloudflare Pages + KV 站点默认外观）。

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
`SITE_DEFAULTS` KV ID 与 `ENHANCE` R2 桶名换成自己的即可。`ENHANCE` 桶存放
插帧包清单与压缩包，由 `functions/enhance/current/[[path]].js` 以同域
`/enhance/current/*` 提供下载（支持 Range 分片）。
