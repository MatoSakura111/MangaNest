//! 书元数据：作者 / 标签 / 简介。
//!
//! 三个来源，优先级从高到低（与现版 `bookmeta.py` 一致）：
//!
//! | 来源 | 说明 |
//! |---|---|
//! | 手填 | 用户写的，存 `data/meta.json`，永远压过另外两个 |
//! | ComicInfo | zip 里带的 `ComicInfo.xml`（ComicRack 那套字段） |
//! | 文件名 | `[作者] 书名` / `【作者】书名` 开头的方括号 |
//!
//! 后两个都带 `source`，前端要照实标"这是从哪来的"——猜的就是猜的，
//! 不把文件名里的汉化组当作者还理直气壮。
//!
//! **不联网**：匹配错了比没有更糟，用户得先发现它错了才有机会改。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock as Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use crate::atomic;
use crate::clock;
use crate::paths::norm_path;

mod part_a;
mod tests;
pub use part_a::*;
pub use tests::*;
