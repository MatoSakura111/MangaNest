//! 配置与阅读进度（`config.json` / `progress.json`）。
//!
//! 与 `backend/store.py` 逐条对齐。四条**不许"优化"**的契约：
//!
//! 1. **`save_config` 是合并保存，没有键白名单。** 前端把 `hiddenBooks` /
//!    `libSets` / `look` 全走这条路存，加白名单会静默吃掉它们。
//! 2. **`progress` 的键必须是字符串。** JSON 对象键不能是数字；存成数字读回就对不上。
//! 3. **内存里永远是明文，只有写盘那一刻套 `enc:v1:`。** 否则每次 save 都会把
//!    已经加密的值再当明文加密一遍（`enc:v1:enc:v1:…`）。
//! 4. **读不到就说不知道。** 解不开的密钥按空值处理并记日志，不许拿半截乱码去撞 401。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use serde_json::{json, Map, Value};
use crate::atomic::{self, Issue};
use crate::seal;

mod part_a;
mod part_b;
mod part_c;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
