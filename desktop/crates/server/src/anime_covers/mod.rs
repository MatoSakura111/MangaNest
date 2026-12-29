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

mod model;
mod service;
mod fetch;
mod warm;
mod bgm;
mod image;
mod url;
mod http;
#[cfg(test)]
mod tests;

pub use http::{get_cover, get_pic, prebaked_name, WEB_PREBAKED_ORIGIN};
pub use model::CoverService;
pub(crate) use bgm::{pick_by_season, pick_by_season_q, season_no, series_variants};

use bgm::{mapped_cover, read_search_cache, write_search_cache};
use http::{prebaked_by_name, prebaked_exists, prebaked_pic};
use image::{mime_of, now, read_img, sha1_short, write_img};
use model::{
    dir_key, norm_pic_width, series_cache_key, BGM_SIZES, COVER_RECIPE, DOWN_SECS, FIT_W, HOT_MAX,
    HOT_MAX_BYTES, HOT_TTL_SECS, HotEntry, InflightGuard, NetState, PicOutcome, PoolWarmState,
    WarmState, FetchFail, Pick, PIC_CONCURRENCY, PIC_DOWN_SECS, PIC_FAILS_MAX, PIC_FAIL_SECS,
    PIC_RACE_SECS, PIC_TIMEOUT_SECS, POOL_BAD_MAX, POOL_WARM_GAP_MS, POOL_WARM_WORKERS,
    SEARCH_TTL, SRC_IMAGE_TIMEOUT_SECS, WARM_WORKERS,
};
use url::{
    allowed_host, generic_referer, is_cloud_image_host, mirror_url, referer_of, url_encode,
};
use warm::{pool_bad_insert, pool_bad_prune};
