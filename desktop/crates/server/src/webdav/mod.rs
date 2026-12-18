//! WebDAV / Alist 远程库挂载（漫画库 + 动画库）。
//!
//! 挂载配置保存在 `config.json` 的 `webdavMounts` 数组：
//! `[{ id, name, url, username, password, kind: "manga" | "anime" }]`。
//! 虚拟路径格式：`webdav://<mount_id>/<相对路径>`。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use std::sync::LazyLock as Lazy;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use mh_core::anime;
use mh_core::bookid;
use crate::state::AppState;
use mh_core::clock::now_secs_f64 as now_secs;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
