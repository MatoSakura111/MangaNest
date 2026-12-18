//! 动画封面（网络侧）：本地提取 → 缓存映射 → Bangumi 搜索；图片代理；后台预热。
//!
//! 三条硬约束：
//! 1. **本地优先**：目录封面 / 内嵌封面先试，命中就不出网（`mh_core::anime_covers`）。
//! 2. **失败熔断**：Bangumi 连不上就歇 120 秒，不让一屏十几张卡各自等超时 ——
//!    界面看到的会是"点了没反应"。
//! 3. **图片代理按域名白名单**，不是通用代理：`bgm.tv` / `anibt.net` /
//!    `gimgN.baidu.com` 之外一律拒绝，否则就是个 SSRF 口子。
//!
//! 缓存文件名 = `blake2b-64(版本|番名|归一化目录)`。**版本号在 key 里**：
//! 改了"怎么挑封面"就必须 +1，否则老缓存会一直压着新逻辑
//! （2026-11-23 的翻车：映射已改成取正片，界面还是 CM 截图）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use axum::extract::{Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use std::sync::LazyLock as Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use mh_core::anime::clean_name;
use mh_core::anime_covers as core_covers;
use crate::cloud::HttpRequest;
use crate::state::AppState;

mod part_a;
mod part_b;
mod part_c;
mod part_d;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
pub use part_d::*;
