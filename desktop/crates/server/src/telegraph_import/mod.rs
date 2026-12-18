//! `/api/telegraph/import` —— 从 telegra.ph 链接把图集**导进书库**。
//!
//! 这是"上传"的反向操作：上传是「本地图 → 云 → 拼页面」，这里是
//! 「页面 → 拆出每页的引用 → 写账本」。**一张图都不用下载**。
//!
//! 页里每张图长这样（2.5.x 生成的页面指向 R2）：
//! ```text
//! <img src="https://pub-xxx.r2.dev/mh/87141094173170/p0001.jpg">
//! ```
//! 或者 Telegram 版：
//! ```text
//! <img src="https://xxx.workers.dev/i/AgACAg...">
//! ```
//!
//! 做法：拿第一张图的地址去**反查它属于哪个库的出图前缀**，剥掉前缀剩下的
//! 就是账本要的引用（R2 是对象键、Telegram 是 file_id）—— 两种都通。
//!
//! ⚠ **按前缀认，不按域名猜**：用户可能换过 Worker 域名、也可能给桶绑了自有域名，
//! 写死 `r2.dev` / `workers.dev` 迟早认错。每个库自己知道自己的 `public_base()`。
//!
//! ⚠ `copy:true`（搬到桶：下载 → 转 JPEG → 上传）**本版没做** —— 那条要写用户
//! 真实的云端桶，属于"会写外网"的操作，交接文档要求先拿到明确同意。
//! 传了 copy 会**如实拒绝**并说原因，不许静默降级成"只写账本"。

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use std::sync::LazyLock as Lazy;
use serde_json::{json, Map, Value};
use crate::state::AppState;
use mh_core::clock::now_secs as now_secs;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
