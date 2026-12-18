//! 设置页的「数据体检 / 备份 / 缓存」三条线。
//!
//! 全部是**本机数据**，不联网、不碰云端：
//! - `data/health` 走 `mh_core::dataguard::health`（config/index/progress/meta 能不能读）；
//! - `data/backup` / `data/restore` 是 zip 打包与回灌（恢复前自动再打一份）；
//! - `cache/list` / `cache/purge` 只报/只删**这一版真的会生成**的那几类缓存。
//!
//! ⚠ 2026-11-26 口径（用户确认）：清单必须**恒列全部类别**，未生成的显示 0 B / 0 个文件。
//!    以前"不列不存在的位置"会让纯净版少行、用户以为功能丢了（"总该把选项显示出来"）。
//!    现在固定 6 类：thumbs / read / cloudimg / acover / tmp / bt（动画播放与 BT 缓存）。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use mh_core::dataguard;
use crate::library_service::root_of;
use crate::state::AppState;
use mh_core::store::s;

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
