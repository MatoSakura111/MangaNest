# MangaNest

**Windows 本地漫画 / 动画库与播放器** · Rust + WebView2 · 单个 exe · 本地优先

[![Release](https://img.shields.io/github/v/release/MatoSakura111/MangaNest?style=flat-square&label=release&color=2563eb)](https://github.com/MatoSakura111/MangaNest/releases/latest)
[![Platform](https://img.shields.io/badge/Windows%2010%20%2F%2011%20x64-0f172a?style=flat-square&logo=windows11&logoColor=white)](#平台)
[![License](https://img.shields.io/badge/license-MIT-16a34a?style=flat-square)](LICENSE)
[![Web](https://img.shields.io/badge/web-manganest--web.pages.dev-2563eb?style=flat-square&logo=cloudflare&logoColor=white)](https://manganest-web.pages.dev)

[下载安装](#下载与运行) · [界面与使用教程](#界面与使用教程) · [从源码构建](#从源码构建)

网页版：<https://manganest-web.pages.dev>（实验性 Beta）。Local-First，书库与进度数据只存在浏览器本地；跨域代理（`/api/proxy`）与默认外观（Pages Functions + KV）依赖 Cloudflare 边缘函数，和桌面端共用同一份前端源码。

---

## 界面与使用教程

> 截图外观为「深色毛玻璃 + 自定义壁纸」。

### 漫画库

把漫画目录、ZIP / CBZ / PDF 放进主目录并扫描，书架就以封面网格显示；左上角「全部藏书」切换只看哪个库，右上角切「缩略图网格 / 详细列表」（没错就是没有图示）。

- 目录 / ZIP / CBZ / PDF 直接读，支持拖拽入库（PDF 按内嵌 JPEG 流解析，常见扫描版 PDF 可用；JPX/JBIG2 或纯矢量排版 PDF 可能缺页）
- 附加目录原地挂载，不复制、不改源文件
- 自动分类；合集支持多卷 / 分话，读到卷末可继续读下一卷
- 5 种阅读模式（连续条漫、单页 / 双页、左→右 / 右→左），6 种阅读底色，35%–300% 缩放，打开即真全屏

### 动画库

切到「动画」：左侧是番剧目录与继续观看，右侧是封面网格，季度、集数、观看进度都在卡片上。

- 自动扫描本地番剧与字幕包；封面缺失自动匹配
- 每日自动追更检查

![动画库](assets/screenshots/anime-library.jpg)

### 发现页

动画页左上角放大镜进入发现页，可以切「在线看」或「资源下载」。

- 本季在播、季度追番（本周在播按天看）、推荐番、经典老番、Bangumi 评分排行
- 在线源按实测画质自动排序，可启停、可切换
- 内置 BT 下载引擎：磁力 / 种子、种子内选文件、下载队列

![发现页](assets/screenshots/anime-discover.jpg)

### 宽屏播放

播放器可宽屏观看；宽屏时左侧面板收起为一条边缘把手，点击或向右拉即可展开详情与选集。

- 进程内 libmpv，支持宽屏 / 全屏播放
- 弹幕自动匹配：多源可选、本地 XML / JSON 导入、防碰撞样式
- Anime4K 超分 5 档；RIFE 实时插帧（按显卡自动选后端）

![全屏播放](assets/screenshots/anime-fullscreen.jpg)

### 详情与操作

把左侧面板展开（或在动画库点开一部番剧），就是完整详情页：左边是封面、评分、标签、简介和选集，右侧内嵌播放器直接播放。

- 字幕轨 / 音轨 / 倍速，字幕微调自动记忆
- 跳过片头片尾、片尾下一集连播卡、一键截图

![详情与播放](assets/screenshots/anime-detail-player.jpg)

### 选库面板

点左上角「全部藏书」打开：全部藏书、Telegram、图床、在线源、云端，选哪个就只显示哪个库里的书；点「全部藏书」恢复显示全部。

- 登记式书源在线阅读：可以登记和管理自己的书源

![选库面板](assets/screenshots/store-picker.jpg)

### 外观

「外观」里整套切换，阅读器、播放器也能各自设底色。

- 8 套玻璃预设、9 套配色；自动取色与自动深浅色
- 壁纸全套参数：缩放、取景、遮罩暗度、模糊、圆角、玻璃浓度
- 无壁纸时使用内置氛围底

![外观](assets/screenshots/appearance.jpg)

### 设置

「设置」分 常规 / 动画与播放 / 远程库 / 云端与上传 / 备份与迁移 / 维护 六组：漫画主目录、动画主目录、缓存位置、启动默认页都在这里，改完点右上角「保存设置」。

- 云端与分享：Telegram / R2 / B2 / S3 多仓库并存，分类分流、断点续传
- 上传后自动生成 telegra.ph 阅读页：复制 / 打开链接（带分类话题标签），合集每卷各一链接；「生成缺失链接」只补页不重传；支持从 Telegraph 链接导入
- WebDAV / Alist 可作为远程库挂载（未测试）；桌面端与网页端通过 WebDAV 统一快照 `manganest-sync/snapshot.json`（带 ETag 冲突重合并）双向同步阅读进度、追番状态与外观配置（不同步本机盘符路径与 WebDAV 密码）
- 数据安全：配置备份导出 / 导入（桌面与网页互通）、本地备份快照、数据完整性体检、连接一键自检
- 网页版为 Local-First（数据只存在浏览器），浏览器扩展解决在线源跨域

![设置](assets/screenshots/settings.jpg)

---

## 平台

- Windows 10 / 11 x64（WebView2 Runtime；Win11 与更新过的 Win10 自带）。
- 网页版（实验性 Beta）：现代桌面或手机浏览器；部分第三方在线源需登录或可能触发目标站 Cloudflare 人机验证，在线看可用性随第三方源波动。
- 不开服务器、不装 Docker、不依赖浏览器标签页。

## 下载与运行

Release 提供两种包，同一份程序，区别只在目录形态：

**安装包（推荐）**

下载 `MangaNest_<版本>_x64-setup.exe` 双击安装：装到当前用户目录，默认免管理员运行（`asInvoker`），
开始菜单与控制面板「应用和功能」都有条目，卸载走系统标准流程（默认保留个人数据）。
装完是空库，首启按向导扫自己的目录。装好后可在状态栏右下角点「检查更新」从 GitHub Releases 升级。

**便携版**

下载 `MangaNest-<版本>-win64-portable.zip`，解压到任意目录（不要放 `Program Files`），
双击其中的 `MangaNest-纯净版.exe`。首次启动生成空库与默认配置，走向导即可。

> 卸载安装版时个人数据默认保留（书架索引、阅读进度、云端配置）；
> 要彻底清空用 `uninstall.exe /S /DELETEAPPDATA`。
>
> 需要带上现有 `data/` 的自用构建，可在本机执行 `tools\build.ps1 -Release -Full -Zip` 自行打包；
> 里面含个人配置与密钥，不要公开分发。

## 从源码构建

依赖：

- Rust `stable-x86_64-pc-windows-gnu`（见 `desktop/rust-toolchain.toml`）
- MinGW-w64：`x86_64-w64-mingw32-gcc` 与 `ar` 在 `PATH` 中（MSYS2 的 MinGW64 里是 `ar.exe`）
- Node.js 22+、Python 3.10+
- 工程路径必须是纯 ASCII（MinGW 的 `dlltool` / `windres` 读不了中文路径）
- `desktop/vendor/libmpv/`（约 48MB 的 DLL）不进 git：用 `tools/build-libmpv-lgpl.sh` 生成，或从已安装目录复制

```powershell
# 自用构建：连同本机 data 一起打包（默认读 %LOCALAPPDATA%\MangaNest\data，也可用 -FullData 指定）
# 产物含个人配置与密钥，只适合自己用，不要外传
powershell -ExecutionPolicy Bypass -File tools\build.ps1 -Release -Full

# 发布构建：空库 + 默认配置，不读取任何个人数据
# 复用同一份 exe，只换 data；-Zip 输出便携 zip，-Slim 省略约 320MB 的预烤封面与弹幕
powershell -ExecutionPolicy Bypass -File tools\build.ps1 -Release -Clean -SkipBuild -Zip -Slim

# 部署到安装目录（先暂存、校验，再原子替换；data\ 与 extras\ 不碰）
powershell -ExecutionPolicy Bypass -File tools\deploy.ps1 -Edition clean -Target <安装目录>

# Windows 安装包（NSIS；需要 libmpv DLL）
powershell -ExecutionPolicy Bypass -File tools\bundle_installer.ps1
powershell -ExecutionPolicy Bypass -File tools\installer_smoke.ps1
```

构建前先关掉 `dist` / `dist-full` 里正在运行的 exe：libmpv 的 DLL 被加载后会锁文件。

## 测试与只读检查

```powershell
python tools\verify.py --changed      # 日常秒检（裸跑 verify.py 默认即此）：静态红线 + 改动 JS 语法
python tools\verify.py --milestone    # 里程碑统一批：自上次过门快照以来的改动一次测完
python tools\verify.py --release      # 发版全量：前端 + Rust 测试 + 本地 E2E（CI 用 --js / --rs）
python tools\web_manifest_check.py    # 前端清单：每个 .js 在 index.html 恰好一次
python tools\rs_panic_audit.py        # 非测试 unwrap 只允许启动期那一处
```

跑测试时把 `TMP` / `TEMP` 指到纯 ASCII 短路径（个别路径用例对 TEMP 位置敏感）。

## 仓库结构

| 目录 | 内容 |
|---|---|
| `desktop/` | 桌面端源码：`crates/core`（领域/存储）、`crates/server`（HTTP）、`crates/mpv`（libmpv）、`src-tauri`（壳）、`web/`（前端真源）、`tests/` |
| `webapp/` | 纯网页版（Local-First 静态站 + `functions/` Cloudflare Pages 边缘函数，复用 `desktop/web/`） |
| `extension/` | 浏览器跨域扩展（Manifest V3，仅供 `webapp/` 突破在线源 CORS/Referer） |
| `tools/` | 桌面端与网页版构建、部署、校验脚本 |
| `.github/` | CI、手动发版工作流、Issue / PR 模板 |

## 参与贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)，安全报告见 [SECURITY.md](SECURITY.md)，版本变更见 [CHANGELOG.md](CHANGELOG.md)。

## AI 协作工具

开发过程中借助以下 AI 工具作为辅助：Gemini、DeepSeek、GLM、Kimi、MiniMax、Claude。

这些工具仅在开发过程中作为辅助使用，不代表相关公司或产品的官方参与、赞助或背书；项目代码责任由维护者承担。GitHub 仓库的 Contributors 侧栏仅显示提交邮箱已绑定 GitHub 账号的贡献者。

## 许可证

[MIT](LICENSE) © 2026 MangaNest

第三方组件、许可证与源码说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 免责声明

本软件是本地媒体库管理与播放工具，**不托管、不内置、不分发任何漫画或动画内容**，也不运营任何内容站点。本地文件由用户自行提供；软件可将用户自己的文件上传到其自选的存储位置（本地磁盘、Telegram 频道、S3 兼容存储、WebDAV 等）。在线看、在线源、书源、资源下载等功能仅按用户操作访问第三方公开来源，软件不保证其内容与可用性，相关权利与责任由对应来源及使用者承担。使用者应确保所处理内容与使用行为合法合规，并自行承担相应责任。本项目与任何漫画 / 动画出版方、发行方无关联。
