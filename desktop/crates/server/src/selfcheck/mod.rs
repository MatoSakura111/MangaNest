//! 连接自检（`/api/selfcheck`）：网络 / 机器人 / 频道 / 桶 / 出图 / 链接。
//!
//! 为什么是"起任务 + 700ms 轮询快照"而不是一次请求跑完：网络那几项加起来能到十几秒，
//! 一次 HTTP 憋在那里，界面上就是个转圈，看不出卡在哪一步（现版同样的设计）。
//!
//! **只读**原则：
//! - 桶只 `ListObjectsV2`，不在用户桶里留测试对象；「桶读写」这一项需要写一个
//!   18 字节的测试对象，**没得到用户同意就不做**，如实标 `skip` 并说明原因。
//! - Telegram 只 `getMe` / `getChat` / `getChatMember`，不发消息。
//! - 出图/链接各取一张真图、一个真链接（HEAD/GET，不写任何东西）。

use std::sync::{Arc, Mutex};
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use std::sync::LazyLock as Lazy;
use serde_json::{json, Map, Value};
use crate::cloud::{Driver, HttpRequest};
use crate::state::AppState;
use mh_core::store::s;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
