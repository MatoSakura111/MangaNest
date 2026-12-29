//! 动画库服务：索引缓存、后台扫描、列表组装、观看记录。
//!
//! 分工与现版一致：
//! - `mh_core::anime` 负责**判定**（哪些文件像动画、怎么归成一部）；
//! - 这里负责**状态**（扫到哪了、索引放哪、列表怎么拼给前端）。
//!
//! 三条不能改的口径：
//! 1. 列表只读索引，**不扫盘** —— 打开动画页必须秒回；扫盘走 `POST /api/anime/scan`。
//! 2. 扫完一块盘就落一次索引（用户中途关软件不该丢掉几分钟的扫描）。
//! 3. 判定规则升级（`RULES_VER`）后旧索引当没有 → `age = -1`，前端会自动重扫。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use serde_json::{json, Map, Value};
use mh_core::anime::{self, AnimeFile, AnimeIndex};
use mh_core::clock::now_secs_f64 as now_secs;

mod part_a;
mod part_b;
mod part_c;
mod tests;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
pub use tests::*;
