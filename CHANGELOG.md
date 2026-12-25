# 更新日志

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.5] - 2026-12-25

### Added

- **防补丁机检收紧**：新增 `rules_check.py` 规则 Z6（桌面 CSS 同块重复属性零容忍）、Z7（选择器跨文件重复只减不增）、Z8（Rust `part_[a-z]+.rs` 存量白名单只减不增），配套单测并接入 `verify.py` 默认链路。
- **卡片每行列数可调**：书架默认固定 5 列铺满整行，`⋯` 菜单支持改每行列数与自动滞回档，持久化到 `config.json`。

### Changed

- **瞬态动效统一为克制的状态机**：底部批量悬浮条（`dockSetShown`）、右键菜单与模态框（纯 CSS keyframes + 幂等状态类）做到入场只在不可见→可见播一次、加减选择/内容刷新不重播；退场播完才隐藏，退场途中重开立即取消退场定住。位移与缩放幅度收敛，去弹性过冲。
- **右键菜单交互统一**：同目标再次右键关闭，换目标先淡出旧菜单再入场新菜单（先关后开）；淡出途中连点只开最新目标，Esc/点外部取消排队不延迟弹回；菜单内部右键拦截原生菜单，空白处右键收起菜单。
- **浅色模式切页与页内切换去闪白/去重叠**：无壁纸模式改为同帧让位 + 新页 `0.86` 不透明度起 4px 轻落位（不叠两页也不露浅底空窗），`viewSwap`/`paneIn` 提高透明度下限并降低位移幅度；顶栏在窄窗口保持单行不折行。
- **网页版动漫缩略图优先用本地预烤静态封面**：新增预烤封面 URL 映射表 `/prebaked/covers/map.json`，命中直接走本地 `/prebaked/covers/` 静态小档；`searchTag` 前 3 页直接切预烤数据。未命中预烤的 Bangumi 缩略图按尺寸档取 `m`/`c` 小图而非 `/l/` 原图，`/api/proxy` 边缘缓存命中前移且图片与文本 API 分开限流池；`/api/anime/cover` 增加会话内解析缓存。
- **上传队列与批量体验**：队列抽屉与书卡悬浮列表视觉收敛为扁平分隔线行，云端「从云端删除」与批量删除后端加分批（每批 50）熔断、保留账本与进度回调；支持批量「上传到…」选目标库。

### Fixed

- **划选途中悬浮栏无故收回又弹回**：移除 0.1.0 遗留的 `body.marquee-drag` 隐藏批量条 CSS 规则与「拖动让位」测试口径，只有全部取消选中（`SEL.size === 0`）才收回。
- **0.1.5 桌面端重打包修复**：Finder 首页/搜索/推荐/标签缩略图统一请求 200 档并与预烤小档共用缓存、远程封面并发收窄至 4 路；书库封面按实际显示宽度取图；在线源缩略图优先走本地预烤封面；续看与详情滚动容器按真实可滚动元素判断；手机窄屏详情选集改 18 集紧凑分页；BT 下载、动漫封面/发现与在线 API 若干问题修复，并补齐对应回归测试。

### Known Issues

- **网页版手机端尚未修好**：仍有一堆漏洞与大量 bug，不可视为可用或稳定版本。

## [0.1.4] - 2026-12-23

### Security

- **在线源运行时移入隔离沙箱**：源脚本与 `compute` 字符串改在 `sandbox="allow-scripts"`（无 `allow-same-origin`、CSP `connect-src 'none'`）的独立 iframe 内执行，经 `MessageChannel` RPC 使用宿主网络代发、KV 与 UI 弹窗；宿主主窗口删除全部 Blob `import()` / 字符串编译路径，桌面与网页 CSP 的 `script-src` 移除 `blob:`；源编译缓存键改为完整源码键。
- **本机接口防 DNS rebinding 与配置密钥打码**：统一中间件校验回环 `Host` 白名单、拦截 `Sec-Fetch-Site: cross-site` 与非本机写请求 `Origin`；`/api/config` 恢复密钥打码返回（覆盖顶层密钥、`stores` 密钥字段与 `webdavMounts` 密码），原样回写打码值自动保留原密钥；在线源代发重定向逐跳校验公网地址并拦截 IPv6 ULA/链路本地/IPv4 映射地址。
- **浏览器扩展边界收紧**：来源仅默认放行正式站与本机默认端口 `:8790`（其它端口/域名需弹窗显式添加完整 Origin）；目标限定内置源后缀白名单与 HLS 媒体通道，拦截 `nip.io`/`sslip.io` 重绑定后缀，重定向逐跳校验，响应限制 8MB/20MB。
- **网页 `/api/proxy` 防开放代理滥用**：源文本请求限定内置白名单 + KV 受信同步动态域名（JM 等轮换域名源由受信脚本同步，公网不可写）+ HLS 媒体通道；`.key` 禁止边缘缓存且限长；限流只信 `CF-Connecting-IP`。

### Changed

- **跨端同步契约统一**：网页版手动备份与 WebDAV 云同步统一使用桌面 v2 快照与 `manganest-sync/snapshot.json`（旧 `manganest-progress.json` 仅首次只读导入迁移），支持 ETag `If-Match` 条件写与冲突重合并；快照合并改为满足交换律/幂等律的规范化全序合并，缺失分区或裁剪字段不再覆盖本地已有数据，Rust 与网页 JS 合并实现有跨语言对拍锁定。

### Fixed

- **阅读进度不再因条数上限丢失**：移除 `progressLimit` 配置与存储层裁剪逻辑，阅读进度全量持久化；左栏「最近在读」固定为查询展示最多 10 条并按归一化时间戳排序；`at` 时间统一支持 ISO-8601、秒/毫秒时间戳与字符串解析。
- **Service Worker 跨代缓存保护**：激活时保留当前与上一代构建缓存，避免旧标签页懒加载 chunk 404；`_routes.json` 收敛为 `/`、`/index.html`、`/api/*`、`/enhance/*`，静态资源不再消耗 Functions 配额。

### Build / Docs

- `verify.py` 默认链路不再依赖未入库的本机私有脚本，补充缺失脚本明确报错；CI 拆分为 `js-and-rules` 与 `rust-tests` 并行任务；esbuild 锁定在 `tools/package-lock.json` 统一本地调用；`release.yml` 增加测试门禁、libmpv SHA-256 强校验、NSIS + 便携 zip 双产物与 `SHA256SUMS.txt`，默认拒绝覆盖已发布 Release；README/CHANGELOG 口径与真实行为对齐。

## [0.1.3] - 2026-12-20

### 安全与可靠性

- **恢复 `asInvoker`（免管理员启动与安装）**：桌面端 manifest 与 NSIS 安装器回退为 `asInvoker` / `RequestExecutionLevel user`，移除非必要的管理员提权，恢复非提权资源管理器拖拽并缩小提权攻击面。
- **主路由 Origin/CSRF 防护与更新器加固**：主 HTTP 路由对变更类 `/api/*` 请求校验来源；`/api/update/download` 限定 GitHub HTTPS 域名、清洗文件名并移除预删目标文件的非原子窗口。
- **XSS、原子写入与错误处理加固**：修复多处 `innerHTML`/属性 URL 拼接与无校验 `fetch()`；收敛 `fs::rename` 到共享原子写入助手并对关键索引/配置写入补充失败日志；`sync_snapshot` 修复 `merge_anime_section` 反向合并缺陷；`anime_api` / `cloud_api` / `download_api` 修复多字节切片 panic、默认仓库回退与单 `id` 契约问题。
- **播放与崩溃恢复**：`video_surface.rs` 修复 D3D11 设备丢失重试丢句柄与最小化反复重建表面问题；`main.rs` 安装有界 `data/crash-last.log` panic hook；`thumbs.rs` 增加解码尺寸/内存上限并升级为真 LRU 缓存。

### 体验与功能

- **移动端适配重整**：`webapp/web-shim/mobile/` 收敛全局 `MutationObserver` 为按页签作用域 + rAF 防抖，统一在线漫画顶栏内联搜索与 `#mhThumbBar` 批量栏；CSS 适配 `100dvh`、安全区、触控热区与三层按钮质感。
- **阅读器、播放器与无障碍修复**：阅读器修复快捷键作用域与双页跨页页码显示、支持 `Home`/`End`/`?` 及失败页点击重试并补全 `aria-label`；播放器错误条支持重试/换源/收起，弹幕区支持内联重试；放开全局 `Ctrl+Z` 撤销并接入漫画非破坏性操作；为模态框补充焦点约束与 `role="dialog"`。
- **在线源与工具链**：统一桌面/Web 在线源清单至 `desktop/online_seed/onsrc_sites.json` 并默认切至 `girigiri`；新增离线库体检与合集建议（`lib-health`）、详情页封面 `oklch()` 环境光（`cover-glow`）及仅 `?qa=1` 启用的视觉 QA HUD（`dev-qa-hud`）；扩展弹窗补齐校验提示、Enter 提交与一键授权/复制链接。
- **下拉框与滚动交互修复**：修复在线源设置/首页筛选等 `<label>` 包裹的 `<select>` 点击时同时弹出系统原生下拉与自绘浮层的叠层问题；移除列表卡片的 `content-visibility:auto` 避免快速滚轮卡壳与首次点击迟滞；书名/分类名小滚动盒不再吞掉页面滚轮；启动遮罩淡出阶段不再拦截点击。

### 工程与测试

- **验证闸门与构建**：强化 `verify.py`（并行、`--allow-missing`、递归 `desktop/web/**/*.test.js`、`--strict` 模式；注：本机私有 `agents_md`/`repo_map` 检查在后续版本中移出默认链路）与 `rules_check.py` 基线棘轮；新增 tracked `.githooks/pre-commit`、`update_desktop.ps1`、`backup_repo.ps1`（支持 `_prev-deploy` 回滚槽）、`task_packet.py`、`build.ps1 -BundleWeb` 与 `convert_covers_webp.py`。
- **模块拆分与测试补全**：拆分 `online-engine.js`、`online-src.js`、`lib-actions/batch.js`、`wizard.js`、`lib-health.js`、`online-src/ui.js`、`online-src/picker.js` 等大文件；补齐 `anime_api`、`queue_api`、`cloud_api`、`download_api` 与在线源一致性测试。

## [0.1.2] - 2026-12-19

### 变更

- **安全加固**：Tauri 配置与本地静态文件服务新增最小可用 CSP（允许本地回环、内联启动脚本与第三方封面/流媒体，同时禁止 `<object>`/`<base>` 劫持、iframe 嵌套与未知外部脚本注入）；静态服务拦截非运行时文件（`licenses/` 外的 `.md` 以及 `.bak*`、`.old`、`.log`、`.tmp`、`.test.js`）。
- **构建产物清理**：`tools/build.ps1` 与 `tools/build_web.ps1` 排除 `AGENTS.md`，避免内部文档进入发布包。
- **样式清理**：移除 11 个无引用的遗留 CSS 类名样式（`.android-only`、`.aniname`、`.cachebar`、`.dldest`、`.dldest-row`、`.dlpick`、`.dlpicklist`、`.grid2`、`.runhead`、`.setact`、`.setinfo`）。

### 说明

- README 安装说明与当前 `requireAdministrator` 清单保持一致（装到当前用户目录，启动时按清单请求管理员权限）。（注：该提权行为已在 0.1.3 撤回，恢复为免提权 `asInvoker`。）

## [0.1.1] - 2026-12-18

### 变更

- **添加源改为弹层**：在线源的「添加源」不再是整页表单，统一成弹层；粘地址和仓库挑源都在同一个弹层里完成。
- **远程库标注未测试**：首次使用向导卡片和设置页的远程库入口标出「未测试」。

### 修复

- **管理员启动**：桌面端 exe 改为 `requireAdministrator` 清单，双击直接请求管理员权限启动。

### 说明

- README 免责声明改为准确表述：不托管、不内置、不分发内容；在线来源仅为用户自选的第三方入口。

## [0.1.0] - 2026-12-18

首个公开版本。

### 功能

- **桌面端**：Windows 10 / 11 x64 安装包（NSIS，装到当前用户免管理员，卸载默认保留 `data/` 与 `extras/`）与便携版；进程内 libmpv 播放器、Anime4K 超分、RIFE 插帧；本地漫画库 / 动画库 / 在线阅读与在线源。
- **漫画阅读器全屏**：打开漫画直接真全屏（盖住任务栏），按 `F` 或点顶栏按钮切换全屏 / 退出全屏，按 `Esc` 或退出阅读器立刻回到原来的窗口大小；和网页版效果一致。
- **云与同步**：Telegram 频道或任意 S3 兼容存储备份与换机；WebDAV / 云同步快照。
- **网页版与扩展**：`https://manganest-web.pages.dev`（Local-First 静态站，与桌面端共用同一份前端源码）与浏览器跨域扩展。
- **应用内检查更新**：状态栏右下角「检查更新」查询 GitHub Releases；安装版可下载并调起安装器，便携版打开发布页。

### 变更

- **无壁纸外观**：没有自定义壁纸时使用内置氛围底——随主题与强调色实时变化的柔和渐变、细颗粒与淡网格，并恢复卡片 / 面板的柔和阴影与层级，不再是平面纯色。
- **使用教程**：README 顶部新增带红色标注的界面教程，动画页配了 4 张实机截图；教程顺序为 漫画库 → 动画库 → 发现页 → 宽屏播放 → 详情与操作 → 选库面板 → 外观 → 设置。
- **弹层**：弹窗与侧边抽屉的背景遮罩整体加深。
- **选库面板**：「全部库」改名为「全部藏书」，保留简短说明；不再显示频道号、桶名、密钥方式等私人信息。
- **云端库**：去掉重复统计和多余说明，操作按钮收成一行。
- **菜单整理**：移除点不动的「管理来源」；「加入队列并开始」改为「选择漫画加入队列」，「搬到别的库」改为「选择漫画转移仓库」。

### 修复

- **合集识别**：做成合集的分话漫画，云端库现在也能正确认出「本机已有」。

### 说明

- **开源许可**：`THIRD_PARTY_NOTICES.md` 与 `LICENSES/`（GPL-2.0 / LGPL-2.1 / Apache-2.0 / UnRAR / MIT）；安装包、便携版和插帧包都自带许可说明与全文。
- 安装包不带 `data/`，首次启动自动生成默认配置与空库，由向导引导扫描本地目录。
- 卸载时默认保留 `data/` 与 `extras/`，按产品名清理桌面与开始菜单快捷方式；显式传 `/DELETEAPPDATA` 才清空个人数据。
- 换目录安装会先静默卸载旧目录（保留 `data/`），避免共用卸载注册表键导致旧程序文件残留。
- 安装版动画发现页在本地缺预烤封面时自动回落到上游代理与网页版 CDN，并在启动阶段预热首屏封面。
- 发版流程：`tools\set_version.ps1` → `python tools\verify.py` → `tools\bundle_installer.ps1` → `tools\installer_smoke.ps1` → 提交并打标签 → 发布 Release。
