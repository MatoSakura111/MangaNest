//! 云端库驱动：**上层只认这一层**。
//!
//! 为什么要抽这一层（照搬现版 `TgDriver` / `s3.S3` 的同一个形状）：
//! 上传队列、阅读器拼图地址、取回本地、自检探活都只该知道五件事 ——
//! 「传一页」「传一包」「取回一个引用」「出图前缀」「探活」。
//! 分叉写在调用方的话，加第二家云就会变成四份 `if`。
//!
//! 两种实现的物理差异（**不是可调项，是事实**）：
//!
//! | | Telegram | S3 / R2 |
//! |---|---|---|
//! | 引用 | `file_id`（与 bot 绑定） | 对象键 |
//! | 删除 | **没有接口**（账本也没存 message_id） | `DELETE` |
//! | 列目录 | **列不出来**（Bot API 无 getChatHistory） | ListObjectsV2 |
//! | 容量 | 不知道（官方不限） | 列一遍才知道 |
//!
//! 所以 `list_prefix` / `delete` 在 Telegram 上**必须明确报不支持**，
//! 不许回一个空列表让调用方以为「云端什么都没有」。
//!
//! 传输层可注入（`Transport`）：单测用假实现跑完整流程，不联网、不要真 token。
//! 真实现走 `reqwest` + native-tls（系统 schannel，不需要编 C）。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use serde_json::{json, Map, Value};
use mh_core::paths::host_of;
use mh_core::store::s;

pub mod cfr2;
pub mod meta;
pub mod proxy;
pub mod s3;
pub mod tg;
pub mod xml;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
