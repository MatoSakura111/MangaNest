//! 跨电脑轻量云同步引擎（R2 / S3 / Telegram / WebDAV 共用一套接口与调度）。
//!
//! 职责：
//! 1. 云端固定**单对象**：S3/WebDAV 一个 `MangaNest-云同步备份.json`，Telegram 一条置顶 `MangaNest-云同步备份.zip`（快照 + 封面）；
//! 2. 乐观锁（S3/WebDAV `If-Match` / `ETag`；Telegram `pinned_message` 版本核对）防并发覆盖；
//! 3. `cloudSyncEnabled` opt-in 门禁：未开启绝不触网上传/删除；
//! 4. 新档写入成功后即删旧档/旧消息（失败落 `pending_cleanup` 下次重试）；变更防抖合并与失败退避，绝不弹窗阻塞主流程。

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
use mh_core::store::s;
use crate::cloud::s3::{PutError, S3Client, S3Driver};
use crate::cloud::tg::TgDriver;
use crate::cloud::Driver;
use crate::state::AppState;
use crate::sync_snapshot::{
    apply_snapshot_guarded, build_snapshot, merge_snapshots, normalize_incoming_snapshot, semantic_hash,
};
use crate::webdav;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
