//! 插帧包（`enhance.json` + zip）的清单、校验与安装路径。
//!
//! 目录约定：
//!
//! ```text
//! <exe>/extras/enhance/
//!   current/                  ← 正在用的引擎（libmpv 的 native_rife_dir 找这里）
//!     mh_rife_ncnn.dll
//!     mh_rife_ov.dll          ← Intel 增量后端（可选）
//!     models/rife-v4.6/...
//!     version.txt
//!   previous/                 ← 上一版（安装新版本时自动保留一份）
//!   .download-<ver>.part      ← 断点续传的临时文件
//!   .tmp-<ver>/               ← 解压临时目录（校验通过才换名）
//! ```
//!
//! 清单格式由 `tools/enhance_pack.ps1` 产出，字段名不能改：
//! ```json
//! { "version": "", "totalBytes": 123, "files": [
//!     { "path": "mh_rife_ncnn.dll", "size": 1, "sha256": "..." } ],
//!   "backends": [
//! { "id": "ncnn", "vendorIds": [], "zip": "enhance-.zip",
//!       "files": ["mh_rife_ncnn.dll", "models/rife-v4.6/flownet.param"] },
//! { "id": "ov", "vendorIds": [32902], "zip": "enhance--ov.zip",
//!       "files": ["mh_rife_ov.dll", "openvino.dll"] } ] }
//! ```
//!
//! `vendorIds` 为空的后端是**基础包**（每台机器都装）；其余是按厂商选择的
//! 增量包。没有 `backends` 的旧清单按“整包 = 基础包”处理，旧包仍能安装。
//!
//! ⚠ 只做**文件层**的事：不联网。下载在 `mh-server` 里（reqwest），这样
//! core 保持无网络依赖，单测也不需要起 HTTP。

use std::path::{Component, Path, PathBuf};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

mod part_a;
mod tests;
pub use part_a::*;
pub use tests::*;
