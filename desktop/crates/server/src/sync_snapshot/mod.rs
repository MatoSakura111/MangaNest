//! 统一轻量云同步快照：构建、加密凭据、冲突合并（条目时间戳 + 软删除墓碑）、盘符无关匹配与落盘。
//!
//! 复用为 `/api/snapshot/*`（手动导出导入）与 `/api/sync/cloud`（R2 / S3 / Telegram / WebDAV 自动云同步）的唯一真源。
//! 硬边界：
//! - 绝不同步本机盘符与目录（`mangaRoot` / `animeRoot` / `cacheRoot` / `downloadRoot` / `sources` / `animeSources` / `stores`）；
//! - 体积控制在 0.5 ~ 2 MB 以内（超限时裁剪确定性 S3 `pageFiles`）；
//! - 敏感凭据（WebDAV 密码、在线源登录 KV）使用 `seal_with_secret` 加密后再入桶。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use serde_json::{json, Map, Value};
use mh_core::anime;
use mh_core::atomic::atomic_json;
use mh_core::bookid::book_id_str;
use mh_core::clock::now_secs_f64;
use mh_core::paths::norm_path;
use mh_core::seal::{is_sealed, is_sync_sealed, seal_with_secret, unseal_with_secret};
use mh_core::sigv4::sha256_hex;
use mh_core::store::s;
use crate::anime_online;
use crate::online::{FAV_DELETED_KEY, FAV_KEY};
use crate::state::AppState;

mod part_a;
mod part_b;
mod part_c;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
