//! Telegram Bot API 客户端 + 「云端库」的 Telegram 实现。
//!
//! 与现版 `tg.py` 逐个语义对齐。三个必须记住的事实（都不是可调项）：
//!
//! - `getFile` 下载上限 **20MB**、`sendDocument` 官方上限 **50MB**（本地 Bot API
//!   server 可到 2GB）。所以 `base` 可配：填 `https://api.telegram.org` 是普通模式，
//!   填 `http://127.0.0.1:8081` 是用户自己跑的 2GB 模式。
//! - **`file_id` 与 bot 绑定**：换 token 就废，不能跨 bot 复用。
//! - `sendPhoto` 会压图（长边 1280 起、最大 10MB）。对漫画页够用；要原图只能传
//!   文档，但那样页面里就显示不出来 —— 所以「逐页」走 photo，「整包」走 document。
//!
//! 重试只重试**明确可重试**的两类：429（等它说的秒数）与连不上（退避 1/2/3s）。
//! 把 token 错误当成网络抖动重试三次，用户等 30 秒才看到 `Unauthorized`，更糟。

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use serde_json::{json, Map, Value};
use super::{BoxFut, DResult, Driver, HttpRequest, PackRef, PageUploadRef, Transport, Usage};

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
