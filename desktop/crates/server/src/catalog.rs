//! 书架合成：**盘上的书 + 云端账本** → 一份书单。
//!
//! 这是 `/api/library` 真正的核心（现版 `api_context.library()` + `_apply_rec()`）。
//! 三种书都要能看见：
//!
//! - 只在盘上（`diskOnly`）—— 没传过
//! - 盘上也有、云端也有 —— 正常状态
//! - **只剩云端**（`cloudOnly`）—— 本地删了就靠这条还能读回来，
//!   这正是"TG 当仓库"的意义
//!
//! 字段口径（前端就是这么读的，别改名）：
//!
//! | 字段 | 含义 |
//! |---|---|
//! | `pages` | telegra.ph 页面清单，`pages[0].url` 就是卡片上那个链接 |
//! | `uploaded` | 已经进云端的**张数**（不是页数） |
//! | `full` | 全部传完（前端「生成缺失链接」只挑 `full && diskOnly`） |
//! | `diskOnly` | 一张都没传过 |
//! | `canDownload` | 有没有真的 `fileId`（只有阅读页的书取不回来） |
//! | `store` / `storeLabel` | 在哪条库上（前端要回答"各自都在什么库"） |

use serde_json::{json, Map, Value};

use mh_core::index::{uploaded_count, Index};
use mh_core::library::Book;
use mh_core::media;
use mh_core::paths::norm_path;

/// 一条库（`normalize_stores` 的输出）。
pub type StoreRow = Map<String, Value>;

fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn n(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(x)) => x.as_i64().unwrap_or(0),
        Some(Value::String(x)) => x.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

/// 把云端记录铺到书对象上（现版 `_apply_rec`）。
fn apply_rec(b: &mut Map<String, Value>, rec: Option<&Map<String, Value>>, ctx: &ShelfCtx) {
    let empty = Map::new();
    let rec = rec.unwrap_or(&empty);

    let pages = rec.get("pages").cloned().unwrap_or(json!([]));
    let page_files_n = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| m.values().filter(|v| !v.is_null() && v.as_str() != Some("")).count())
        .unwrap_or(0);
    let file_id = s(rec.get("fileId"));
    // 传了一半的散页（partial=true 且没有整包 fileId）只是断点进度：
    // 不能当成「已经在云端库的书」贴标签，否则会出现「Telegram（无链接）」假云书、
    // 还挡住用户换库重传。进度本身仍保留在账本里供续传。
    let partial_unfinished = rec.get("partial").and_then(Value::as_bool).unwrap_or(false)
        && file_id.is_empty();

    b.insert("pages".into(), pages.clone());
    b.insert("fileId".into(), json!(file_id.clone()));

    let mut n_up = uploaded_count(rec);
    // 老书可能一条逐张记录都没有，但页面里有 images —— 不许谎报"未上传"
    if n_up == 0 {
        if let Some(arr) = pages.as_array() {
            if let Some(first) = arr.first() {
                n_up = n(first.get("images")).max(0) as usize;
            }
        }
    }

    let total = {
        let t = n(b.get("totalImages"));
        if t > 0 { t } else { n(rec.get("totalCount")) }
    };

    b.insert("uploaded".into(), json!(n_up));
    b.insert("uploadedTotal".into(), json!(total));
    b.insert(
        "full".into(),
        json!(!partial_unfinished && n_up > 0 && (total <= 0 || n_up as i64 >= total)),
    );
    b.insert("diskOnly".into(), json!(n_up == 0 || partial_unfinished));
    b.insert(
        "canDownload".into(),
        json!(!partial_unfinished && (page_files_n > 0 || !file_id.is_empty())),
    );
    let url = pages
        .as_array()
        .and_then(|a| a.first())
        .map(|p| s(p.get("url")))
        .unwrap_or_default();
    b.insert("url".into(), json!(url));

    let mode = {
        let m = s(rec.get("mode"));
        if !m.is_empty() {
            m
        } else if !file_id.is_empty() {
            "pack".to_string()
        } else {
            "pages".to_string()
        }
    };
    b.insert("uploadMode".into(), json!(mode));

    // 在哪条库上：老记录没写 store 的按**默认库**算（和 driver("") 读图口径一致），
    // 否则 31 本老书会显示成"不知道在哪个库"。
    // ⚠ 但**一张都没传过**的书不许显示成默认库 —— 它压根不在任何库里。
    let rec_store = s(rec.get("store"));
    let has_evidence = page_files_n > 0 || !file_id.is_empty()
        || b.get("pages").and_then(Value::as_array).map(|a| !a.is_empty()).unwrap_or(false);

    let row = if partial_unfinished {
        None
    } else if !rec_store.is_empty() {
        ctx.find_store(&rec_store)
    } else if has_evidence {
        ctx.find_store(&ctx.default_store)
    } else {
        None
    };
    let key = row.map(|r| s(r.get("key"))).filter(|k| !k.is_empty()).unwrap_or_else(|| {
        if partial_unfinished { String::new() } else { rec_store.clone() }
    });
    let label = row
        .map(|r| s(r.get("label")))
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| key.clone());
    b.insert("store".into(), json!(key));
    b.insert("storeLabel".into(), json!(label));
}

/// 合成所需的上下文（库列表 + 默认库）。
pub struct ShelfCtx {
    pub stores: Vec<StoreRow>,
    pub default_store: String,
}

impl ShelfCtx {
    fn find_store(&self, key: &str) -> Option<&StoreRow> {
        self.stores.iter().find(|r| s(r.get("key")) == key)
    }
}

/// 盘上的书 → 书架条目（含云端字段）。
pub fn merge_books(books: &[Book], idx: &Index, ctx: &ShelfCtx) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(books.len());
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    for b in books {
        let mut m = match serde_json::to_value(b) {
            Ok(Value::Object(m)) => m,
            _ => continue,
        };
        apply_rec(&mut m, idx.get(&b.path).as_ref(), ctx);
        let local = m.get("localExists").and_then(Value::as_bool).unwrap_or(true);
        let up = n(m.get("uploaded"));
        m.insert("cloudOnly".into(), json!(!local && up > 0));
        seen.insert(norm_path(&b.path));
        out.push(Value::Object(m));
    }

    // 盘上没有、账本里有的书 → cloudOnly
    for rec in idx.all() {
        let p = s(rec.get("path"));
        let k = norm_path(&p);
        if k.is_empty() || seen.contains(&k) {
            continue;
        }
        out.push(cloud_only_book(&p, &rec, ctx));
    }
    out
}

/// 只剩云端的书。
fn cloud_only_book(path: &str, rec: &Map<String, Value>, ctx: &ShelfCtx) -> Value {
    let ext = path
        .to_lowercase()
        .rfind('.')
        .map(|i| path[i..].to_lowercase())
        .unwrap_or_default();

    let pf0 = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| m.values().filter(|v| !v.is_null() && v.as_str() != Some("")).count())
        .unwrap_or(0);
    let file_id = s(rec.get("fileId"));
    // 逐页的云端书**不是归档包**。以前一律给 archiveKind="zip"，
    // 卡片上就写成「ZIP · 283 页」—— 「咋都变成 zip 了」。
    let is_pack = !file_id.is_empty() && pf0 == 0;

    let title = {
        let t = s(rec.get("title"));
        if !t.is_empty() {
            t
        } else {
            path.rsplit('\\').next().unwrap_or(path).to_string()
        }
    };
    let total = n(rec.get("totalCount"));

    let mut m = Map::new();
    m.insert("id".into(), json!(mh_core::book_id(path)));
    m.insert(
        "key".into(),
        json!(mh_core::book_key(path, media::is_archive(path))),
    );
    m.insert("title".into(), json!(title));
    m.insert("path".into(), json!(path));
    m.insert(
        "folder".into(),
        json!(std::path::Path::new(path)
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()),
    );
    m.insert("category".into(), json!(""));
    m.insert("count".into(), json!(total));
    m.insert("totalImages".into(), json!(total));
    m.insert("pages".into(), json!([]));
    m.insert("localExists".into(), json!(false));
    m.insert(
        "archiveFile".into(),
        json!(std::path::Path::new(path).is_file()),
    );
    let kind = if is_pack {
        let k = s(rec.get("kind"));
        if !k.is_empty() {
            k
        } else if ext == ".pdf" {
            "pdf".to_string()
        } else {
            "zip".to_string()
        }
    } else {
        String::new()
    };
    m.insert("archiveKind".into(), json!(kind));
    m.insert("archiveExt".into(), json!(if is_pack { ext.clone() } else { String::new() }));
    m.insert("archiveCount".into(), json!(if is_pack { 1 } else { 0 }));
    m.insert("archiveImages".into(), json!(if is_pack { total } else { 0 }));
    m.insert("thumbSource".into(), json!("arch"));
    m.insert("bytes".into(), json!(n(rec.get("size"))));
    m.insert("mtime".into(), json!(0));
    m.insert("archiveSrc".into(), json!(""));
    m.insert("archiveRange".into(), json!([]));

    apply_rec(&mut m, Some(rec), ctx);
    m.insert("cloudOnly".into(), json!(true));
    Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx_with_default() -> ShelfCtx {
        let mut row = Map::new();
        row.insert("key".into(), json!("main"));
        row.insert("label".into(), json!("Telegram"));
        ShelfCtx {
            stores: vec![row],
            default_store: "main".into(),
        }
    }

    #[test]
    fn rec_fields_land_on_book() {
        let mut b = Map::new();
        b.insert("totalImages".into(), json!(100));
        b.insert("localExists".into(), json!(true));

        let mut rec = Map::new();
        rec.insert("pageFiles".into(), json!({"1":"a","2":"b"}));
        rec.insert("pages".into(), json!([{"url":"https://telegra.ph/x"}]));
        rec.insert("totalCount".into(), json!(100));

        apply_rec(&mut b, Some(&rec), &ctx_with_default());
        assert_eq!(n(b.get("uploaded")), 2);
        assert_eq!(b["full"], json!(false), "2/100 不算传完");
        assert_eq!(b["diskOnly"], json!(false));
        assert_eq!(b["canDownload"], json!(true));
        assert_eq!(b["url"], json!("https://telegra.ph/x"));
        assert_eq!(b["uploadMode"], json!("pages"));
        // 没写 store 但有上传证据 → 落到默认库
        assert_eq!(b["store"], json!("main"));
        assert_eq!(b["storeLabel"], json!("Telegram"));
    }

    #[test]
    fn partial_unfinished_upload_is_not_labelled_as_cloud_book() {
        let mut b = Map::new();
        b.insert("totalImages".into(), json!(228));
        b.insert("localExists".into(), json!(true));
        let mut rec = Map::new();
        rec.insert("partial".into(), json!(true));
        rec.insert("pageFiles".into(), json!({"1":"a","2":"b"}));
        rec.insert("totalCount".into(), json!(228));
        apply_rec(&mut b, Some(&rec), &ctx_with_default());
        assert_eq!(b["diskOnly"], json!(true));
        assert_eq!(b["full"], json!(false));
        assert_eq!(b["canDownload"], json!(false));
        assert_eq!(b["store"], json!(""));
        assert_eq!(b["storeLabel"], json!(""));
        assert_eq!(b["url"], json!(""));

        // 换库重传完成后（partial=false + 新页链接）恢复正常云端标签
        let mut done_rec = rec.clone();
        done_rec.insert("partial".into(), json!(false));
        done_rec.insert("store".into(), json!("r2"));
        done_rec.insert("pages".into(), json!([{"url":"https://example.com/p/1","images":228}]));
        let mut b2 = Map::new();
        b2.insert("totalImages".into(), json!(228));
        apply_rec(&mut b2, Some(&done_rec), &ctx_with_default());
        assert_eq!(b2["diskOnly"], json!(false));
        assert_eq!(b2["canDownload"], json!(true));
    }

    #[test]
    fn untransferred_book_has_no_store() {
        let mut b = Map::new();
        b.insert("totalImages".into(), json!(10));
        apply_rec(&mut b, None, &ctx_with_default());
        assert_eq!(n(b.get("uploaded")), 0);
        assert_eq!(b["diskOnly"], json!(true));
        assert_eq!(b["store"], json!(""), "一张都没传过的书不许显示成默认库");
    }

    #[test]
    fn full_flag_when_all_pages_up() {
        let mut b = Map::new();
        b.insert("totalImages".into(), json!(3));
        let mut rec = Map::new();
        rec.insert("pageFiles".into(), json!({"1":"a","2":"b","3":"c"}));
        apply_rec(&mut b, Some(&rec), &ctx_with_default());
        assert_eq!(b["full"], json!(true));
    }

    #[test]
    fn cloud_only_book_is_not_labelled_zip_when_pagewise() {
        let mut rec = Map::new();
        rec.insert("path".into(), json!("F:/gone/book"));
        rec.insert("title".into(), json!("消失的书"));
        rec.insert("pageFiles".into(), json!({"1":"a"}));
        rec.insert("totalCount".into(), json!(283));
        rec.insert("pages".into(), json!([{"url":"https://telegra.ph/y"}]));

        let v = cloud_only_book("F:/gone/book", &rec, &ctx_with_default());
        assert_eq!(v["cloudOnly"], json!(true));
        assert_eq!(v["localExists"], json!(false));
        assert_eq!(v["archiveKind"], json!(""), "逐页书不是归档");
        assert_eq!(v["archiveCount"], json!(0));
        assert_eq!(v["uploaded"], json!(1));
    }

    #[test]
    fn cloud_only_pack_is_labelled_by_kind() {
        let mut rec = Map::new();
        rec.insert("path".into(), json!("F:/gone/b.zip"));
        rec.insert("fileId".into(), json!("BQAC"));
        rec.insert("kind".into(), json!("zip"));
        rec.insert("totalCount".into(), json!(120));
        let v = cloud_only_book("F:/gone/b.zip", &rec, &ctx_with_default());
        assert_eq!(v["archiveKind"], json!("zip"));
        assert_eq!(v["archiveCount"], json!(1));
        assert_eq!(v["archiveImages"], json!(120));
    }
}
