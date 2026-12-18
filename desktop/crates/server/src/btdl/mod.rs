//! 纯 Rust BT 下载引擎—— 替换外部 qBittorrent。
//!
//! 决定：**不再提供 BT 边下边播**，BT 只用于补齐缺集下载；
//! 同时把「调外部 qB」换成包里自带的 librqbit（Apache-2.0，无 GPL 分发负担）。
//!
//! # 为什么不再探测 qB
//!
//! 「节省其它用户的不同电脑环境的调用问题」——qB 装没装、路径在哪、
//! WebUI 开没开、端口多少、有没有认证，每一项都会让下载在别人电脑上失效。
//! 现在引擎在本进程内：没有外部进程、没有端口、没有路径探测。
//!
//! # 和 qB 契约保持一致的字段
//!
//! 前端 `/api/anime/dl/list` 只读 `hash/name/progress/size/speed/state/done/
//! downloaded/left/path`，这些都能从 librqbit 的 `TorrentStats` 直接给出。
//! `seeds/peers/swarm/eta` 是 qB 的 swarm 明细，librqbit 不对外提供 —— 这里
//! **如实给 0**，不拿别的数字冒充。界面要显示"连接数"时应单独改成引擎口径。
//!
//! # 没有 qB 的 `sequentialDownload`
//!
//! librqbit 不提供 qB 的顺序下载开关（搜遍 9.1 的源码没有这个选项）。不做
//! 边下边播之后这不再是硬需求：补缺集只要求整集下完，按它的调度策略下即可。
//! 别再写一个假的 `sequential` 参数糊弄界面。

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use librqbit::api::{ApiTorrentListOpts, TorrentIdOrHash};
use librqbit::dht::DhtPersistenceConfig;
use librqbit::{
    AddTorrent, AddTorrentOptions, Api, DhtSessionConfig, ListenerMode, ListenerOptions, Session,
    SessionOptions,
    SessionPersistenceConfig,
};
use serde_json::{json, Value};
use tokio::sync::OnceCell;
use crate::state::AppState;

/// 把 `api_add_torrent` 的结果变成前端契约。
macro_rules! add_doc {
    ($resp:expr) => {{
        match $resp {
            Ok(resp) => {
                let doc = serde_json::to_value(&resp).unwrap_or_default();
                json!({
                    "ok": true,
                    "id": doc.get("id").cloned().unwrap_or(Value::Null),
                    "hash": doc.pointer("/details/info_hash").cloned().unwrap_or(Value::Null),
                    "name": doc.pointer("/details/name").cloned().unwrap_or(Value::Null),
                    "engine": "librqbit",
                })
            }
            Err(e) => json!({"ok": false, "error": format!("{e:#}")}),
        }
    }};
}

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
