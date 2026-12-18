# 第三方组件与许可声明（Third-Party Notices）

MangaNest 自身源码以 **MIT License** 发布（见 [LICENSE](LICENSE)）。
本文件列出随发行包分发或可下载的第三方组件、许可证与源码获取方式；各许可证全文见本仓库
`LICENSES/` 目录（发布包内位于 `web/licenses/`，可选插帧包内位于 `LICENSES/`）。

> 许可证名称以组件上游为准；标注 *LGPL / GPL* 的组件均可在不修改、保持可替换的前提下使用。
> 源码获取：标注的“对应源码”指组件上游的对应版本源码；需要时也可通过仓库 Issue 索取
> （书面要约自发行日起 3 年内有效）。

## 1. Windows 桌面发行包（`dist` / 便携 zip / 安装包）

### 1.1 播放内核 `vendor/libmpv/`

| 组件 | 版本 | 许可证 | 对应源码 |
|---|---|---|---|
| mpv / libmpv | 0.42.0 | LGPL-2.1-or-later（`-Dgpl=false`） | <https://github.com/mpv-player/mpv/releases/tag/v0.42.0> |
| FFmpeg（libavcodec / libavfilter / libavformat / libavutil / swscale / swresample） | 8.1 | LGPL-2.1-or-later（`--disable-gpl --disable-nonfree`） | <https://ffmpeg.org/releases/ffmpeg-8.1.tar.xz> |

构建脚本见 `vendor/libmpv/build-ffmpeg-lgpl.sh`、`build-libmpv-lgpl.sh`、`SOURCE.txt`；
`libmpv-2.dll` 保持原名、与全部依赖 DLL 同目录，可被替换。

同级依赖 DLL：

| DLL | 组件 | 许可证 |
|---|---|---|
| `libass-9.dll` | libass | ISC |
| `libplacebo-387.dll` | libplacebo | LGPL-2.1-or-later |
| `libdav1d-7.dll` | dav1d | BSD-2-Clause |
| `libdovi.dll` | libdovi | MIT |
| `libfreetype-6.dll` | FreeType | FreeType License (FTL) 或 GPL-2.0（本项目按 FTL 分发） |
| `libfontconfig-1.dll` | fontconfig | MIT |
| `libharfbuzz-0.dll`、`libgraphite2.dll` | HarfBuzz、Graphite2 | MIT；Graphite2 为 LGPL-2.1-or-later / MPL-2.0（按 LGPL 分发） |
| `libfribidi-0.dll` | FriBidi | LGPL-2.1-or-later |
| `libglib-2.0-0.dll` | GLib | LGPL-2.1-or-later |
| `libintl-8.dll` | GNU gettext (libintl) | LGPL-2.1-or-later |
| `libiconv-2.dll` | libiconv | LGPL-2.1-or-later |
| `libshaderc_shared.dll` | shaderc | Apache-2.0 |
| `libspirv-cross-c-shared.dll` | SPIRV-Cross | Apache-2.0 |
| `vulkan-1.dll` | Vulkan Loader（Khronos） | Apache-2.0 |
| `libz-1.dll`、`zlib1.dll` | zlib | Zlib |
| `libbz2-1.dll` | bzip2 | bzip2-1.0.6 |
| `libpng16-16.dll` | libpng | libpng-2.0 |
| `libjpeg-8.dll` | libjpeg-turbo | IJG / BSD-3-Clause |
| `liblcms2-2.dll` | Little CMS | MIT |
| `libexpat-1.dll` | Expat | MIT |
| `libbrotlicommon.dll`、`libbrotlidec.dll` | Brotli | MIT |
| `libpcre2-8-0.dll` | PCRE2 | BSD-3-Clause |
| `libunibreak-7.dll` | libunibreak | Zlib |
| `libgcc_s_seh-1.dll`、`libstdc++-6.dll`、`libwinpthread-1.dll` | GCC / MinGW-w64 运行库 | GPL-3.0-or-later WITH GCC Runtime Library Exception |

`WebView2Loader.dll` 来自 Microsoft Edge WebView2 SDK，按 Microsoft 的 WebView2 再分发条款分发。

### 1.2 前端与着色器

| 组件 | 位置 | 许可证 |
|---|---|---|
| Sortable.js 1.15.6 | `web/Sortable.min.js` | MIT |
| Anime4K GLSL（`Anime4K_*.glsl`） | `vendor/anime4k/` | MIT（Copyright © 2019-2021 bloc97） |
| `MH_Sharpen_CAS.glsl`、`web/pinyin.js` 等 | 本项目 | MIT |

### 1.3 图标与文档截图

- `web/icons/onsrc/` 中的站点图标（age / akianime / anime7 / girigiri / mxdm）是对应网站/服务的
  商标或标识，仅用于在界面中标识在线源，版权归各站所有。
- README / `assets/screenshots/` 中的界面截图使用演示数据；其中出现的动画海报、影片画面
  版权归各自权利人所有，仅用于展示本软件界面与功能。

## 2. 网页版（`webapp/web-shim/vendor/`）

| 组件 | 文件 | 许可证 | 版权 | 源码 |
|---|---|---|---|---|
| hls.js 1.5.17 | `hls.min.js` | Apache-2.0 | Dailymotion 及 hls.js 贡献者 | <https://github.com/video-dev/hls.js> |
| PDF.js | `pdfjs/pdf.min.mjs`、`pdf.worker.min.mjs` | Apache-2.0 | Mozilla Foundation | <https://github.com/mozilla/pdf.js> |
| node-unrar-js（封装） | `unrar/index.esm.js`、`unrar/js/*.js` | MIT | node-unrar-js 贡献者 | <https://github.com/YuJianrong/node-unrar.js> |
| UnRAR（`unrar.wasm` 内核） | `unrar/js/unrar.wasm` | UnRAR License（仅用于处理 RAR 解压，不得用于制作 RAR 兼容压缩器；RAR 是 win.rar GmbH 的注册商标） | Alexander L. Roshal / RARLAB | <https://www.rarlab.com/rar_add.htm> |

许可全文与说明见 `webapp/web-shim/vendor/licenses/`（随 `web-shim` 目录一起分发）。

## 3. 可选插帧包（`extras/enhance/current`，设置页按需下载，不含在主程序包内）

| 组件 | 许可证 | 对应源码 |
|---|---|---|
| mvtools（VapourSynth 插件，`libmvtools.dll`） | **GPL-2.0-only** | <https://github.com/dubhater/vapoursynth-mvtools> |
| VapourSynth（`VapourSynth.dll`） | LGPL-2.1-or-later | <https://github.com/vapoursynth/vapoursynth> |
| Python（`portable.vs` 运行时） | PSF-2.0 | <https://www.python.org/psf/license/> |
| ncnn | BSD-3-Clause | <https://github.com/Tencent/ncnn> |
| rife-ncnn-vulkan（`mh_rife_ncnn.dll` 内 RIFE 实现） | MIT | <https://github.com/nihui/rife-ncnn-vulkan> |
| Practical-RIFE 模型（`models/rife-v4.6/`） | MIT | <https://github.com/hzwer/Practical-RIFE> |
| OpenVINO 运行时 | Apache-2.0 | <https://github.com/openvinotoolkit/openvino> |
| ONNX Runtime | MIT | <https://github.com/microsoft/onnxruntime> |
| glslang（`glslang.dll`） | BSD-3-Clause | <https://github.com/KhronosGroup/glslang> |
| SPIRV-Tools / Vulkan Loader | Apache-2.0 | <https://github.com/KhronosGroup/SPIRV-Tools> · <https://github.com/KhronosGroup/Vulkan-Loader> |
| GCC / MinGW-w64 运行库 | GPL-3.0-or-later WITH GCC Runtime Library Exception | — |
| Microsoft VC++ 运行库（`MSVCP140.dll` 等） | Microsoft Visual C++ 可再发行组件许可 | — |
| `mh_rife_*.dll`、`MH_*.glsl` 等适配层 | MIT（本项目） | 本仓库 |

> 插帧包内含 GPL-2.0 插件 mvtools：该包整体按 GPL-2.0 兼容义务分发，随包附
> `LICENSES/GPL-2.0.txt` 与 `THIRD_PARTY_NOTICES.md`；对应源码可通过上述上游地址或向本项目索取。
> 不下载插帧包时，主程序不包含任何 GPL 组件。

## 4. Rust / Cargo 依赖

`desktop/Cargo.lock` 固定全部 Rust 依赖版本。依赖均为宽松许可（MIT / Apache-2.0 / BSD / ISC /
Zlib / Unicode-3.0 / Unlicense 等），其中 5 个为 MPL-2.0（`cssparser`、`cssparser-macros`、
`dtoa-short`、`option-ext`、`selectors`，文件级弱 copyleft）。完整清单可用
`cargo metadata` / `cargo-about` 生成。

## 5. 对应源码与许可证全文

- MIT / Apache-2.0 / LGPL-2.1 / GPL-2.0 / UnRAR 等全文见 `LICENSES/`（发布包内 `web/licenses/`）。
- 发布包中的 `vendor/libmpv/` 已随附 `LICENSE.LGPL`、`LICENSE.FFMPEG-LGPLv2.1`、`SOURCE.txt`
  与构建脚本；需要其他 LGPL 组件的对应源码时，可通过仓库 Issue 联系，我们将在 3 年内
  按成本价提供对应源码副本。
