# 更新日志

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-12-18

首个公开版本。

### 功能

- **桌面端**：Windows 10 / 11 x64 安装包（NSIS，装到当前用户免管理员，卸载默认保留 `data/` 与 `extras/`）与便携版；进程内 libmpv 播放器、Anime4K 超分、RIFE 插帧；本地漫画库 / 动画库 / 在线阅读与在线源。
- **云与同步**：Telegram 频道或任意 S3 兼容存储备份与换机；WebDAV / 云同步快照。
- **网页版与扩展**：`https://manganest-web.pages.dev`（Local-First 静态站，与桌面端共用同一份前端源码）与浏览器跨域扩展。
- **应用内检查更新**：状态栏右下角「检查更新」查询 GitHub Releases；安装版可下载并调起安装器，便携版打开发布页。

### 说明

- 安装包不带 `data/`，首次启动自动生成默认配置与空库，由向导引导扫描本地目录。
- 卸载时默认保留 `data/` 与 `extras/`，按产品名清理桌面与开始菜单快捷方式；显式传 `/DELETEAPPDATA` 才清空个人数据。
- 换目录安装会先静默卸载旧目录（保留 `data/`），避免共用卸载注册表键导致旧程序文件残留。
- 安装版动画发现页在本地缺预烤封面时自动回落到上游代理与网页版 CDN，并在启动阶段预热首屏封面。
- 发版流程：`tools\set_version.ps1` → `python tools\verify.py` → `tools\bundle_installer.ps1` → `tools\installer_smoke.ps1` → 提交并打标签 → 发布 Release。
