//! `/api/cloud/img/<store>/<对象键>` —— 云端图的本机中转。
//!
//! 为什么需要：浏览器只跟 127.0.0.1 说话，真正的出网在后端。`r2.dev` 在国内被掐到
//! 30 KB/s，一屏 30 张原图要等好几分钟；中转之后同一张图第二次是磁盘直读，0 网络。
//!
//! `?t=1` = 书架封面：压成 420 的 JPEG 再落盘（现版压 webp；image 0.25 的 webp
//! 编码器只支持无损，体积反而更大，所以这里统一 JPEG —— 前端不看 content-type）。
//!
//! 安全：对象键逐段校验，`..` / 空段 / 绝对路径一律 400。中转只认配置里的库，
//! 不给"随便传个 URL 让我去取"的口子。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use axum::extract::{Path as AxPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::json;
use mh_core::render;
use crate::state::AppState;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
