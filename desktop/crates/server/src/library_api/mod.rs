//! `GET /api/library` —— 书架的主数据。
//!
//! 返回形状逐字对齐现版 `api_books.h_library`：
//!
//! ```json
//! { "books": [...], "root": "...", "cats": [...],
//!   "stale": false, "refreshError": "", "rootWarn": null, "ignoredArchives": [...] }
//! ```
//!
//! 三个不能省的细节：
//! 1. **`books` 要去掉 `folder` 和 `key`**（现版 `_slim_books`）：每本省 234 字节，
//!    前端 `hydrateBookFields()` 会自己补回来。这里多发两个字段不会报错，
//!    但会让 8000 本多传 1.9 MB。
//! 2. **`cats` 单独给**：分类是目录层级，"新建分类"建的是**空目录**，
//!    只从书单里推分类的话那个新分类永远不出现。
//! 3. **`rootWarn`**：老配置里可能存着"整块存储"的根，不假装正常，交给前端说人话。

use std::collections::HashMap;
use std::sync::Arc;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use mh_core::library;
use mh_core::roots;
use crate::catalog::{self, ShelfCtx};
use crate::library_service::root_of;
use crate::state::AppState;
use mh_core::store::s as s_of;

mod part_a;
mod tests;
pub use part_a::*;
pub use tests::*;
