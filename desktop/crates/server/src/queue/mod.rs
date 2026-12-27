//! 上传队列：把书传进云端库，并在 telegra.ph 上生成阅读页。
//!
//! 状态机照搬现版 `jobs.py`，四条必须守住的规矩：
//!
//! 1. **一次一本**。并发上传会撞 Telegram 限流，进度也会乱。
//! 2. **失败不中断**。一本失败标红继续下一本；已经传上去的页记进账本，
//!    重试时**秒过不重传**（`pageFiles` 里有的直接跳过）。
//! 3. **可取消 / 可暂停**，都在**两页之间**生效 —— 硬断会留下半本，比不传更糟。
//! 4. **一本书的页不能一半在 A 库、一半在 B 库**：已有记录钉住了另一个库就直接说清楚。
//!
//! 队列落盘只存 `pending / running / error`；已完成的不存（留着重启也没用）。
//! 启动时**不自动开跑** —— 开软件就自己传起来会很吓人。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use serde_json::{json, Map, Value};
use mh_core::bookid::book_id_str;
use mh_core::paths::norm_path;
use mh_core::{media, render, telegraph};
use crate::cloud::{self, Driver};
use crate::pages::{page_list, read_page, PageRef};
use crate::state::AppState;
use crate::telegraph_client::{first_img_src, TelegraphClient};
pub(crate) use mh_core::store::s as s_of;

mod model;
mod store;
mod control;
mod worker;
mod pages;
mod pack;
mod telegraph_pages;
#[cfg(test)]
pub(crate) use self::tests::testkit::*;
#[cfg(test)]
mod tests;

pub use model::Item;
pub use store::Queue;
pub(crate) use model::Outcome;
pub(crate) use worker::fail;
pub(crate) use pages::pages;
pub(crate) use pack::pack;

use model::{Flags, KEEP, Progress};
use pages::{finish_pages, upload_missing};
use telegraph_pages::{ensure_token, make_pages};
use worker::{
    cfg_gap, cfg_usize, is_complete_cloud, load_progress, process, save_progress_full, str_map,
    u64_map,
};
