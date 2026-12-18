//! 媒体层：后缀判定、自然序、目录/归档取图清单。
//!
//! 与 `backend/media.py` 对齐。三条来自现版的教训：
//!
//! 1. **判归档不能用 `extension()`。** `x.tar.gz` 只会给出 `gz`，整本书就"消失"了。
//!    必须按**长后缀优先**匹配（`.tar.gz` 排在 `.tar` 前面）。
//! 2. **自然序**：`1, 2, 10` 不是 `1, 10, 2`。顺序错了整本页码都错位。
//! 3. **上层只认 `archive_entries()` 一个入口。** 每加一种格式就 if 一处，
//!    漏一处就是"某种格式整本消失"（`.cbz` 那次就是这么来的）。

use std::cmp::Ordering;
use std::path::{Path, PathBuf};

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
