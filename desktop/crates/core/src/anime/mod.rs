//! 动画库：判定规则、归组、扫盘与索引。
//!
//! 全部照搬现版 `anime_util.py` / `anime_model.py` / `anime_scan.py` 的口径。
//! 这些规则是用户一部一部"认错/漏掉"调出来的，**不要凭直觉改**：
//!
//! - 字幕组/汉化组标记是核心判据（`FANSUB_WORDS` + `[XXX字幕组]` 形态）；
//! - ASCII 组名必须词边界匹配（`[ANi]` 认，`anime` 里的 ani 不认 —— 以前裸子串
//!   把 `movies`、`062024` 整片收进动画库）；
//! - 体积门槛：单集 15MB、整部 40MB（挡预告片/碎片伪合集）；
//! - `Season 01` / `S2` / `第3季` 归到上一级；容器目录（里面还装着别的番）不算番。
//!
//! `RULES_VER` 当前为 **3**：改了判据就 +1，索引对不上就重扫（v3：纯「第N集/话」无字幕组标签也认成番）。
//! 这意味着**不能**悄悄改判定规则 —— 旧索引会因规则版本不匹配而作废。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock as Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

mod part_a;
mod part_b;
mod tests;
pub use part_a::*;
pub use part_b::*;
pub use tests::*;
