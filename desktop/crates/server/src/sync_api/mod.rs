//! 跨电脑轻量云同步引擎（R2 / S3 / Telegram / WebDAV 共用一套接口与调度）。
//!
//! 职责：
//! 1. 统一探测云端固定清单 `manganest-sync/snapshot.json`：无则建档，有则 1 次请求拉取合并落盘；
//! 2. 乐观锁（S3/WebDAV `If-Match` / `ETag`；Telegram `pinned_message` 版本核对）防并发覆盖；
//! 3. 上传前保留最近 3 份历史快照，R2/S3 同步文件严格控制在 100 MB 以内；
//! 4. 变更防抖合并（20 秒防抖 + 120 秒兜底）与失败指数退避重试，绝不弹窗阻塞主流程。

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use mh_core::atomic::atomic_json;
use mh_core::clock::now_secs_f64;
use mh_core::sigv4::sha256_hex;
use mh_core::store::s;
use crate::cloud::s3::{PutError, S3Client, S3Driver};
use crate::cloud::tg::TgDriver;
use crate::cloud::Driver;
use crate::state::AppState;
use crate::sync_snapshot::{
    apply_snapshot, apply_snapshot_guarded, build_snapshot, merge_snapshots, normalize_incoming_snapshot, semantic_hash,
};
use crate::webdav;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
