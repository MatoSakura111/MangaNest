//! 搬家（换库）：把一本书从它现在的云端库整本搬到另一个库。
//!
//! 账本里存的是**引用**（Telegram 是 file_id、S3 是对象键），换库就作废，
//! 没有"改个指向"的捷径。所以顺序固定：
//!
//! ```text
//! 新库放一份 → 改账本（store 换成新库、引用换成新的）→ 删源库那份
//! ```
//!
//! 图的来源自动选：盘上还有就读盘（只花一次上传）；盘上没了就整包取回 /
//! 逐页下到 tmp。源库那份**一直留到成功之后**，所以失败/取消都能无损退回原库。
//!
//! 关键的一条（现场教训）：传的过程中**老引用一个都不动**，
//! 新图记在 `moveFiles` 里。传到一半被杀，书还挂在原来的库上照样能读；
//! 下次再点「搬到别的库」会接着传（已传的跳过）。

use std::path::PathBuf;
use std::sync::Arc;
use serde_json::{Map, Value};
use mh_core::bookid::book_id_str;
use mh_core::media;
use crate::cloud::Driver;
use crate::queue::{fail, pack, pages, s_of, Item, Outcome, Queue};
use crate::state::AppState;

mod part_a;
mod tests;
pub use part_a::*;
pub use tests::*;
