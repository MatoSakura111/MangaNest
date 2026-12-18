//! 动画「发现」三件套：本周在播（`/calendar`）、三个榜单（`v0/subjects`）、追更。
//!
//! 三条口径都照现版 `anime_discover.py` / `anime_fill.py`：
//! 1. **盘上有旧表就先给旧的**（`stale`），新表后台再取 —— 原话
//!    「首次加载得等不少时间…让新用户认为卡住了」。
//! 2. **断网不许把好缓存写成空**：拉失败就把旧表端出去并说明原因。
//! 3. **追更的缺口按当前磁盘现算**：放送集数来自网络（贵，6 小时一缓），
//!    本地有哪几集是盘上现成的 —— 混用一个快照就会出现"第 8 集明明下了还提示我下载"
//!    。
//!
//! Bangumi 在国内整站不可达：官方 `api.bgm.tv` 连不上就换同一个 API 的镜像
//! `bgmapi.anibt.net`（数据一模一样），别换数据源。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use std::sync::LazyLock as Lazy;
use serde_json::{json, Map, Value};
use mh_core::anime;
use mh_core::clock;
use crate::cloud::HttpRequest;
use crate::state::AppState;

mod part_a;
mod part_b;
mod part_c;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
