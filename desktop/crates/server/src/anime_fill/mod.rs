//! 补齐缺集 / 追更—— 搜五源 → 选种 → 交给 qB 顺序下载。
//!
//! 定的边界：**BT 只用于下载，不再提供边下边播**。
//! 所以这里不建流会话、不起播放器；下完就是剧集列表里的一集。
//!
//! 顺序下载（`sequentialDownload` + `firstLastPiecePrio`）不是为了让 BT 更快，
//! 而是让**开头那几片先到**：用户点开刚下的这一集时不用等整包。
//!
//! # 选种的三条实测事实
//!
//! 1. 四源 RSS 按时间倒序只回最新一页 —— 两个多月前的老集被埋在页外，
//!    所以要拿「番名去季词」再搜一趟，老集靠整季合集补。
//! 2. 同一集常有两个版本（TV 放送版 / 限制解除版）在同一个种子里；
//!    整包丢给 qB 会白下一倍，所以有 .torrent 就先 peek 文件列表，只勾这一集。
//! 3. 合集必须**明写同一季**（第三季 / 3期 / S3 / Ⅲ），上一季的 BDRip
//!    不许冒充这一季 —— 否则补进来的集号全对、内容全是上一季。

use std::path::Path;
use std::sync::{Arc, OnceLock};
use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use crate::anime_onsrc::{body_obj, s_of};
use crate::anime_resources;
use crate::btdl;
use crate::state::AppState;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
