//! BGM 评分（卡片左下角那枚 `BGM 8.6`）。
//!
//! 为什么是「缓存 + 后台补」而不是请求时同步查：
//! `/api/anime/list` 只读索引、必须毫秒级返回；评分在 Bangumi 上，
//! 一部要一次搜索 + 一次条目请求。所以：
//!
//!   · 列表只读本地 `data/anime_scores.json`（同步、零出网）；
//!   · 缺的由 [`ScoreService::warm`] 在后台一部部补（一次一条，300ms 间隔）；
//!   · 补的过程中把 `scores.pending` 报给前端，前端隔两秒重拉一次列表，
//!     角标自己长出来（和封面的 `aniCoverRetry` 是同一套思路，不另造协议）。
//!
//! 条目号怎么定（准到不准的次序）：
//!   1. 目录名里的 `[bgm-554779]` —— 用户自己标的，最准；
//!   2. `data/anime_bgm_series.json` 的 `root`（旧版按番名挑出来过的那条）；
//!   3. Bangumi 搜索，按季数挑（复用封面那套 `pick_by_season`）。

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use serde_json::{json, Map, Value};
use crate::anime_aired::bgm_sid_of;
use crate::anime_covers::{pick_by_season_q, season_no, series_variants};
use crate::anime_discover::bgm_json_pub;
use crate::state::AppState;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
