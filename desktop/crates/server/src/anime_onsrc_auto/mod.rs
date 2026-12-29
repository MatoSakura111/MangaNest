//! 在线源的静默跨源兜底、错误分类与订阅更新。
//!
//! 从 `anime_onsrc.rs` 拆出（该文件有 2000 行硬指标）：
//! - `auto`：当前源全挂后，按注册表顺序在 15 秒预算内找下一个能播的源；
//! - `pick`：只试用户点的那一个源；
//! - `source_error`：未知源 / 单源关闭 / 在线源全关三种状态；
//! - `refresh_subscription`：独立安全 client 拉自建订阅，状态可查询。

use std::net::IpAddr;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use crate::anime_onsrc::{
    any_source_enabled, base_of, body_obj, detail, host_of, ranked_sites, s_of, search_one,
    source_enabled, source_error, switch,
};
use crate::onsrc_guard::{
    allow_auto_mode, enter_play_gen, is_play_gen_current, note_auto_mode, note_manual,
};
use crate::onsrc_http::{lock, UA};
use crate::onsrc_pick::{item_score, THRESHOLD};
use crate::onsrc_sites as sites;
use crate::onsrc_sites::Site;
use crate::state::AppState;
pub(crate) use mh_core::clock::now_secs as now_secs;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
