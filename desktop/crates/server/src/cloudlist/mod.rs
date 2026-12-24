//! 云端清单：把「每个库远端到底有什么」列成前端能直接画的一份数据。
//!
//! 两条来源分开标注，**不混着猜**（现版 `cloudlist.py` 的核心口径）：
//!
//! - `source:"remote"`：真去列桶（ListObjectsV2）。桶里有什么就是什么。
//! - `source:"ledger"`：本机 `index.json` 的记录。Telegram 频道**列不出历史消息**
//!   （Bot API 没有 getChatHistory），所以那一半只能报账本，并标「未核验」。
//!
//! 云端书的形状由上传那侧定死（见 `s3.put_page / put_pack`）：
//!
//! ```text
//! 一页    <prefix>/<书id>/p0001.jpg
//! 整包    <prefix>/<书id>/book.zip / book.pdf / book.tar.gz
//! ```
//!
//! 形状不对的对象**一律不认**（不猜"这可能是本书"）。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use serde_json::{json, Map, Value};
use mh_core::bookid::book_id_str;
use mh_core::media;
use mh_core::sigv4::uri_encode;
use crate::cloud::meta;
use crate::cloud::{self, Driver};
use crate::state::AppState;
use mh_core::clock::now_secs as now_secs;
use mh_core::store::s as s_of;

mod part_a;
mod part_b;
mod tests;
pub use part_a::*;
pub use part_b::*;
pub use tests::*;
pub use part_a::invalidate_cache;
