//! 书库扫描：把目录树变成"书"的列表。
//!
//! 与 `backend/library.py` 对齐。必须逐字段一致的那些约定（K8）：
//!
//! | 字段 | 语义 | 踩过的坑 |
//! |---|---|---|
//! | `id` | 路径的 blake2b-48（K2） | 不是自增 |
//! | `totalImages` | 图片张数 / 归档内部页数 | 前端曾读 `b.images` → 永远 0 |
//! | `archiveCount` | 归档**文件个数**（散装恒 1） | 不是页数 |
//! | `archiveImages` | 归档**内部页数** | — |
//! | `thumbSource` | `local` / `arch` | 判封面分支顺序不能调 |
//! | `bytes` | 目录书 = 图片字节**之和** | 目录项大小恒 4KB，不是书的体积 |
//!
//! 扫描规则里最容易错的一条：**目录里直接有图就不再往下走**。
//! 否则 `分类/书名/第1话/` 会被拆成一堆"第N话"，而它们本该是同一本。

use std::path::{Path, PathBuf};
use std::sync::LazyLock as Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use crate::media;
use crate::paths::{book_key, norm_path};

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
