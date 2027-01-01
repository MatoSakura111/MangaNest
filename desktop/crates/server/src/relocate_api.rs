//! 目录对齐（`/api/library/stale` + `/api/library/relocate`）。
//!
//! 解决的是这件事：用户在资源管理器里把番/书目录改了名或搬了家，
//! 账本里记的还是旧路径 —— 书在书架上"消失"了，上传进度也对不上。
//!
//! 口径（宁可不动也不猜错）：
//! - **只认"同名唯一命中"**：新位置必须在当前书单里**只有一本**同名的；
//!   两本同名就进 `skipped` 让人自己看，不替用户挑。
//! - **落盘前自动备份 data**（`pre-relocate`）—— 这是改账本，不是改缓存。
//! - `data/split_open/<hash>` 是软件自己的解包临时目录：
//!   目录还在 = 上传中的凭证（`protected`，不动）；目录没了 = 残留（`leftovers`，可清）。
//! - 合集条目（`library.json`）**这一版不碰**：它的结构还没在 Rust 侧接管，
//!   假装处理了比不处理更糟。响应里 `entries: []` + `note` 说清楚。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use mh_core::bookid;
use mh_core::dataguard;
use mh_core::library;

use crate::state::AppState;

fn jerr(msg: impl Into<String>) -> Response {
    axum::Json(json!({"ok": false, "error": msg.into()})).into_response()
}

use mh_core::store::s;

/// 孤儿进度键归档 TTL：7 天未再写入才归档（先写 `.bak`，不直接删）。
const ORPHAN_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// LIB-01 稳定副键：首图链接/摘要 + 总字节 + 页数 + 卷数（与路径无关）。
/// 主键 `book_id` 算法绝不改；副键只用于 relocate 后关联迁移映射。
fn book_secondary_key(b: &library::Book) -> String {
    let first = b
        .pages
        .first()
        .and_then(|p| p.get("url"))
        .and_then(Value::as_str)
        .unwrap_or(b.thumb_source.as_str());
    bookid::stable_secondary_key(first, b.bytes, b.total_images as u64, b.archive_count as u64)
}

/// 路径最后一段（`<zip>#<子话>` 取子话；`f:`/`p:` 前缀先剥掉）。
fn tail_name(raw: &str) -> String {
    let p = raw.rsplit('#').next().unwrap_or(raw);
    let p = p.trim_start_matches("f:").trim_start_matches("p:");
    let p = p.trim_end_matches(['\\', '/']);
    p.rsplit(['\\', '/'])
        .next()
        .unwrap_or(p)
        .trim()
        .to_string()
}

/// Windows 路径大小写不敏感，用小写作为同名索引键。
fn tail_key(raw: &str) -> String {
    let t = tail_name(raw);
    if cfg!(windows) {
        t.to_lowercase()
    } else {
        t
    }
}

/// 分话书的 path 是 `<zip>#<子话>`：查盘存不存在要剥掉 `#` 后半段。
fn disk_path(real: &str) -> &str {
    real.split_once('#').map(|(f, _)| f).unwrap_or(real)
}

/// `data/split_open/<hash>/…` → `Some(那个 hash 目录)`。
fn split_open_dir(data_dir: &Path, real: &str) -> Option<PathBuf> {
    let root = data_dir.join("split_open");
    let p = Path::new(real);
    if !p.starts_with(&root) {
        return None;
    }
    let rel = p.strip_prefix(&root).ok()?;
    let first = rel.components().next()?;
    Some(root.join(first.as_os_str()))
}

struct Scan {
    /// 旧路径 → 新路径（同名唯一命中）
    records: Vec<Value>,
    /// 对不上/有歧义的
    skipped: Vec<Value>,
    /// 解包临时目录残留：`(目录, 坏记录数)`
    leftovers: Vec<(PathBuf, u32)>,
    /// 上传中的分卷凭证（目录还在）
    protected: Vec<Value>,
}

/// 扫一遍"账本里的旧路径 vs 盘上现在的书单"。
///
/// `books` 是当前扫描结果（调用方给，允许旧快照）：只有它的路径才算"现在的位置"。
fn inspect(state: &AppState, books: &[library::Book], with_suggest: bool) -> Scan {
    // 同名 → 现在的位置。只有**唯一**才认。
    let mut by_tail: HashMap<String, Vec<String>> = HashMap::new();
    let mut by_path: HashMap<&str, &library::Book> = HashMap::new();
    for b in books {
        by_path.insert(b.path.as_str(), b);
        let t = tail_key(&b.path);
        if !t.is_empty() {
            by_tail.entry(t).or_default().push(b.path.clone());
        }
    }

    let mut out = Scan {
        records: Vec::new(),
        skipped: Vec::new(),
        leftovers: Vec::new(),
        protected: Vec::new(),
    };
    let mut leftover_map: HashMap<PathBuf, u32> = HashMap::new();

    for (key, rec) in state.index.pairs() {
        let real = {
            let p = s(rec.get("path"));
            if p.is_empty() {
                key.clone()
            } else {
                p
            }
        };
        if Path::new(disk_path(&real)).exists() {
            continue;
        }
        // 解包临时目录：分两类，别混进"用户搬过目录"里吓人
        if let Some(dir) = split_open_dir(&state.data_dir, disk_path(&real)) {
            if dir.is_dir() {
                out.protected.push(json!({"old": real, "dir": dir.to_string_lossy()}));
            } else {
                *leftover_map.entry(dir).or_insert(0) += 1;
            }
            continue;
        }
        if !with_suggest {
            out.records.push(json!({"old": real, "new": Value::Null, "reason": ""}));
            continue;
        }
        let tail = tail_key(&real);
        let hits = by_tail.get(&tail).cloned().unwrap_or_default();
        if hits.len() == 1 {
            let sec = by_path
                .get(hits[0].as_str())
                .map(|b| book_secondary_key(b))
                .unwrap_or_default();
            out.records.push(json!({
                "old": real, "new": hits[0], "reason": "同名唯一命中",
                "secondaryKey": sec
            }));
        } else {
            out.skipped.push(json!({
                "old": real,
                "files": rec
                    .get("pageFiles")
                    .and_then(Value::as_object)
                    .map(|m| m.len())
                    .unwrap_or(0),
                "reason": if hits.is_empty() {
                    "盘上找不到同名目录（可能已删）"
                } else {
                    "有多本同名，不敢替你挑"
                },
                "suggest": hits.first().cloned().unwrap_or_default(),
            }));
        }
    }
    out.leftovers = leftover_map.into_iter().collect();
    out.leftovers.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// 当前书单：优先用缓存快照；没有就扫一次（这两个接口都是用户点出来的动作）。
async fn books_now(state: &Arc<AppState>) -> Vec<library::Book> {
    let cfg = state.store.config();
    let mut out = Vec::new();
    for r in library::scan_roots(&cfg) {
        let p = PathBuf::from(&r);
        if let Some(snap) = state.library.cached(&p) {
            out.extend(snap.books.iter().cloned());
            continue;
        }
        let svc = state.library.clone();
        let pp = p.clone();
        if let Ok(snap) = tokio::task::spawn_blocking(move || svc.snapshot(&pp, true)).await {
            out.extend(snap.books.iter().cloned());
        }
    }
    out
}

/// `GET /api/library/stale` —— 书架顶上那条"发现 N 处目录可能被移动"。
pub async fn get_stale(State(state): State<Arc<AppState>>) -> Response {
    let books = books_now(&state).await;
    let scan = inspect(&state, &books, true);
    let leftovers: Vec<Value> = scan
        .leftovers
        .iter()
        .map(|(d, n)| json!({"dir": d.to_string_lossy(), "files": n}))
        .collect();
    axum::Json(json!({
        "records": scan.records,
        "entries": [],
        "leftovers": leftovers,
        "protected": scan.protected,
        "note": "合集条目（library.json）这一版还没接，entries 恒为空",
    }))
    .into_response()
}

/// 单行重定位的原子应用：先把索引键 `old → new`，再迁移 store 记录（路径关联 + 进度键）。
/// 任一步失败都把索引回滚回 `old` 并返回 Err（store 迁移函数写盘失败时内存/磁盘保持不变），
/// 保证失败行「索引留旧、记录也还是旧状态」一致，不出现半迁移（索引指新路径、记录仍旧）。
///
/// 迁移动作用闭包注入（生产传 `store.migrate_*`，测试传可失败闭包），便于单测构造 store 失败。
fn apply_row_with<MP, MG>(
    index: &mh_core::index::Index,
    old: &str,
    new: &str,
    secondary_key: Option<&str>,
    migrate_paths: MP,
    migrate_progress: MG,
) -> Result<(), String>
where
    MP: FnOnce(&str, &str, Option<&str>) -> Result<bool, String>,
    MG: FnOnce(&str, &str) -> Result<bool, String>,
{
    match index.rename_key(old, new) {
        Ok(true) => {
            if let Err(e) = migrate_paths(old, new, secondary_key) {
                // 迁移失败 → 回滚索引，保证索引与记录一致（回滚失败仅留痕）。
                if let Err(re) = index.rename_key(new, old) {
                    tracing::error!(error = %re, "重定位失败回滚索引失败");
                }
                return Err(format!("路径关联迁移失败：{e}"));
            }
            if let Err(e) = migrate_progress(old, new) {
                if let Err(re) = index.rename_key(new, old) {
                    tracing::error!(error = %re, "重定位失败回滚索引失败");
                }
                return Err(format!("进度键迁移失败：{e}"));
            }
            Ok(())
        }
        Ok(false) => Err("目标位置已经有记录（不敢覆盖）".to_string()),
        Err(e) => Err(format!("写账本失败：{e}")),
    }
}

/// `POST /api/library/relocate`
///
/// - `{dryRun:true}`：只给建议（records/skipped），不动任何东西
/// - `{dryRun:false}`：把能对上的记录搬到新路径（先备份 data）
/// - `{dryRun:false, purgeLeftovers:true}`：清掉解包临时目录的残留记录（先备份）
pub async fn post_relocate(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let dry = body.get("dryRun").and_then(Value::as_bool).unwrap_or(true);

    if body
        .get("purgeLeftovers")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return purge_leftovers(&state, dry).await;
    }

    let books = books_now(&state).await;
    let scan = inspect(&state, &books, true);
    let skipped: Vec<Value> = scan.skipped.clone();

    if dry {
        return axum::Json(json!({
            "dryRun": true,
            "records": scan.records,
            "entries": [],
            "skipped": skipped,
            "note": "只预览，没动任何文件；entries（合集条目）这一版还没接",
        }))
        .into_response();
    }

    if scan.records.is_empty() {
        return axum::Json(json!({
            "dryRun": false, "records": [], "entries": [], "skipped": skipped,
            "note": "没有能自动对齐的记录",
        }))
        .into_response();
    }

    // 改账本前先备份（失败就别动：宁可这次不对齐，也不能把账本改坏）
    let backup = {
        let data = state.data_dir.clone();
        match tokio::task::spawn_blocking(move || dataguard::make_backup(&data, "pre-relocate")).await
        {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => return jerr(format!("备份失败，未改动任何记录：{e}")),
            Err(e) => return jerr(format!("备份失败，未改动任何记录：{e}")),
        }
    };

    let mut applied = Vec::new();
    let mut failed = Vec::new();
    for row in &scan.records {
        let old = row["old"].as_str().unwrap_or("");
        let new = row["new"].as_str().unwrap_or("");
        if old.is_empty() || new.is_empty() {
            continue;
        }
        let skey = row.get("secondaryKey").and_then(Value::as_str).unwrap_or("");
        let skey_opt = if skey.is_empty() { None } else { Some(skey) };
        // 单行原子：索引改名 + store 迁移要么全成，要么索引回滚、记录不动。
        match apply_row_with(
            &state.index,
            old,
            new,
            skey_opt,
            |o, n, s| state.store.migrate_relocated_paths(o, n, s),
            |o, n| state.store.migrate_progress_id(o, n),
        ) {
            Ok(()) => applied.push(row.clone()),
            Err(why) => failed.push(json!({"old": old, "why": why})),
        }
    }
    // 账本变了，书架的云端合并要重算
    let cfg = state.store.config();
    for r in library::scan_roots(&cfg) {
        state.library.bust(Some(Path::new(&r)));
    }
    let mut orphans_archived = 0usize;
    if !applied.is_empty() {
        state.sync.mark_dirty(false);
        // 幸存路径 = 当前扫描书 + 索引里所有记录（含 cloudOnly）+ 别名表由 Store 内部合并
        let mut alive: Vec<String> = books.iter().map(|b| b.path.clone()).collect();
        for (_, rec) in state.index.pairs() {
            let p = s(rec.get("path"));
            if !p.is_empty() {
                alive.push(p);
            }
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        match state.store.gc_orphan_progress(&alive, now_ms, ORPHAN_TTL_MS) {
            Ok((n, _)) => orphans_archived = n,
            Err(e) => failed.push(json!({"old": "", "why": format!("孤儿进度归档失败：{e}")})),
        }
    }

    axum::Json(json!({
        "dryRun": false,
        "records": applied,
        "entries": [],
        "skipped": skipped,
        "failed": failed,
        "orphansArchived": orphans_archived,
        "backup": backup.get("name").cloned().unwrap_or(json!("")),
    }))
    .into_response()
}

/// 清解包临时目录的残留记录。
async fn purge_leftovers(state: &Arc<AppState>, dry: bool) -> Response {
    let leftovers = {
        let books: Vec<library::Book> = Vec::new();
        inspect(state, &books, false).leftovers
    };
    let total: u32 = leftovers.iter().map(|(_, n)| *n).sum();
    let dirs: Vec<Value> = leftovers
        .iter()
        .map(|(d, n)| json!({"dir": d.to_string_lossy(), "files": n}))
        .collect();
    if dry || total == 0 {
        return axum::Json(json!({
            "dryRun": dry,
            "purgeLeftovers": {"removed": 0, "wouldRemove": total, "dirs": dirs},
        }))
        .into_response();
    }

    let backup = {
        let data = state.data_dir.clone();
        match tokio::task::spawn_blocking(move || dataguard::make_backup(&data, "pre-purge")).await
        {
            Ok(Ok(v)) => v.get("name").cloned().unwrap_or(json!("")),
            Ok(Err(e)) => return jerr(format!("备份失败，未删除记录：{e}")),
            Err(e) => return jerr(format!("备份失败，未删除记录：{e}")),
        }
    };

    let mut removed = 0u32;
    let mut skipped = Vec::new();
    for (key, rec) in state.index.pairs() {
        let real = {
            let p = s(rec.get("path"));
            if p.is_empty() {
                key
            } else {
                p
            }
        };
        let Some(dir) = split_open_dir(&state.data_dir, disk_path(&real)) else {
            continue;
        };
        if dir.is_dir() {
            continue; // 还在上传，别碰
        }
        match state.index.remove(&real) {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(e) => skipped.push(json!({"old": real, "why": format!("{e}")})),
        }
    }
    axum::Json(json!({
        "dryRun": false,
        "purgeLeftovers": {
            "removed": removed, "dirs": dirs, "backup": backup, "skipped": skipped,
        },
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use serde_json::json;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-rel-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn state_with(root: &Path, data: &Path) -> Arc<AppState> {
        std::fs::create_dir_all(data).unwrap();
        let cfg = json!({"mangaRoot": root.to_string_lossy()});
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        AppState::with_cloud(
            PathBuf::from("web"),
            data.to_path_buf(),
            Arc::new(NullHost),
            Hub::real(),)
    }

    fn make_book(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        for i in 1..=2 {
            std::fs::write(dir.join(format!("{i:03}.jpg")), b"x").unwrap();
        }
    }

    fn put_rec(st: &Arc<AppState>, path: &str, pages: u32) {
        let mut rec = Map::new();
        rec.insert("path".into(), json!(path));
        rec.insert("title".into(), json!("书"));
        let mut pf = Map::new();
        for i in 1..=pages {
            pf.insert(i.to_string(), json!(format!("mh/{i}.jpg")));
        }
        rec.insert("pageFiles".into(), Value::Object(pf));
        st.index.put(path, rec).unwrap();
    }

    async fn body_of<F: std::future::Future<Output = Response>>(f: F) -> Value {
        let resp = f.await;
        let b = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        serde_json::from_slice(&b).unwrap()
    }

    fn map(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap_or_default()
    }

    /// 旧路径没了 → 按"同名唯一命中"对齐，进度一页不丢，落盘前有备份。
    #[tokio::test]
    async fn relocate_moves_record_to_unique_match_and_keeps_progress() {
        let data = tmp("rel-data");
        let root = tmp("rel-root");
        let new = root.join("新分类").join("书一");
        make_book(&new);
        let old = root.join("旧分类").join("书一");
        let st = state_with(&root, &data);
        put_rec(&st, &old.to_string_lossy(), 2);

        let stale = body_of(get_stale(State(Arc::clone(&st)))).await;
        let recs = stale["records"].as_array().unwrap();
        assert_eq!(recs.len(), 1, "{stale}");
        assert_eq!(recs[0]["old"], json!(old.to_string_lossy()));
        assert_eq!(recs[0]["new"], json!(new.to_string_lossy()));

        let pre = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": true}))),
        ))
        .await;
        assert_eq!(pre["dryRun"], true);
        assert_eq!(pre["records"].as_array().unwrap().len(), 1, "{pre}");
        assert!(st.index.get(&old.to_string_lossy()).is_some(), "预览不许动账本");

        let rep = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false}))),
        ))
        .await;
        assert_eq!(rep["records"].as_array().unwrap().len(), 1, "{rep}");
        assert!(rep["backup"].as_str().unwrap().starts_with("mh-data-"), "{rep}");
        assert!(st.index.get(&old.to_string_lossy()).is_none());
        let got = st.index.get(&new.to_string_lossy()).expect("记录应当挂到新路径");
        assert_eq!(
            got.get("pageFiles").and_then(Value::as_object).map(|m| m.len()),
            Some(2),
            "上传进度不能丢：{got:?}"
        );
        assert_eq!(got.get("path").and_then(Value::as_str), Some(new.to_string_lossy().as_ref()));

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 分话书的 path 是 `<zip>#<子话>`：zip 在盘上就不算漂移。
    ///
    /// 2026-11-23 实测踩到：不剥 `#` 就把 17 条分话记录全报成"目录被移动"，
    /// 而且建议的新路径就是它自己 —— 点一下"对齐"等于原地改名，纯噪音。
    #[tokio::test]
    async fn archive_split_paths_are_not_drift() {
        let data = tmp("split-data");
        let root = tmp("split-root");
        std::fs::create_dir_all(&root).unwrap();
        let zip = root.join("某本.zip");
        std::fs::write(&zip, b"PK\x05\x06").unwrap();
        let st = state_with(&root, &data);
        let split = format!("{}#002_第2話", zip.to_string_lossy());
        put_rec(&st, &split, 4);

        let stale = body_of(get_stale(State(Arc::clone(&st)))).await;
        assert!(
            stale["records"].as_array().unwrap().is_empty(),
            "zip 还在，分话记录不该算漂移：{stale}"
        );

        let pre = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": true}))),
        ))
        .await;
        assert!(pre["records"].as_array().unwrap().is_empty(), "{pre}");
        assert!(pre["skipped"].as_array().unwrap().is_empty(), "{pre}");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 两本同名 → 跳过，不许替用户挑。
    #[tokio::test]
    async fn ambiguous_names_are_skipped_not_guessed() {
        let data = tmp("amb-data");
        let root = tmp("amb-root");
        make_book(&root.join("A").join("书一"));
        make_book(&root.join("B").join("书一"));
        let st = state_with(&root, &data);
        put_rec(&st, &root.join("旧").join("书一").to_string_lossy(), 1);

        let pre = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": true}))),
        ))
        .await;
        assert!(pre["records"].as_array().unwrap().is_empty(), "{pre}");
        let sk = pre["skipped"].as_array().unwrap();
        assert_eq!(sk.len(), 1);
        assert!(sk[0]["reason"].as_str().unwrap().contains("同名"), "{sk:?}");

        // 落盘也不许动
        let rep = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false}))),
        ))
        .await;
        assert!(rep["records"].as_array().unwrap().is_empty());
        assert!(st.index.get(&root.join("旧").join("书一").to_string_lossy()).is_some());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// data/split_open 下的残留：列出来、能清掉；目录还在的算 protected 不动。
    #[tokio::test]
    async fn leftovers_are_listed_and_purged_but_live_ones_are_protected() {
        let data = tmp("lo-data");
        let root = tmp("lo-root");
        make_book(&root.join("书"));
        let st = state_with(&root, &data);

        let gone = data.join("split_open").join("deadhash");
        let live = data.join("split_open").join("livehash");
        std::fs::create_dir_all(&live).unwrap();
        put_rec(&st, &gone.join("书.zip").to_string_lossy(), 3);
        put_rec(&st, &live.join("书.zip").to_string_lossy(), 1);

        let stale = body_of(get_stale(State(Arc::clone(&st)))).await;
        assert_eq!(stale["leftovers"].as_array().unwrap().len(), 1, "{stale}");
        assert_eq!(stale["leftovers"][0]["files"], 1);
        assert_eq!(stale["protected"].as_array().unwrap().len(), 1, "{stale}");

        let rep = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false, "purgeLeftovers": true}))),
        ))
        .await;
        assert_eq!(rep["purgeLeftovers"]["removed"], 1, "{rep}");
        assert!(st.index.get(&gone.join("书.zip").to_string_lossy()).is_none());
        assert!(
            st.index.get(&live.join("书.zip").to_string_lossy()).is_some(),
            "还在上传的凭证不许删"
        );
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn tail_name_and_disk_path_extract_segments() {
        assert_eq!(tail_name(r"D:\lib\cat\书一"), "书一");
        assert_eq!(tail_name("D:/lib/cat/书二"), "书二");
        assert_eq!(tail_name(r"D:\lib\合集.zip#002_第2話"), "002_第2話");
        assert_eq!(tail_name(r"f:D:\lib\书三"), "书三");
        assert_eq!(tail_name(r"p:D:\lib\合集.zip#ep1"), "ep1");
        assert_eq!(tail_name("  书四  "), "书四");
        assert_eq!(tail_name(r"D:\lib\cat\书一\"), "书一");
        assert_eq!(tail_name("D:/lib/cat/书二///"), "书二");
        assert_eq!(tail_name(r"D:\lib\合集.zip#002_第2話/"), "002_第2話");
        assert_eq!(tail_name("///"), "");
        assert_eq!(tail_name(""), "");

        assert_eq!(disk_path(r"D:\lib\书一"), r"D:\lib\书一");
        assert_eq!(disk_path(r"D:\lib\合集.zip#002_第2話"), r"D:\lib\合集.zip");
        assert_eq!(disk_path(r"D:\lib\a.zip#b#c"), r"D:\lib\a.zip");
        assert_eq!(disk_path("D:/lib/书一/"), "D:/lib/书一/");
    }

    #[test]
    fn split_open_dir_matches_only_children_of_split_open() {
        let data = Path::new(r"D:\app\data");
        let root = data.join("split_open");

        assert_eq!(
            split_open_dir(data, r"D:\app\data\split_open\abc123\book.zip"),
            Some(root.join("abc123"))
        );
        assert_eq!(
            split_open_dir(data, r"D:\app\data\split_open\abc123"),
            Some(root.join("abc123"))
        );
        assert_eq!(
            split_open_dir(data, "D:/app/data/split_open/abc123/sub/a.zip"),
            Some(root.join("abc123"))
        );
        assert_eq!(split_open_dir(data, r"D:\app\data\split_open"), None);
        assert_eq!(
            split_open_dir(data, r"D:\app\data\split_open2\abc123\book.zip"),
            None
        );
        assert_eq!(split_open_dir(data, r"D:\other\split_open\abc123"), None);
    }

    #[tokio::test]
    async fn missing_target_is_skipped_and_noop_relocate_creates_no_backup() {
        let data = tmp("miss-data");
        let root = tmp("miss-root");
        make_book(&root.join("另一本书"));
        let st = state_with(&root, &data);
        let missing = root.join("已删除").join("找不到");
        put_rec(&st, &missing.to_string_lossy(), 3);

        let rep = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false}))),
        ))
        .await;
        assert!(rep["records"].as_array().unwrap().is_empty(), "{rep}");
        assert!(rep.get("backup").is_none(), "无可对齐记录不应备份：{rep}");
        let skipped = rep["skipped"].as_array().unwrap();
        assert_eq!(skipped.len(), 1);
        assert_eq!(skipped[0]["files"], 3);
        assert_eq!(skipped[0]["suggest"], "");
        assert!(st.index.get(&missing.to_string_lossy()).is_some());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn existing_book_same_root_is_not_reported_as_drift() {
        let data = tmp("same-data");
        let root = tmp("same-root");
        let book = root.join("书一");
        make_book(&book);
        let st = state_with(&root, &data);
        put_rec(&st, &book.to_string_lossy(), 2);

        let stale = body_of(get_stale(State(Arc::clone(&st)))).await;
        assert!(stale["records"].as_array().unwrap().is_empty(), "{stale}");
        assert!(stale["leftovers"].as_array().unwrap().is_empty(), "{stale}");
        assert!(stale["protected"].as_array().unwrap().is_empty(), "{stale}");

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn purge_leftovers_dry_run_and_empty_case_do_not_modify_index() {
        let data = tmp("purge-dry-data");
        let root = tmp("purge-dry-root");
        std::fs::create_dir_all(&root).unwrap();
        let st = state_with(&root, &data);

        // 无残留时 dryRun:false 也不删不备份
        let empty = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false, "purgeLeftovers": true}))),
        ))
        .await;
        assert_eq!(empty["purgeLeftovers"]["removed"], 0);
        assert_eq!(empty["purgeLeftovers"]["wouldRemove"], 0);

        // 有残留但 dryRun:true 时只统计不删除
        let gone = data.join("split_open").join("gonehash").join("book.zip");
        put_rec(&st, &gone.to_string_lossy(), 1);
        let dry = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": true, "purgeLeftovers": true}))),
        ))
        .await;
        assert_eq!(dry["dryRun"], true);
        assert_eq!(dry["purgeLeftovers"]["removed"], 0);
        assert_eq!(dry["purgeLeftovers"]["wouldRemove"], 1);
        assert!(st.index.get(&gone.to_string_lossy()).is_some());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn relocate_refuses_to_overwrite_existing_target_record() {
        let data = tmp("col-data");
        let root = tmp("col-root");
        let new = root.join("新位置").join("撞车书");
        make_book(&new);
        let old = root.join("旧位置").join("撞车书");
        let st = state_with(&root, &data);
        put_rec(&st, &old.to_string_lossy(), 1);

        // 预先在目标键下放一条记录（path 指向不存在处以进入冲突路径）
        let mut blocker = Map::new();
        blocker.insert("path".into(), json!(root.join("别处不存在").to_string_lossy()));
        blocker.insert("title".into(), json!("占位"));
        st.index.put(&new.to_string_lossy(), blocker).unwrap();

        let rep = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false}))),
        ))
        .await;
        let failed = rep["failed"].as_array().unwrap();
        assert_eq!(failed.len(), 1, "{rep}");
        assert!(rep["records"].as_array().unwrap().is_empty(), "{rep}");
        assert!(st.index.get(&old.to_string_lossy()).is_some());
        assert_eq!(
            st.index
                .get(&new.to_string_lossy())
                .and_then(|m| m.get("title").and_then(Value::as_str).map(str::to_string)),
            Some("占位".to_string())
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn case_only_rename_matches_on_windows() {
        let data = tmp("case-data");
        let root = tmp("case-root");
        let new = root.join("NewCat").join("mybook");
        make_book(&new);
        let old = root.join("OldCat").join("MyBook");
        let st = state_with(&root, &data);
        put_rec(&st, &old.to_string_lossy(), 2);

        let pre = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": true}))),
        ))
        .await;
        if cfg!(windows) {
            let recs = pre["records"].as_array().unwrap();
            assert_eq!(recs.len(), 1, "{pre}");
            assert_eq!(recs[0]["old"], json!(old.to_string_lossy()));
            assert_eq!(recs[0]["new"], json!(new.to_string_lossy()));
        } else {
            assert!(pre["records"].as_array().unwrap().is_empty(), "{pre}");
        }

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn split_open_hash_path_uses_disk_path_consistently() {
        let data = tmp("hash-data");
        let root = tmp("hash-root");
        std::fs::create_dir_all(&root).unwrap();
        let st = state_with(&root, &data);

        let base = data.join("split_open").join("deadhash");
        let rec_path = format!("{}#part1", base.to_string_lossy());
        put_rec(&st, &rec_path, 1);

        let stale = body_of(get_stale(State(Arc::clone(&st)))).await;
        let leftovers = stale["leftovers"].as_array().unwrap();
        assert_eq!(leftovers.len(), 1, "{stale}");
        assert_eq!(leftovers[0]["dir"], json!(base.to_string_lossy()));

        let rep = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false, "purgeLeftovers": true}))),
        ))
        .await;
        assert_eq!(rep["purgeLeftovers"]["removed"], 1, "{rep}");
        assert_eq!(
            rep["purgeLeftovers"]["dirs"][0]["dir"],
            json!(base.to_string_lossy())
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// LIB-01：relocate 成功后旧 id 的进度、hiddenBooks、libSets 键迁到新路径，
    /// 同时写入路径别名与稳定副键映射；搬家后新 id 进度仍可查。
    #[tokio::test]
    async fn relocate_migrates_progress_hidden_sets_and_records_alias() {
        let data = tmp("lib01-data");
        let root = tmp("lib01-root");
        let new = root.join("新分类").join("书一");
        make_book(&new);
        let old = root.join("旧分类").join("书一");
        let st = state_with(&root, &data);
        put_rec(&st, &old.to_string_lossy(), 2);

        let old_id = bookid::book_id_str(&old.to_string_lossy());
        let new_id = bookid::book_id_str(&new.to_string_lossy());
        let mut body = Map::new();
        body.insert("bookId".into(), json!(old_id));
        body.insert("page".into(), json!(3));
        body.insert("total".into(), json!(2));
        body.insert("at".into(), json!("100"));
        assert_eq!(st.store.set_progress_many(&[body], ""), 1);

        let old_norm = mh_core::norm_path(&old.to_string_lossy());
        let new_norm = mh_core::norm_path(&new.to_string_lossy());
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!([old_norm]));
        patch.insert(
            "libSets".into(),
            json!([{"id": "s1", "keys": [mh_core::book_key(&old.to_string_lossy(), false)]}]),
        );
        st.store.save_config(&patch);

        let rep = body_of(post_relocate(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"dryRun": false}))),
        ))
        .await;
        assert_eq!(rep["records"].as_array().unwrap().len(), 1, "{rep}");

        let pg = st.store.progress();
        assert!(pg["progress"].get(old_id.as_str()).is_none(), "旧 id 应迁走：{pg}");
        assert_eq!(pg["progress"][new_id.as_str()]["page"], json!(3));
        let cfg = st.store.config();
        assert_eq!(cfg["hiddenBooks"], json!([new_norm]));
        assert_eq!(
            cfg["libSets"][0]["keys"][0],
            json!(mh_core::book_key(&new.to_string_lossy(), false))
        );
        assert_eq!(cfg["bookPathAliases"][old_norm.as_str()], json!(new_norm));
        assert!(
            cfg["bookSecondaryKeys"]
                .as_object()
                .map(|m| !m.is_empty())
                .unwrap_or(false),
            "relocate 应写入副键映射：{cfg:?}"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// store 迁移失败时：索引必须回滚回 old、记录（config）保持不变，不留半迁移。
    #[test]
    fn relocate_rolls_back_index_when_store_migration_fails() {
        let data = tmp("rb-data");
        let root = tmp("rb-root");
        let st = state_with(&root, &data);
        let old = root.join("旧分类").join("书一");
        let new = root.join("新分类").join("书一");
        put_rec(&st, &old.to_string_lossy(), 2);
        let cfg_before = st.store.config();

        // 第一条 store 迁移注入失败（真实 store 在写盘失败时内存/磁盘保持不变）。
        let res = apply_row_with(
            &st.index,
            &old.to_string_lossy(),
            &new.to_string_lossy(),
            None,
            |_o, _n, _s| Err("模拟 store 迁移失败".to_string()),
            |_o, _n| Ok(false),
        );
        assert!(res.is_err(), "store 迁移失败应返回 Err：{res:?}");
        assert!(
            st.index.get(&old.to_string_lossy()).is_some(),
            "失败后索引应回到 old"
        );
        assert!(
            st.index.get(&new.to_string_lossy()).is_none(),
            "失败后索引不应停在 new"
        );
        assert_eq!(st.store.config(), cfg_before, "失败后 config 记录不应改变");

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 成功路径行为不变：索引落到 new，两条 store 迁移都执行。
    #[test]
    fn relocate_apply_row_success_moves_index_and_runs_migrations() {
        let data = tmp("ok-data");
        let root = tmp("ok-root");
        let st = state_with(&root, &data);
        let old = root.join("旧").join("书二");
        let new = root.join("新").join("书二");
        put_rec(&st, &old.to_string_lossy(), 1);
        let mut paths_called = false;
        let mut prog_called = false;
        let res = apply_row_with(
            &st.index,
            &old.to_string_lossy(),
            &new.to_string_lossy(),
            None,
            |_o, _n, _s| {
                paths_called = true;
                Ok(true)
            },
            |_o, _n| {
                prog_called = true;
                Ok(true)
            },
        );
        assert!(res.is_ok(), "{res:?}");
        assert!(paths_called && prog_called, "成功路径应执行两条迁移");
        assert!(st.index.get(&old.to_string_lossy()).is_none());
        assert!(st.index.get(&new.to_string_lossy()).is_some());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }
}
