//! 多源动画弹幕聚合与本地缓存（Bilibili 番剧 + 巴哈姆特动画疯 + B站多P补全 + 可选 DanDanPlay/自定义网关 + 本地 XML）。
//!
//! 统一输出紧凑数组 `[[timeSec, mode, colorInt, text], ...]`，按时间升序且去重，
//! 桌面端与纯网页版共用同一数据契约。

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use mh_core::atomic::atomic_bytes;
use mh_core::clock::now_secs_f64;
use crate::state::AppState;

mod part_a;
mod part_b;
mod part_c;
mod part_d;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
pub use part_d::*;
