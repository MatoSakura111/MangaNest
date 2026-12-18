//! 网页版的**唯一一道门**：令牌认证。
//!
//! 为什么必须有：把 `--host 0.0.0.0` 一打开，这个进程的全部 API 就暴露给
//! 同网段（甚至公网）的任何人。而这个 API 里有：
//!
//! - `GET /api/list_dir`    —— 能列主机任意目录
//! - `GET /api/config`      —— 回**明文**密钥（TG bot token / S3 secret / 密码）
//! - `POST /api/library/delete`、`POST /api/cloud/delete` —— 能删书删云端
//!
//! 所以"放开监听"和"加认证"是**同一件事**，不许只做一半。CLI 里也这么拦：
//! 只要监听地址不是回环，没给令牌就直接拒绝启动。
//!
//! 设计取舍（照现有代码的口径，不自创）：
//! 1. **令牌存 `data/auth.json`**，第一次对外启动时生成（32 字节随机 hex）。
//!    不进 `config.json` —— 那份配置会整份回给前端（`/api/config` 明文），
//!    令牌放进去等于自己泄给自己。
//! 2. **认证用 cookie**（`mh_at`，HttpOnly + SameSite=Lax）。
//!    不用 `Authorization: Bearer`：前端 `<img src="/api/online_img">`、
//!    `CSS background:url()`、`<video src>` 这些**没法加请求头**，
//!    Bearer 一上来就会把图片和视频全打死。cookie 浏览器自动带。
//! 3. **白名单只有三样**：登录页 / 登录接口 / 静态资源本身就受保护，
//!    但 `index.html` 和 JS 必须放行，否则登录页自己的 JS 都加载不了。
//!    数据接口一律要验。
//! 4. **失败限流**：同一 IP 连续失败 5 次锁 60 秒。局域网里暴力猜 32 字节
//!    hex 本来就不可能，但限流能让扫描器闭嘴，也避免日志被刷爆。
//! 5. **回环地址免认证**：本机浏览器（Tauri 窗口 / 用户自己开）沿用现版行为，
//!    不突然弹登录框。判据是 peer addr 是 127.0.0.1/::1，不是 `Host` 头
//!    （Host 可以伪造）。

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::json;
use crate::state::AppState;
use mh_core::clock::now_secs as now_secs;

mod part_a;
mod tests;
pub use part_a::*;
pub use tests::*;
