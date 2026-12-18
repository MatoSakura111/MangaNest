//! 下载到本地：把书从云端/盘上搬到用户指定的目录（图集目录 / zip / PDF）。
//!
//! 现版 `downloads.py` 的 Rust 版。三条格式口径**不改语义**（前端文案就是这么写的）：
//!
//! | format | 落地 |
//! |---|---|
//! | `folder` | 每本一个**图集目录**：目录书直接复制；zip 解包；pdf 逐页抽成 jpg（合并时多本连续编号进同一个目录） |
//! | `zip` | 每本一个 zip：目录书 / pdf 现打；本来就是 zip 的原样复制一份 |
//! | `pdf` | 每本一个 PDF：逐页排版；本来就是 pdf 的原样复制 |
//!
//! 两处比现版更硬的地方（都是现版会出事、这里顺手堵上的）：
//!
//! 1. **纯云端书也能下**：现版 `_fetch` 只认 `fileId`，而默认上传模式是逐页图，
//!    这类书一个 fileId 都没有 → 回「这本书没有云端记录」。这里认 `pageFiles`。
//! 2. **分话书不许整包复制**：`<zip>#002_第2話` 的 path 不以 `.zip` 结尾，
//!    现版靠这个"巧合"才没把整包复制出去。这里显式判 `#`。
//!
//! 线程模型：跑在一个 **OS 线程**里（下载是长任务，几百页），云端取回用
//! `Handle::block_on` 在同一个线程上等 —— 不占 tokio worker，也不会和写盘抢。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use serde_json::{json, Value};
use mh_core::bookid::book_id_str;
use mh_core::index::Index;
use mh_core::media;
use mh_core::pdfwrite::{jpeg_info, PdfWriter};
use mh_core::render;
use crate::pages;
use crate::state::AppState;

mod part_a;
mod part_b;
mod part_c;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
