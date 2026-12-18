//! 在线源的静默选源与卡片预备。
//!
//! 详情只回答「这一部在哪一家、哪一条」，前端拿 `{title, lines, eps}`；
//! `source` 只留给播放层和日志。三条红线落在这里：
//!
//! - 复用 `onsrc_search::search_one` / `onsrc_resolve::detail`，不另写搜索；
//! - 没选中的候选直接 abort；搜索/详情阶段不创建中继会话，abort 无残留；
//! - 不合格宁可报错，不拿第一条搜索结果凑数。
//!
//! 缓存只写 `data/onsrc_pick.json`，落盘走 `mh_core::atomic::atomic_json`。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use regex::Regex;
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::{sleep, sleep_until};
use crate::anime_onsrc::{body_obj, s_of};
use crate::onsrc_core::{
    any_source_enabled, base_of, source_enabled, source_quality, MAP_TTL_DETAIL, PB_VER,
};
use crate::onsrc_http::lock;
use crate::onsrc_search::{name_key, search_one};
use crate::onsrc_sites::{self as sites, Site};
use crate::onsrc_store::{disk_read, map_hit, now_secs, probe_cell};
use crate::state::AppState;

mod part_a;
mod part_b;
mod part_c;
mod part_d;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
pub use part_d::*;

#[cfg(test)]
mod tests;
