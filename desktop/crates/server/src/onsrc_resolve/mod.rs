//! 在线源的详情、直链解析、首播、体检与换源。
//!
//! 这里是"拿到某一集怎么播"的唯一入口；播放器进程/搜索/源开关都不在这里。

use std::sync::Arc;
use std::time::{Duration, Instant};
use serde_json::{json, Value};
use crate::anime_onsrc_ipc::{ipc_send, player_pos};
use crate::onsrc_core::{
    bad_source, base_of, base_url, is_digits, order_lines, pick_site, FETCH_TIMEOUT,
    MAP_TTL_DETAIL, PB_VER, PROBE_TTL, PROBE_TTL_DISK, SPEED_BUDGET, SPEED_CAP, TTL_DETAIL,
};
use crate::onsrc_http::{client, net_text, NetErr};
use crate::onsrc_relay as relay;
use crate::onsrc_sites as sites;
use crate::onsrc_sites::{encode_url_path, sid_ok, Detail, Line, PlayAddr, Site};
use crate::onsrc_store::{
    cache_get, cache_put, disk_read, disk_with, map_hit, map_set, now_secs, probe_cell, stats_add,
};
use crate::state::AppState;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
