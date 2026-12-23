# MangaNest Web 跨域助手（Chrome / Edge 扩展 · 可选）

> **免安装说明**：`webapp/` 已内置同源代理，**不装扩展也能直接在线看漫画与番剧**。
> 仅当你遇到单源限速，或希望用自己的网络直连带 CORS / Referer 限制的第三方源时，才需要选装本扩展。

仅几十 KB 的 Manifest V3 浏览器插件，用于让 `webapp/` 在**零服务器成本**前提下直连带 CORS / Referer 限制的第三方在线源。

## 安装方式（Chrome / Edge）

1. 打开浏览器扩展页：`chrome://extensions` 或 `edge://extensions`
2. 打开右上角「开发者模式」
3. 点击「加载已解压的扩展程序」，选择本仓库下的 `extension/` 文件夹即可。

## 安全边界

- 不监听本地端口、不读取本地文件系统；
- 拒绝转发任何内网/回环地址（防止 SSRF）；
- 仅响应 `https://manganest-web.pages.dev`、本机默认端口 `:8790` 以及你在弹窗中手动添加的完整网页 Origin（含端口）；不再对任意 localhost 端口自动注入 content script；
- 转发目标默认限制在内置源域名清单（`target-allowlist.js`）与 HLS 媒体分片能力内，自定义源目标域名需在弹窗单独添加；
- 文本响应上限 8MB、二进制原始字节上限 20MB，重定向每一跳重新校验目标域与内网边界，拒绝已知 DNS rebinding 后缀（`nip.io`/`sslip.io` 等）。
