//! 在线漫画源的 11 条 HTTP 路由。
//!
//! 这一层**只有搬运**：脚本存取、代发 HTTP、代取图片。JS 的执行全在前端
//! （`web/online-engine.js` 跑在 WebView 里），后端一个字符都不解释。
//!
//! 契约逐字对齐 `backend/api_online.py`（88 行）—— 字段名不许改，
//! 前端已经按那个形状写死了。
//!
//! | 路由 | 方法 | 说明 |
//! |---|---|---|
//! | `/api/online/sources` | GET | 源清单 + 仓库 + 目录 |
//! | `/api/online/seed` | GET | 内置源库目录与安装状态 |
//! | `/api/online/install_seed` | POST | 从内置源库离线安装/更新 |
//! | `/api/online/src` | GET | 脚本文本（前端拿去执行） |
//! | `/api/online/install` | POST | 装源（给 url 或贴 text） |
//! | `/api/online/remove` | POST | 删一个 |
//! | `/api/online/remove_many` | POST | 删一批 |
//! | `/api/online/fetch` | POST | 代发 HTTP |
//! | `/api/online/data` | GET/POST | 源自己的小账本（登录态） |
//! | `/api/online/favcover` | GET/POST | 收藏封面的本机副本 |
//! | `/api/online_img` | GET | 正文/封面代取（**裸图片**） |
//!
//! 两条容易踩的：
//! 1. `favcover` / `online_img` 成功时回**裸图片**，失败时回 **JSON+404**
//!    —— 前端 `<img>` 靠这个区分"没图"和"图坏了"。
//! 2. `online_img` 的 `h`（额外请求头）是 **JSON 字符串**再 URL 编码一层，
//!    解析失败当没给：图还是照原样取一次，不能因为头拼坏了就 404。

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::state::AppState;

mod part_a;
#[cfg(test)]
mod part_b;
pub use part_a::*;
