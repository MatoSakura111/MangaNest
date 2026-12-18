//! 插帧包下载与安装。
//!
//! 目标：主包不带引擎；用户点一次「下载插帧包」，从 `animeEnhanceBase`
//! 拉 `enhance.json` + 对应后端的 zip，断点续传、逐文件 SHA256、
//! 解压到临时目录校验通过后才换名成 `current/`。任何一步失败都保留旧版本。
//!
//! 后端规则：
//!   · ncnn 是基础包（vendorIds 为空），所有机器都装；
//!   · Intel（0x8086）在基础包之外再装 ov 增量包；
//!   · 其他厂商只装基础包。旧清单（没有 backends）按整包安装，保持兼容。
//!
//! 端点：
//!   GET  /api/anime/enhance            状态（已装版本/后端/体积/模型/进度）
//!   POST /api/anime/enhance/install    {base?, offline?, backend?} 启动后台下载
//!   POST /api/anime/enhance/remove     删掉 current 与 previous
//!
//! 下载在后台任务里跑，接口立即返回 —— 65MB 在慢网下会超过任何 HTTP 超时。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use std::sync::LazyLock as Lazy;
use serde_json::{json, Value};
use crate::anime_onsrc::body_obj;
use crate::state::AppState;
use mh_core::enhance;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
