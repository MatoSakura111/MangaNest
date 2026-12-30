//! 动画库的本地账本：在线追番登记 / 在线集隐藏 / 屏蔽目录。
//!
//! 这三个都是**纯本地 JSON**，不出网、不碰动画库目录，所以能真正做完。
//! 对齐 `anime_seen.py` 的 `online_keep` / `online_hide` 与 `anime_block`。
//!
//! 三份文件各管一件事，**不许合并**（现版踩过）：
//!
//! | 文件 | 内容 | 为什么要单独放 |
//! |---|---|---|
//! | `anime_online.json` | 只在线上看的番（`{items: {namekey: rec}}`） | 这是"一张卡"，进列表 |
//! | `anime_online_hide.json` | 在线番被隐藏的集号（`{by: {key: {集号: ts}}}`） | 这是"删了一集"的痕迹，**不能**进上面那份，否则会凭空长出一张卡 |
//! | `config.animeBlocked` | 「这不是动画」的目录 | 它是配置，要跟设置页一起走 |
//!
//! 比对键和"下载落点目录"用同一套（`anime::name_key`），否则"登记的名字"和
//! "下载建出来的目录"会各算一部（现版原话）。

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;
use serde_json::{json, Map, Value};
use crate::anime_service;
use std::sync::Arc;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use crate::btdl;
use crate::state::AppState;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
pub(crate) use part_b::stop_tasks_under;
