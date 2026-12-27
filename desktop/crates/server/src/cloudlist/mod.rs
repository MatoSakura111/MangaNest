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

mod model;
mod ledger;
mod listing;
mod cache;
mod import;
mod cleanup;
mod tests;

pub use cache::invalidate_cache;
pub use import::import;
pub use ledger::Ledger;
pub use listing::{audit, collect};
pub use model::{group_objects, Group, LIST_LIMIT};
pub(crate) use cleanup::{
    collect_telegraph_targets, collect_tg_plan, collect_u64_ids, ledger_path_of, matching_ledger,
    placeholder_content, prune_s3_refs, reconcile_s3_ledger, reconcile_tg_ledger, record_matches_ids,
    record_msg_ids, record_store_of, remove_ledger_records, s3_patch_from_rec,
    telegraph_path_from_url, tg_record_patch, untracked_image_count, update_telegraph_placeholders,
    LedgerRemoval, TgPlan,
};

use cache::{cache_path, cache_read, cache_write};
use ledger::{
    entry, has_refs, local_exists, local_paths, object_url, pack_thumb_url, page_count, prefix_of,
    relay_enabled, sort_books, store_of,
};
use listing::{audit_books, bucket_books, ledger_books, legacy_pages, loose_report, BucketArgs};
use model::{pack_name, page_no, split_obj, CACHE_TTL, STALE_SEC};
