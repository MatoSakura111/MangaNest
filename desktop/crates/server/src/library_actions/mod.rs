//! 漫画库**动作**：删记录 / 分类增删改 / 单本扫描 / 目录体检。
//!
//! 这一批都会动磁盘（改目录名、搬书、把目录丢进回收站），所以每条都按
//! 「先校验 → 再动手 → 失败别回滚一半还说成功」写。
//!
//! 口径对齐现版 `api_books.py`：
//! - 「删除记录」删的是**上传记录**，本地文件一根汗毛都不动；
//! - 分类就是 `<漫画Root>\<分类>` 这一层目录，不是数据库字段；
//! - 删分类时后端**不替用户选**：只回 `needConfirm + count` 让人来问，
//!   带 `moveTo` 就先搬再删（带 `keep` 只搬不删），带 `withBooks` 才整目录进回收站。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use mh_core::library;
use mh_core::recycle;
use crate::library_service::root_of;
use crate::state::AppState;
use mh_core::store::s;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
