//! 回收站重做 R1：统一存储 `RecycleStore`。
//!
//! 所有「删除」入口（动画 block / 在线卡隐藏 / 漫画隐藏）最终都汇到这一份
//! `<data_dir>/recycle_state.json`，前端 `GET /api/recycle` 只读这一份快照。
//!
//! 设计要点（防漂移）：
//! - **单向并入 + 恢复/彻底删除时两边同时删**：`animeBlocked` 是本地动画回收站的
//!   成员镜像（`block` 时两边一起写、`restore/purge` 时两边一起删）；外部脚本只写
//!   Store 的 anime 条目会保留，直到 restore/purge。
//! - **漫画双向同步**：`hiddenBooks` 是漫画的存活成员源，`MHIDDEN.forget` 直接写
//!   配置绕过 Store，所以每次同步都把 `hiddenBooks` 并入、把已不在其中的 manga
//!   条目移除（用户从别的入口恢复漫画后，回收站自动少一条）。
//! - 落盘一律走 `mh_core::atomic::atomic_json`（原子写），io 失败只留痕不 panic。
//! - 三个 `pub(crate)` 函数（`trashed_paths` / `record_trashed` /
//!   `remove_trashed_by_path`）只读写 `recycle_state.json`，**不写配置**，供并行票 R2 调用。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::state::AppState;

/// 落盘文件名（相对 `<data_dir>`）。
const STATE_FILE: &str = "recycle_state.json";

/// Store 里的一条回收站条目。
#[derive(Clone, Debug)]
struct Item {
    id: String,
    kind: String, // "anime" | "online" | "manga"
    title: String,
    path: String,
    deleted_at: u64, // Unix 秒
    reason: String,  // "removed" | "block" | "hidden"
    cover: String,
}

impl Item {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "kind": self.kind,
            "title": self.title,
            "path": self.path,
            "deletedAt": self.deleted_at,
            "reason": self.reason,
            "cover": self.cover,
        })
    }
}

/// 从一条 JSON 还原 Item（字段缺失容错）。
fn item_from_json(v: &Value) -> Option<Item> {
    let o = v.as_object()?;
    let path = o.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    let title = o.get("title").and_then(Value::as_str).unwrap_or("").to_string();
    let raw_id = o.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    if raw_id.is_empty() && path.is_empty() && title.is_empty() {
        return None;
    }
    let id = if raw_id.is_empty() {
        make_id(&path, &title)
    } else {
        raw_id
    };
    Some(Item {
        id,
        kind: o.get("kind").and_then(Value::as_str).unwrap_or("").to_string(),
        title,
        path,
        deleted_at: o.get("deletedAt").and_then(Value::as_u64).unwrap_or(0),
        reason: o.get("reason").and_then(Value::as_str).unwrap_or("").to_string(),
        cover: o.get("cover").and_then(Value::as_str).unwrap_or("").to_string(),
    })
}

fn state_file(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE)
}

/// 回收站 items 的进程内读改写互斥：`load→改→save` 并发会丢条目，各读写入口共用。
/// 只裹纯 items 读写，别把 `store.save_config` 卷进来（防反向加锁顺序死锁）。
fn items_lock() -> &'static Mutex<()> {
    static L: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

/// 当前 Unix 秒（禁 unwrap：取不到就 0）。
fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 统一规范化：trim → `\` 换 `/` → 去尾部 `/` → 小写。
fn norm_path(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// `id = "item:" + norm_path(path)`；path 为空用 title 兜底防碰撞。
fn make_id(path: &str, title: &str) -> String {
    let p = norm_path(path);
    if !p.is_empty() {
        format!("item:{p}")
    } else {
        format!("item:title:{}", norm_path(title))
    }
}

/// 路径末级文件夹名/文件名（给 title 兜底）。
fn title_from_path(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

/// 读配置里的字符串数组（缺省空）。
fn str_array(cfg: &Map<String, Value>, key: &str) -> Vec<String> {
    cfg.get(key)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 去重且去空（保序）。
fn dedup(v: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for x in v {
        if !x.is_empty() && seen.insert(x.clone()) {
            out.push(x);
        }
    }
    out
}

fn is_online_prefix(p: &str) -> bool {
    p.trim().to_ascii_lowercase().starts_with("online:")
}

/// 读 Store 文件（读不出来按空）。
fn load_items(data_dir: &Path) -> Vec<Item> {
    let (v, _issue) = mh_core::atomic::read_json(
        &state_file(data_dir),
        json!({"ver": 1, "items": []}),
        |x| x.is_object(),
    );
    v.get("items")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(item_from_json).collect())
        .unwrap_or_default()
}

/// 原子写 Store；失败返回带原因的 Err（写失败留痕由调用方决定是否上报）。
fn save_items_checked(data_dir: &Path, items: &[Item]) -> Result<(), String> {
    let arr: Vec<Value> = items.iter().map(Item::to_json).collect();
    let doc = json!({ "ver": 1, "items": arr });
    if let Err(e) = mh_core::atomic::atomic_json(&state_file(data_dir), &doc, Some(1)) {
        tracing::warn!(error = %e, "写 recycle_state.json 失败");
        return Err(format!("写 recycle_state.json 失败：{e}"));
    }
    Ok(())
}

/// 原子写 Store（失败只留痕）。
fn save_items(data_dir: &Path, items: &[Item]) {
    let _ = save_items_checked(data_dir, items);
}

/// 在 `items_lock` 内**从磁盘重载最新 items**、按 id 定向移除后写回（有变化才写）。
///
/// 供 `post_recycle` 的 restore/purge/dismiss/clear_lost 收尾使用：动作（配置/在线/文件删除）
/// 在锁外完成、可能耗时，`save` 前必须重新在锁内基于**最新磁盘状态**做定向删除，而不是拿
/// 动作开始前的旧快照整表覆盖，避免两个并发请求各自用旧快照抹掉对方条目。
fn remove_items_locked(data_dir: &Path, ids: &[String]) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let _guard = items_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut items = load_items(data_dir);
    let before = items_signature(&items);
    let want: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
    items.retain(|it| !want.contains(it.id.as_str()));
    if items_signature(&items) != before {
        save_items_checked(data_dir, &items)?;
    }
    Ok(())
}

/// 内容指纹（按 id 排序后序列化），用于「无变化不写盘」。
fn items_signature(items: &[Item]) -> String {
    let mut arr: Vec<Value> = items.iter().map(Item::to_json).collect();
    arr.sort_by(|a, b| {
        a.get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(b.get("id").and_then(Value::as_str).unwrap_or(""))
    });
    serde_json::to_string(&Value::Array(arr)).unwrap_or_default()
}

/// 幂等并入一条条目。
///
/// `refresh == true` 用于 `record_trashed`（刷新 deletedAt/reason）；
/// `refresh == false` 用于配置同步（只补 title/path，保持时间与 reason 稳定，
/// 避免每次同步都变指纹 → 反复写盘）。
fn merge_item(
    items: &mut Vec<Item>,
    kind: &str,
    title: &str,
    path: &str,
    reason: &str,
    refresh: bool,
) {
    let id = make_id(path, title);
    if let Some(it) = items.iter_mut().find(|x| x.id == id) {
        if !title.is_empty() && it.title != title {
            it.title = title.to_string();
        }
        if !path.is_empty() && it.path != path {
            it.path = path.to_string();
        }
        if it.kind.is_empty() && !kind.is_empty() {
            it.kind = kind.to_string();
        }
        if refresh {
            it.deleted_at = now_secs();
            if !reason.is_empty() {
                it.reason = reason.to_string();
            }
        }
    } else {
        items.push(Item {
            id,
            kind: kind.to_string(),
            title: title.to_string(),
            path: path.to_string(),
            deleted_at: now_secs(),
            reason: reason.to_string(),
            cover: String::new(),
        });
    }
}

/// 与当前配置双向/单向同步，返回同步后的条目；**仅有变化时写盘**。
///
/// `recycleDismissed`：用户已从回收站卡片列表 dismiss 的路径（文件与屏蔽/隐藏名单保留）。
/// 这些路径不再并入回收站 items；陈旧记录（既不在 hiddenBooks 也不在 animeBlocked）自动剔除。
fn sync_with_config(st: &AppState, cfg: &Map<String, Value>) -> Vec<Item> {
    let data_dir = &st.data_dir;
    let (items, hidden_keys, blocked_keys) = {
        let _guard = items_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut items = load_items(data_dir);
        let before = items_signature(&items);

    let dismissed: std::collections::HashSet<String> = str_array(cfg, "recycleDismissed")
        .iter()
        .map(|s| norm_path(s))
        .filter(|s| !s.is_empty())
        .collect();

    let hidden = str_array(cfg, "hiddenBooks");
    let hidden_keys: std::collections::HashSet<String> = hidden
        .iter()
        .map(|s| norm_path(s))
        .filter(|s| !s.is_empty())
        .collect();
    for h in &hidden {
        let key = norm_path(h);
        if key.is_empty() || dismissed.contains(&key) {
            continue;
        }
        merge_item(&mut items, "manga", &title_from_path(h), h, "hidden", false);
    }

    let blocked = str_array(cfg, "animeBlocked");
    let blocked_keys: std::collections::HashSet<String> = blocked
        .iter()
        .map(|s| norm_path(s))
        .filter(|s| !s.is_empty())
        .collect();
    for b in &blocked {
        let bt = b.trim().to_string();
        if bt.is_empty() || is_online_prefix(&bt) {
            continue;
        }
        let key = norm_path(&bt);
        if dismissed.contains(&key) {
            continue;
        }
        if items
            .iter()
            .any(|it| it.kind == "online" && norm_path(&it.path) == key)
        {
            continue;
        }
        merge_item(&mut items, "anime", &title_from_path(&bt), &bt, "block", false);
    }

    items.retain(|it| {
        let key = norm_path(&it.path);
        if !it.path.is_empty() && dismissed.contains(&key) {
            return false;
        }
        it.kind != "manga" || hidden_keys.contains(&key)
    });

        if items_signature(&items) != before {
            save_items(data_dir, &items);
        }
        (items, hidden_keys, blocked_keys)
    };

    st.store.update_config(|c| {
        let raw_dismissed = str_array(c, "recycleDismissed");
        let cleaned: Vec<String> = dedup(
            raw_dismissed
                .iter()
                .filter(|x| {
                    if is_online_prefix(x) {
                        return true;
                    }
                    let k = norm_path(x);
                    !k.is_empty() && (hidden_keys.contains(&k) || blocked_keys.contains(&k))
                })
                .cloned()
                .collect(),
        );
        if cleaned != raw_dismissed {
            c.insert("recycleDismissed".into(), json!(cleaned));
        }
    });
    items
}


/// 当前应隐藏的目录/id 规范化集合：Store 中非 manga 条目的规范化 path
/// ∪ `cfg.animeBlocked` 规范化字符串（去重、去空）。
pub(crate) fn trashed_paths(data_dir: &Path, cfg: &Map<String, Value>) -> Vec<String> {
    let items = load_items(data_dir);
    let mut out: Vec<String> = items
        .iter()
        .filter(|it| it.kind != "manga")
        .map(|it| norm_path(&it.path))
        .collect();
    for b in str_array(cfg, "animeBlocked") {
        out.push(norm_path(&b));
    }
    for d in str_array(cfg, "recycleDismissed") {
        out.push(norm_path(&d));
    }
    dedup(out)
}

/// 幂等记录一条回收站条目（已存在同 id 则更新 title/deletedAt/path，不重复插入）。
pub(crate) fn record_trashed(
    data_dir: &Path,
    cfg: &Map<String, Value>,
    kind: &str,
    title: &str,
    path: &str,
    reason: &str,
) {
    let _ = cfg; // 契约上不写配置，只落 Store
    let _guard = items_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut items = load_items(data_dir);
    merge_item(&mut items, kind, title, path, reason, true);
    save_items(data_dir, &items);
}

/// 按 path（兼容 `online:` 虚拟 id）移除匹配的 Store 条目（规范化匹配，找不到无副作用）。
pub(crate) fn remove_trashed_by_path(data_dir: &Path, path: &str) {
    let key = norm_path(path);
    if key.is_empty() {
        return;
    }
    let _guard = items_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut items = load_items(data_dir);
    let before = items.len();
    let by_id = format!("item:{key}");
    items.retain(|it| !(norm_path(&it.path) == key || it.id == by_id));
    if items.len() != before {
        save_items(data_dir, &items);
    }
}

/// 从 `recycleDismissed` 批量移除若干路径（规范化匹配；有变化才写配置）。
fn purge_dismissed_paths(store: &mh_core::store::Store, paths: &[String]) {
    let keys: std::collections::HashSet<String> = paths
        .iter()
        .map(|p| norm_path(p))
        .filter(|s| !s.is_empty())
        .collect();
    if keys.is_empty() {
        return;
    }
    store.update_config(|c| {
        let cur = str_array(c, "recycleDismissed");
        let kept: Vec<String> = cur
            .iter()
            .filter(|x| !keys.contains(&norm_path(x)))
            .cloned()
            .collect();
        if kept.len() != cur.len() {
            c.insert("recycleDismissed".into(), json!(kept));
        }
    });
    let after = store.config();
    if str_array(&after, "recycleDismissed")
        .iter()
        .any(|x| keys.contains(&norm_path(x)))
    {
        tracing::warn!("从 recycleDismissed 移除路径失败");
    }
}

/// 从 `recycleDismissed` 移除单条路径（显式取消屏蔽/恢复时用）。
pub(crate) fn remove_dismissed_path(store: &mh_core::store::Store, path: &str) {
    purge_dismissed_paths(store, &[path.to_string()]);
}


/// `child` 是否**严格**落在 `root` 之下（不含 root 本身）。
/// 走 `mh_core::paths::path_under_root_canon_strict`：预拒 `..`、双侧 canonicalize、
/// 组件级 `Path::starts_with`（`D:\Manga` 不会误判 `D:\Manga2`）。仅用于 purge 路径守卫。
fn is_under(child: &str, root: &str) -> bool {
    if norm_path(root).is_empty() {
        return false;
    }
    mh_core::paths::path_under_root_canon_strict(Path::new(child), Path::new(root))
}

/// 动画库扫描根：`animeRoot` + `animeSources`。
fn library_roots(cfg: &Map<String, Value>, data_dir: &Path) -> Vec<String> {
    let mut out = vec![mh_core::anime::anime_root(cfg, data_dir)];
    out.extend(mh_core::anime::anime_sources(cfg));
    out
}

fn path_under_any(path: &str, roots: &[String]) -> bool {
    roots.iter().any(|r| is_under(path, r))
}

/// 文件已不在盘上（在线虚拟卡不算丢失）。
fn item_lost(it: &Item) -> bool {
    it.kind != "online" && !Path::new(&it.path).exists()
}

/// GET 用的 existsOnDisk：online 虚拟卡恒 true；其余看磁盘。
fn item_exists_on_disk(it: &Item) -> bool {
    if it.kind == "online" {
        true
    } else {
        Path::new(&it.path).exists()
    }
}

/// 在 `list_payload.series` 里找与该 item 目录匹配的卡片（等值优先，其次在其之下）。
fn series_match<'a>(series: &'a [Value], path: &str) -> Option<&'a Value> {
    let key = norm_path(path);
    if key.is_empty() {
        return None;
    }
    for s in series {
        let dir = s.get("dir").and_then(Value::as_str).unwrap_or("");
        if norm_path(dir) == key {
            return Some(s);
        }
    }
    for s in series {
        let dir = norm_path(s.get("dir").and_then(Value::as_str).unwrap_or(""));
        if !dir.is_empty() && key.starts_with(&format!("{dir}/")) {
            return Some(s);
        }
    }
    None
}

/// 漫画条目的真实封面 URL：本地 `.zip`/目录统一走 `/api/thumbfile?path=<percent-encoded>`，
/// 与书架归档书同一路由（`thumb_api::get_thumbfile` 目录/归档均支持）。query 值沿用仓库
/// 既有做法用 `percent_encoding::NON_ALPHANUMERIC` 编码（不新增依赖）。
fn manga_cover_url(path: &str) -> String {
    let p = path.trim();
    if p.is_empty() {
        return String::new();
    }
    let enc =
        percent_encoding::utf8_percent_encode(p, percent_encoding::NON_ALPHANUMERIC).to_string();
    format!("/api/thumbfile?path={enc}")
}

/// 路径的父目录名（`D:/A/B` → `A`）；不足两级返回空串。
fn parent_dir_name(path: &str) -> String {
    let norm = path.trim().replace('\\', "/");
    let norm = norm.trim_end_matches('/');
    let parts: Vec<&str> = norm.split('/').collect();
    if parts.len() >= 2 {
        parts[parts.len() - 2].to_string()
    } else {
        String::new()
    }
}

/// 仅当同一展示标题在 manga/anime 条目中出现 ≥2 次时，给它追加父目录名做区分
/// （`原名（父目录名）`）；非重名标题保持原样。online 等其它类型不参与重名统计。
fn disambiguate_titles(items: &mut [Value]) {
    use std::collections::HashMap;
    let mut counts: HashMap<String, usize> = HashMap::new();
    for v in items.iter() {
        let kind = v.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind != "manga" && kind != "anime" {
            continue;
        }
        if let Some(t) = v.get("title").and_then(Value::as_str) {
            if !t.is_empty() {
                *counts.entry(t.to_string()).or_insert(0) += 1;
            }
        }
    }
    for v in items.iter_mut() {
        let kind = v.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
        if kind != "manga" && kind != "anime" {
            continue;
        }
        let title = v.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        if title.is_empty() || counts.get(&title).copied().unwrap_or(0) < 2 {
            continue;
        }
        let path = v.get("path").and_then(Value::as_str).unwrap_or("").to_string();
        let mut parent = parent_dir_name(&path);
        if parent.is_empty() {
            parent = title_from_path(&path);
        }
        if parent.is_empty() || parent == title {
            continue;
        }
        if let Some(obj) = v.as_object_mut() {
            obj.insert("title".to_string(), Value::String(format!("{title}（{parent}）")));
        }
    }
}

/// 组装前端要的 item 字段（实时补 count/bytes/cover，不写回 Store）。
fn item_view(it: &Item, series: &[Value]) -> Value {
    let mut title = it.title.clone();
    let mut cover = it.cover.clone();
    let mut count: u64 = 0;
    let mut bytes: u64 = 0;
    if let Some(card) = series_match(series, &it.path) {
        if let Some(n) = card.get("name").and_then(Value::as_str) {
            if title.is_empty() && !n.is_empty() {
                title = n.to_string();
            }
        }
        if let Some(cv) = card.get("cover").and_then(Value::as_str) {
            if cover.is_empty() && !cv.is_empty() {
                cover = cv.to_string();
            }
        }
        count = card.get("count").and_then(Value::as_u64).unwrap_or(0);
        bytes = card.get("bytes").and_then(Value::as_u64).unwrap_or(0);
    }
    let exists = item_exists_on_disk(it);
    let lost = item_lost(it);
    if it.kind == "manga" && cover.is_empty() && !lost {
        cover = manga_cover_url(&it.path);
    }
    json!({
        "id": it.id,
        "kind": it.kind,
        "title": title,
        "path": it.path,
        "deletedAt": it.deleted_at,
        "reason": it.reason,
        "cover": cover,
        "count": count,
        "bytes": bytes,
        "existsOnDisk": exists,
        "lost": lost,
    })
}


/// 从 `hiddenBooks` 移除一个路径（规范化匹配）；**写完校验确实已移除**。
/// 供 restore 使用：config 侧失败要让调用方保留 Store 记录，避免两边分叉。
fn remove_hidden_book(st: &AppState, path: &str) -> Result<(), String> {
    let key = norm_path(path);
    if key.is_empty() {
        return Ok(());
    }
    let mut removed = false;
    st.store.update_config(|c| {
        let mut hidden = str_array(c, "hiddenBooks");
        let before = hidden.len();
        hidden.retain(|x| norm_path(x) != key);
        if hidden.len() != before {
            c.insert("hiddenBooks".into(), json!(hidden));
            removed = true;
        }
    });
    if !removed {
        return Ok(());
    }
    let after = st.store.config();
    if str_array(&after, "hiddenBooks")
        .iter()
        .any(|x| norm_path(x) == key)
    {
        return Err("从 hiddenBooks 移除失败".to_string());
    }
    Ok(())
}

/// 解除 `animeBlocked` 屏蔽；**写完校验确实已移除**（unblock 永远放行不存在的路径）。
/// config 侧失败要让调用方保留 Store 记录。
fn unblock_checked(st: &AppState, path: &str) -> Result<(), String> {
    let key = norm_path(path);
    if key.is_empty() {
        return Ok(());
    }
    let cfg = st.store.config();
    let present = str_array(&cfg, "animeBlocked")
        .iter()
        .any(|x| norm_path(x) == key);
    if !present {
        return Ok(());
    }
    match crate::anime_online::anime_block(&st.store, &st.data_dir, path, false) {
        Ok(_) => {
            let after = st.store.config();
            if str_array(&after, "animeBlocked")
                .iter()
                .any(|x| norm_path(x) == key)
            {
                Err("从 animeBlocked 移除失败".to_string())
            } else {
                Ok(())
            }
        }
        Err(e) => Err(format!("解除屏蔽失败：{e}")),
    }
}

/// 从 `animeBlocked` + `hiddenBooks` 一处/两处移除指定死路径。
fn cleanup_config_paths(st: &AppState, path: &str) {
    cleanup_config_multi(st, &[path.to_string()]);
}

/// 批量清理多条死路径（`clear_lost` 用）。
fn cleanup_config_multi(st: &AppState, paths: &[String]) {
    let keys: std::collections::HashSet<String> =
        paths.iter().map(|p| norm_path(p)).filter(|s| !s.is_empty()).collect();
    if keys.is_empty() {
        return;
    }
    st.store.update_config(|c| {
        let blocked = str_array(c, "animeBlocked");
        let hidden = str_array(c, "hiddenBooks");
        let b: Vec<String> = blocked
            .iter()
            .filter(|x| !keys.contains(&norm_path(x)))
            .cloned()
            .collect();
        let h: Vec<String> = hidden
            .iter()
            .filter(|x| !keys.contains(&norm_path(x)))
            .cloned()
            .collect();
        if b.len() != blocked.len() {
            c.insert("animeBlocked".into(), json!(b));
        }
        if h.len() != hidden.len() {
            c.insert("hiddenBooks".into(), json!(h));
        }
    });
}

/// 清除在线源的匹配 tombstone（保证在线卡能恢复）；有变化才写。写失败返回 Err。
///
/// PKG-02 移交项：以前 `read_online_doc`+`write_online_doc` 无锁且非严格读，可能把损坏/
/// 并发写坏的 `anime_online.json` 当空表覆盖。现改为取 `online_write_guard()` 串行化，
/// 锁内用 `read_online_doc_strict`，读到 `issue` 直接返回 Err 不写回；只有真变了才写。
fn clear_online_tombstone(data_dir: &Path, title: &str, path: &str) -> Result<(), String> {
    let _g = crate::anime_online::online_write_guard();
    let (mut items, mut tombstones, issue) = crate::anime_online::read_online_doc_strict(data_dir);
    if let Some(i) = issue {
        return Err(format!(
            "在线登记读取失败（{}），已保留原文件未覆盖",
            i.status
        ));
    }
    if tombstones.is_empty() {
        return Ok(());
    }
    let mut keys: Vec<String> = Vec::new();
    let nk = mh_core::anime::name_key(title);
    if !nk.is_empty() {
        keys.push(nk.clone());
    }
    let nk2 = mh_core::anime::name_key(&title_from_path(path));
    if !nk2.is_empty() && !keys.contains(&nk2) {
        keys.push(nk2.clone());
    }
    for (k, t) in tombstones.iter() {
        if keys.contains(k) {
            continue;
        }
        if let Some(name) = t
            .get("rec")
            .and_then(|r| r.get("name"))
            .and_then(Value::as_str)
        {
            let rk = mh_core::anime::name_key(name);
            if !rk.is_empty() && (rk == nk || rk == nk2) {
                keys.push(k.clone());
            }
        }
    }
    let mut changed = false;
    for k in keys {
        if k.is_empty() {
            continue;
        }
        if crate::anime_online::restore_online_item_locked(&mut items, &mut tombstones, &k) {
            changed = true;
        }
    }
    if changed {
        crate::anime_online::write_online_doc(data_dir, &items, &tombstones)
            .map_err(|e| format!("清除在线 tombstone 失败：{e}"))?;
    }
    Ok(())
}


fn restore_one(st: &AppState, item: &Item) -> Result<(), String> {
    let path = item.path.trim();
    let online = item.kind == "online" || is_online_prefix(path);


    // ② animeBlocked 镜像：非 manga 且非 `online:` 前缀的路径（含 kind=online 的真实
    // 目录路径，dismiss 时被并入 animeBlocked）若在屏蔽表里就一起摘掉并校验。
    if item.kind != "manga"
        && !path.is_empty()
        && !is_online_prefix(path)
        && Path::new(path).is_absolute()
        && str_array(&st.store.config(), "animeBlocked")
            .iter()
            .any(|x| norm_path(x) == norm_path(path))
    {
        unblock_checked(st, path)?;
    }

    // ③ 漫画：hiddenBooks 里一起移除并校验。
    if item.kind == "manga" {
        remove_hidden_book(st, path)?;
    }

    // ④ 在线 tombstone：有 rec 则写回 items 恢复入库状态，再删 tombstone；旧无 rec 仅清 tombstone。
    //    anime 卡也可能是带在线登记的目录，一并处理。
    if online || item.kind == "anime" {
        clear_online_tombstone(&st.data_dir, &item.title, path)?;
    }
    Ok(())
}

/// 漫画库根集合：主 `mangaRoot`（走 `library_service::root_of` 的归一逻辑）+ `sources` 附加目录。
fn manga_library_roots(cfg: &Map<String, Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(r) = crate::library_service::root_of(cfg) {
        out.push(r.to_string_lossy().to_string());
    }
    if out.is_empty() {
        if let Some(s) = cfg.get("mangaRoot").and_then(Value::as_str) {
            if !s.trim().is_empty() {
                out.push(s.trim().to_string());
            }
        }
    }
    if let Some(rows) = cfg.get("sources").and_then(Value::as_array) {
        for r in rows {
            let p = match r {
                Value::String(x) => x.trim().to_string(),
                Value::Object(o) => o.get("path").and_then(Value::as_str).unwrap_or("").trim().to_string(),
                _ => String::new(),
            };
            if !p.is_empty() {
                out.push(p);
            }
        }
    }
    out
}

/// 漫画条目彻底删除前的**库根边界**（与 anime 分支同严格度）：目标必须是某个漫画库根的
/// **后代**，拒库根自身 / 根的上级 / 根外 / 盘根 / data、extras / 含 `..`。
/// 全部 canonicalize + 组件级 `Path::starts_with`。⚠ 这些「越界」通常只有配置污染
/// （mangaRoot 被写成盘根 / 家目录 / 库根）时才可达；正常配置下漫画条目恒为库根子路径。
/// 拒绝必须在 `send_to_recycle` 之前返回 Err。
fn guard_manga_purge_path(
    path: &str,
    cfg: &Map<String, Value>,
    data_dir: &Path,
) -> Result<PathBuf, String> {
    let raw = Path::new(path);
    if mh_core::paths::has_dotdot(raw) {
        return Err("路径不能包含 ..".to_string());
    }
    let target = mh_core::paths::canonicalize_lenient(raw)
        .ok_or_else(|| "路径无法解析（不存在或非法）".to_string())?;
    if target.parent().is_none() {
        return Err("不能删除盘根目录".to_string());
    }
    // 受保护目录（data / extras）：命中或落在其内都拒。
    let mut protected: Vec<PathBuf> = vec![data_dir.to_path_buf()];
    if let Some(parent) = data_dir.parent() {
        protected.push(parent.join("data"));
        protected.push(parent.join("extras"));
    }
    protected.push(data_dir.join("extras"));
    for p in &protected {
        if let Some(pc) = mh_core::paths::canonicalize_lenient(p) {
            if target == pc || (pc.parent().is_some() && target.starts_with(&pc)) {
                return Err("目标目录在受保护目录（data/extras）内，拒绝删除".to_string());
            }
        }
    }
    // 用户主目录只做等值拒（temp 目录在 home 下，不能用包含判定）。
    for k in ["USERPROFILE", "HOME"] {
        if let Ok(h) = std::env::var(k) {
            if !h.trim().is_empty() {
                if let Some(hc) = mh_core::paths::canonicalize_lenient(Path::new(h.trim())) {
                    if target == hc {
                        return Err("不能删除用户主目录".to_string());
                    }
                }
            }
        }
    }
    let roots = manga_library_roots(cfg);
    let mut matched = false;
    for r in &roots {
        let rc = match mh_core::paths::canonicalize_lenient(Path::new(r)) {
            Some(x) => x,
            None => continue,
        };
        if target == rc {
            return Err("不能删除漫画库根本身".to_string());
        }
        if rc.starts_with(&target) {
            return Err("不能删除漫画库根的上级目录".to_string());
        }
        if target.starts_with(&rc) {
            matched = true;
        }
    }
    if !matched {
        return Err("目标目录不在漫画库根内，拒绝删除".to_string());
    }
    Ok(target)
}

async fn purge_one(st: &AppState, item: &Item) -> Result<(), String> {
    let path = item.path.trim();

    // online 虚拟卡：没有本地文件，只移除记录（属正常清理）。
    if item.kind == "online" {
        return Ok(());
    }

    let exists = !path.is_empty() && Path::new(path).exists();
    if !exists {
        // 本地文件已不在：只移除记录 + 顺手清配置死路径，不算失败。
        cleanup_config_paths(st, path);
        return Ok(());
    }

    match item.kind.as_str() {
        "anime" => {
            let cfg = st.store.config();
            let roots = library_roots(&cfg, &st.data_dir);
            if !path_under_any(path, &roots) {
                return Err("目录不在动画库根内，拒绝删除".to_string());
            }
            // 彻底删除前先摘掉这部番的下载任务（不删文件）：任务还在跑会把目录重新建出来。
            let _ = crate::anime_online::stop_tasks_under(st, path).await;
            let v = crate::anime_online::anime_purge(&st.store, &st.data_dir, path)?;
            if v.get("ok").and_then(Value::as_bool).unwrap_or(false) != true {
                let e = v
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("删除目录失败")
                    .to_string();
                return Err(e);
            }
            // anime_purge 内部已 `save_index` 剔除该目录下的文件（见 anime_online/part_b.rs
            // 的 `save_index(&idx_path, &keep)`，按 `key\` 前缀过滤），**磁盘索引是干净的**；
            // 但 `AnimeService` 还有一份内存索引缓存，必须显式失效，否则紧接着的
            // `list_payload` 仍拿旧索引把这些文件重新显示成幽灵卡（而回收站记录已移除，
            // 卡片就"复活"了）。这与 `post_purge` 里 `st.anime.invalidate_index()` 同一口径。
            st.anime.invalidate_index();
            // 只有确认文件确实已不在磁盘（进了系统回收站 / 本就不存在）才允许上层移除
            // 回收站记录；仍在盘上就保留记录，让用户知道没删成。
            if Path::new(path).exists() {
                return Err("目录仍在磁盘上（未真正删除），保留回收站记录".to_string());
            }
            // 成功清理后确保屏蔽镜像也清干净（anime_purge 已处理，这里幂等兜底）。
            let _ = crate::anime_online::anime_block(&st.store, &st.data_dir, path, false);
            Ok(())
        }
        "manga" => {
            // 回收前先过库根边界：拒库根本身 / 祖先 / 根外 / 盘根 / data、extras / 含 `..`。
            // ⚠ 越界通常只有配置污染时才可达；正常配置下漫画条目恒为库根子路径。
            let cfg = st.store.config();
            guard_manga_purge_path(path, &cfg, &st.data_dir)?;
            mh_core::recycle::send_to_recycle(Path::new(path))?;
            // 文件已进回收站，best-effort 清 hiddenBooks（失败只留脏配置，不会产生幽灵书）。
            let _ = remove_hidden_book(st, path);
            Ok(())
        }
        other => Err(format!("未知条目类型：{other}")),
    }
}

fn do_restore(st: &AppState, items: &mut Vec<Item>, ids: &[String]) -> Value {
    let mut done: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut removed_ids: Vec<String> = Vec::new();
    let mut restored_paths: Vec<String> = Vec::new();
    // restore 必须指名 ids；空则什么都不做（避免误恢复整库）。
    if ids.is_empty() {
        return json!({
            "ok": true,
            "done": Vec::<Value>::new(),
            "failed": Vec::<Value>::new(),
            "removedCount": 0,
        });
    }
    let wanted = ids.to_vec();
    for id in &wanted {
        let Some(pos) = items.iter().position(|it| &it.id == id) else {
            failed.push(json!({"id": id, "error": "未找到该条目"}));
            continue;
        };
        let item = items[pos].clone();
        match restore_one(st, &item) {
            Ok(()) => {
                items.remove(pos);
                restored_paths.push(item.path.clone());
                removed_ids.push(id.clone());
                done.push(json!(id));
            }
            Err(e) => failed.push(json!({"id": id, "error": e})),
        }
    }
    if !removed_ids.is_empty() {
        purge_dismissed_paths(&st.store, &restored_paths);
        if let Err(e) = remove_items_locked(&st.data_dir, &removed_ids) {
            tracing::warn!(error = %e, "恢复后写 recycle_state.json 失败");
        }
    }
    json!({
        "ok": true,
        "done": done,
        "failed": failed,
        "removedCount": done.len(),
    })
}

async fn do_purge(st: &AppState, items: &mut Vec<Item>, ids: &[String]) -> Value {
    let mut done: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut removed_ids: Vec<String> = Vec::new();
    let mut purged_paths: Vec<String> = Vec::new();
    // purge 必须指名 ids；空则什么都不做（避免误删全库）。
    if ids.is_empty() {
        return json!({
            "ok": true,
            "done": Vec::<Value>::new(),
            "failed": Vec::<Value>::new(),
            "removedCount": 0,
        });
    }
    let wanted = ids.to_vec();
    for id in &wanted {
        let Some(pos) = items.iter().position(|it| &it.id == id) else {
            failed.push(json!({"id": id, "error": "未找到该条目"}));
            continue;
        };
        let item = items[pos].clone();
        match purge_one(st, &item).await {
            Ok(()) => {
                items.remove(pos);
                purged_paths.push(item.path.clone());
                removed_ids.push(id.clone());
                done.push(json!(id));
            }
            Err(e) => failed.push(json!({"id": id, "error": e})),
        }
    }
    if !removed_ids.is_empty() {
        // 文件删除/系统回收站等耗时动作已在锁外完成；收尾在这里基于最新磁盘状态定向移除，
        // 不拿 purge 开始前后的旧快照覆盖并发新增/修改的条目。
        purge_dismissed_paths(&st.store, &purged_paths);
        if let Err(e) = remove_items_locked(&st.data_dir, &removed_ids) {
            tracing::warn!(error = %e, "彻底删除后写 recycle_state.json 失败");
        }
    }
    json!({
        "ok": true,
        "done": done,
        "failed": failed,
        "removedCount": done.len(),
    })
}

/// dismiss 第 1 步：幂等并入 recycleDismissed / animeBlocked，返回写入校验失败的 key 集合。
fn dismiss_apply_config(
    st: &AppState,
    need_dismiss: &[String],
    need_block: &[(String, String)],
) -> std::collections::HashSet<String> {
    let mut cfg_failed: std::collections::HashSet<String> = std::collections::HashSet::new();
    if need_dismiss.is_empty() {
        return cfg_failed;
    }
    // 在 write_lock 内基于最新配置幂等并入两表，避免并发 dismiss 各自用旧数组整表覆盖。
    st.store.update_config(|c| {
        let mut dismissed = str_array(c, "recycleDismissed");
        let mut present: std::collections::HashSet<String> =
            dismissed.iter().map(|s| norm_path(s)).collect();
        let mut dchanged = false;
        for k in need_dismiss {
            if present.insert(k.clone()) {
                dismissed.push(k.clone());
                dchanged = true;
            }
        }
        if dchanged {
            c.insert("recycleDismissed".into(), json!(dismissed));
        }
        if !need_block.is_empty() {
            let mut blocked = str_array(c, "animeBlocked");
            let mut bpresent: std::collections::HashSet<String> =
                blocked.iter().map(|s| norm_path(s)).collect();
            let mut blocked_changed = false;
            for (k, raw) in need_block {
                if bpresent.insert(k.clone()) {
                    blocked.push(raw.clone());
                    blocked_changed = true;
                }
            }
            if blocked_changed {
                c.insert("animeBlocked".into(), json!(blocked));
            }
        }
    });
    let after = st.store.config();
    let after_keys: std::collections::HashSet<String> = str_array(&after, "recycleDismissed")
        .iter()
        .map(|s| norm_path(s))
        .collect();
    let after_blocked: std::collections::HashSet<String> = str_array(&after, "animeBlocked")
        .iter()
        .map(|s| norm_path(s))
        .collect();
    for k in need_dismiss {
        if !after_keys.contains(k) {
            cfg_failed.insert(k.clone());
        }
    }
    for (k, _) in need_block {
        if !after_blocked.contains(k) {
            cfg_failed.insert(k.clone());
        }
    }
    cfg_failed
}

/// dismiss 第 2 步前置：非 manga 条目先摘除在线登记并写带 rec 的 tombstone，失败保留 Store 条目。
fn dismiss_detach_online(
    st: &AppState,
    cfg: &Map<String, Value>,
    items: &[Item],
    id: &str,
) -> Result<(), String> {
    let Some(it) = items.iter().find(|it| it.id == id) else {
        return Ok(());
    };
    if it.kind == "manga" {
        return Ok(());
    }
    let keys = crate::anime_online::online_keys_for(&st.data_dir, cfg, &it.title, &it.path);
    crate::anime_online::detach_online_keys(&st.data_dir, &keys)
        .map(|_| ())
        .map_err(|e| format!("摘除在线登记失败：{e}"))
}

/// 从回收站卡片列表移除条目，但保留磁盘文件与下载任务，保留 animeBlocked/hiddenBooks 成员。
fn do_dismiss(st: &AppState, items: &mut Vec<Item>, ids: &[String]) -> Value {
    // dismiss 必须指名 ids；空则什么都不做。
    if ids.is_empty() {
        return json!({
            "ok": true,
            "done": Vec::<Value>::new(),
            "failed": Vec::<Value>::new(),
            "removedCount": 0,
        });
    }
    let mut failed: Vec<Value> = Vec::new();
    let mut targets: Vec<(String, String)> = Vec::new();
    let mut need_dismiss: Vec<String> = Vec::new();
    // 非 manga 条目（anime / online）的原始 path：dismiss 时同时并入 animeBlocked，
    // 避免 sync 的陈旧 dismissed 清理把真实目录路径 online 卡的记录误删导致卡片复活。
    let mut need_block: Vec<(String, String)> = Vec::new();
    for id in ids {
        let Some(it) = items.iter().find(|it| &it.id == id) else {
            failed.push(json!({"id": id, "error": "未找到该条目"}));
            continue;
        };
        let key = norm_path(&it.path);
        if !key.is_empty() && !need_dismiss.contains(&key) {
            need_dismiss.push(key.clone());
        }
        if !key.is_empty()
            && it.kind != "manga"
            && !need_block.iter().any(|(k, _)| k == &key)
        {
            need_block.push((key, it.path.trim().to_string()));
        }
        targets.push((id.clone(), it.path.clone()));
    }

    // 1) 幂等并入 recycleDismissed（基于最新配置合并，防并发覆盖）；
    //    非 manga 条目同一次原子 patch 里并入 animeBlocked（不调 anime_block(on=true)，
    //    以免触发 record_trashed 把卡片加回回收站）。
    let cfg_failed = dismiss_apply_config(st, &need_dismiss, &need_block);

    // 2) 配置保存确认后才移除 Store 条目；online 空路径条目直接可移除。
    //    非 manga 条目（anime/online）先确保在线登记已摘除并写带 rec 的 tombstone，
    //    失败则保留该 Store 条目（满足「先处理外部状态后移除 Store 条目」不变式）。
    let cfg_after = st.store.config();
    let mut done: Vec<Value> = Vec::new();
    let mut removed_ids: Vec<String> = Vec::new();
    for (id, path) in targets {
        let key = norm_path(&path);
        if !key.is_empty() && cfg_failed.contains(&key) {
            failed.push(json!({"id": id, "error": "写入 recycleDismissed 失败"}));
            continue;
        }
        if let Err(e) = dismiss_detach_online(st, &cfg_after, items, &id) {
            failed.push(json!({"id": id, "error": e}));
            continue;
        }
        removed_ids.push(id.clone());
        done.push(json!(id));
    }
    if !removed_ids.is_empty() {
        // 定向删除按 id 在锁内从最新磁盘状态移除，不拿 dismiss 前的旧快照整表覆盖。
        if let Err(e) = remove_items_locked(&st.data_dir, &removed_ids) {
            return json!({
                "ok": false,
                "error": e,
                "done": Vec::<Value>::new(),
                "failed": Vec::<Value>::new(),
                "removedCount": 0,
            });
        }
    }
    json!({
        "ok": true,
        "done": done,
        "failed": failed,
        "removedCount": done.len(),
    })
}

fn do_clear_lost(st: &AppState, items: &mut Vec<Item>, ids: &[String]) -> Value {
    let mut done: Vec<Value> = Vec::new();
    let mut removed_paths: Vec<String> = Vec::new();
    let mut removed_ids: Vec<String> = Vec::new();
    let mut kept: Vec<Item> = Vec::new();
    let old = std::mem::take(items);
    for it in old {
        let lost = item_lost(&it);
        let wanted = lost && (ids.is_empty() || ids.iter().any(|x| x == &it.id));
        if wanted {
            removed_paths.push(it.path.clone());
            removed_ids.push(it.id.clone());
            done.push(json!(it.id));
        } else {
            kept.push(it);
        }
    }
    *items = kept;
    if !removed_ids.is_empty() {
        cleanup_config_multi(st, &removed_paths);
        if let Err(e) = remove_items_locked(&st.data_dir, &removed_ids) {
            tracing::warn!(error = %e, "清失效后写 recycle_state.json 失败");
        }
    }
    json!({
        "ok": true,
        "done": done,
        "failed": Vec::<Value>::new(),
        "removedCount": done.len(),
    })
}

// ---------------------------------------------------------------------------
// HTTP handlers。
// ---------------------------------------------------------------------------

/// `GET /api/recycle` —— 回收站快照（先同步配置，再补 count/bytes/cover）。
pub async fn get_recycle(State(st): State<Arc<AppState>>) -> Response {
    let cfg = st.store.config();
    let items = sync_with_config(&st, &cfg);
    let payload = st.anime.list_payload(&cfg, &st.data_dir);
    let series = payload
        .get("series")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut out: Vec<Value> = Vec::new();
    let mut n_anime: u64 = 0;
    let mut n_manga: u64 = 0;
    let mut n_online: u64 = 0;
    let mut n_lost: u64 = 0;
    for it in &items {
        match it.kind.as_str() {
            "anime" => n_anime += 1,
            "manga" => n_manga += 1,
            "online" => n_online += 1,
            _ => {}
        }
        if item_lost(it) {
            n_lost += 1;
        }
        out.push(item_view(it, &series));
    }
    // 同名条目（如两条「桌面图」）追加父目录名，避免用户在回收站里分不清。
    disambiguate_titles(&mut out);

    axum::Json(json!({
        "ok": true,
        "items": out,
        "counts": {
            "total": items.len(),
            "anime": n_anime,
            "manga": n_manga,
            "online": n_online,
            "lost": n_lost,
        }
    }))
    .into_response()
}

/// `POST /api/recycle` —— `{action: restore|purge|clear_lost|dismiss, ids: [...]}`。
pub async fn post_recycle(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let req: Map<String, Value> = match serde_json::from_slice::<Value>(&body) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let action = req
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let ids: Vec<String> = req
        .get("ids")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let cfg = st.store.config();
    let mut items = sync_with_config(&st, &cfg);

    let result = match action.as_str() {
        "restore" => do_restore(&st, &mut items, &ids),
        "purge" => do_purge(&st, &mut items, &ids).await,
        "dismiss" => do_dismiss(&st, &mut items, &ids),
        "clear_lost" => do_clear_lost(&st, &mut items, &ids),
        _ => return crate::json_fail("未知 action（应为 restore/purge/clear_lost/dismiss）"),
    };

    let removed = result.get("removedCount").and_then(Value::as_u64).unwrap_or(0);
    if removed > 0 {
        st.sync.mark_dirty(false);
    }
    axum::Json(result).into_response()
}

// 让文件末尾的测试模块之后无生产代码：`rs_size_check` 的 strip_tests 以第一个
#[cfg(test)]
mod purge_path_guard_tests {
    use super::*;

    #[test]
    fn recycle_manga_purge_rejects_root_and_dotdot() {
        let base = std::env::temp_dir().join(format!(
            "mh-mangaguard-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&base);
        let lib = base.join("lib");
        let book = lib.join("book");
        std::fs::create_dir_all(&book).unwrap();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let mut cfg = Map::new();
        cfg.insert("mangaRoot".into(), json!(lib.to_string_lossy()));

        // 库根本身拒绝
        assert!(guard_manga_purge_path(&lib.to_string_lossy(), &cfg, &data).is_err());
        // 含 .. 的别名拒绝
        let alias = format!(
            "{}/book/../../lib/book",
            lib.to_string_lossy().replace('\\', "/")
        );
        assert!(guard_manga_purge_path(&alias, &cfg, &data).is_err());
        // 合法子路径通过
        assert!(guard_manga_purge_path(&book.to_string_lossy(), &cfg, &data).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }
}

// `#[cfg(test)]` 为界截断，因此测试模块必须在最底部。
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn tmp(tag: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let d = std::env::temp_dir().join(format!(
            "mh-recycle-{}-{}-{}",
            tag,
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::create_dir_all(&d);
        d
    }

    fn set_cfg(arrs: &[(&str, Vec<String>)]) -> Map<String, Value> {
        let mut cfg = Map::new();
        for (k, v) in arrs {
            cfg.insert((*k).to_string(), json!(v));
        }
        cfg
    }

    #[test]
    fn norm_unifies_slashes_case_and_trailing() {
        assert_eq!(norm_path(r"D:\Anime\Bad\"), "d:/anime/bad");
        assert_eq!(norm_path("D:/Anime/Bad///"), "d:/anime/bad");
        assert_eq!(norm_path("  d:\\anime\\BAD  "), "d:/anime/bad");
        assert_eq!(norm_path(""), "");
        assert_eq!(make_id(r"D:\A\B\", "x"), "item:d:/a/b");
        assert_eq!(make_id("", "某番"), "item:title:某番");
    }

    #[test]
    fn sync_is_idempotent_and_drops_removed_manga() {
        let (st, d) = app("sync");
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!([r"F:\Comics\A"]));
        patch.insert(
            "animeBlocked".into(),
            json!([r"D:\Anime\Bad", "online:99"]),
        );
        st.store.save_config(&patch);
        let cfg = st.store.config();
        let first = sync_with_config(&st, &cfg);
        let n_first = first.len();
        assert_eq!(n_first, 2, "一条 manga + 一条 anime（online: 跳过）：{first:?}");
        // 跑第二次不得重复。
        let second = sync_with_config(&st, &cfg);
        assert_eq!(second.len(), n_first, "同步必须幂等");
        // hiddenBooks 移除后 manga item 应自动消失。
        let mut patch2 = Map::new();
        patch2.insert("hiddenBooks".into(), json!([]));
        st.store.save_config(&patch2);
        let cfg2 = st.store.config();
        let third = sync_with_config(&st, &cfg2);
        assert!(
            third.iter().all(|it| it.kind != "manga"),
            "hiddenBooks 移除后 manga 应消失：{third:?}"
        );
        assert_eq!(third.len(), 1, "只剩那一条 anime");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn trashed_paths_unions_store_and_blocked_without_dupes() {
        let d = tmp("paths");
        // 先记录一条本地 anime（不写配置）。
        record_trashed(&d, &Map::new(), "anime", "Y", r"D:\Anime\Y", "removed");
        let cfg = set_cfg(&[(
            "animeBlocked",
            vec![r"D:\Anime\X".to_string(), r"d:\anime\y".to_string()],
        )]);
        let got = trashed_paths(&d, &cfg);
        assert!(got.contains(&"d:/anime/y".to_string()), "{got:?}");
        assert!(got.contains(&"d:/anime/x".to_string()), "{got:?}");
        let mut sorted = got.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), got.len(), "不许有重复：{got:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn record_and_remove_persist_to_disk() {
        let d = tmp("persist");
        record_trashed(&d, &Map::new(), "anime", "某番", r"D:\Anime\某番", "removed");
        // 重读持久化。
        let items = load_items(&d);
        assert_eq!(items.len(), 1, "应落盘一条");
        assert_eq!(items[0].kind, "anime");
        assert_eq!(items[0].path, r"D:\Anime\某番");
        // 幂等：同 id 再来一次不重复，只刷新。
        record_trashed(&d, &Map::new(), "anime", "某番2", r"d:\anime\某番\", "removed");
        let items2 = load_items(&d);
        assert_eq!(items2.len(), 1, "同 id 不应重复插入");
        assert_eq!(items2[0].title, "某番2", "应更新 title");
        // 按路径移除（大小写/斜杠不同也认）。
        remove_trashed_by_path(&d, r"d:/anime/某番/");
        assert!(load_items(&d).is_empty(), "移除后应为空");
        let _ = std::fs::remove_dir_all(&d);
    }

    fn app(tag: &str) -> (std::sync::Arc<AppState>, PathBuf) {
        let d = tmp(tag);
        let st = AppState::new(
            PathBuf::from("web"),
            d.clone(),
            std::sync::Arc::new(crate::host::NullHost),
        );
        (st, d)
    }

    /// restore 顺序：先清 config（hiddenBooks），成功后才移除 Store 记录；两边都清干净。
    #[test]
    fn restore_manga_clears_config_before_store() {
        let (st, d) = app("restore-manga");
        let p = d.join("Comics").join("A");
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!([p.to_string_lossy().to_string()]));
        st.store.save_config(&patch);

        let cfg = st.store.config();
        let mut items = sync_with_config(&st, &cfg);
        let manga_count = items.iter().filter(|it| it.kind == "manga").count();
        assert_eq!(manga_count, 1, "迁移应产生一条 manga：{items:?}");
        let id = items.iter().find(|it| it.kind == "manga").map(|it| it.id.clone()).unwrap_or_default();
        assert!(!id.is_empty(), "manga 应有 id");

        let out = do_restore(&st, &mut items, &[id.clone()]);
        assert_eq!(out["removedCount"], 1, "{out}");
        // config 侧先清空 hiddenBooks
        assert!(str_array(&st.store.config(), "hiddenBooks").is_empty(), "hiddenBooks 应清空：{:?}", st.store.config());
        // Store 侧再移除该记录
        assert!(load_items(&d).iter().all(|it| it.id != id), "Store 应移除该记录");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 找不到的 id → 进 failed，且不写脏 Store（保持原样，便于上层重试）。
    #[test]
    fn restore_unknown_id_keeps_store_and_reports_failure() {
        let (st, d) = app("restore-missing");
        let mut items: Vec<Item> = Vec::new();
        let out = do_restore(&st, &mut items, &["item:nope".to_string()]);
        assert_eq!(out["removedCount"], 0, "{out}");
        let failed = out["failed"].as_array().map(|a| a.len()).unwrap_or(0);
        assert_eq!(failed, 1, "未知 id 应进 failed：{out}");
        assert!(load_items(&d).is_empty(), "失败不应写脏 Store");
        let _ = std::fs::remove_dir_all(&d);
    }

    fn item_manga(title: &str, path: &str) -> Item {
        Item {
            id: make_id(path, title),
            kind: "manga".to_string(),
            title: title.to_string(),
            path: path.to_string(),
            deleted_at: 0,
            reason: "hidden".to_string(),
            cover: String::new(),
        }
    }

    /// 存在磁盘上的漫画封面应补合法 `/api/thumbfile?path=` URL；lost 漫画 cover 留空。
    #[test]
    fn manga_cover_filled_only_when_on_disk() {
        let d = tmp("cover");
        let live = d.join("存在.zip");
        std::fs::write(&live, b"PK\x03\x04stub").expect("写临时 zip");
        let it_live = item_manga("存在", &live.to_string_lossy());
        let v = item_view(&it_live, &[]);
        let cover = v.get("cover").and_then(Value::as_str).unwrap_or("");
        assert!(cover.starts_with("/api/thumbfile?path="), "封面应为 thumbfile 路由：{cover}");
        assert!(cover.contains('%'), "本地路径应被 percent-encode：{cover}");
        assert_eq!(v.get("lost").and_then(Value::as_bool), Some(false));

        let it_lost = item_manga("丢失", &d.join("丢失.zip").to_string_lossy());
        let v2 = item_view(&it_lost, &[]);
        assert_eq!(v2.get("cover").and_then(Value::as_str), Some(""), "lost 漫画 cover 必须留空");
        assert_eq!(v2.get("lost").and_then(Value::as_bool), Some(true));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 重名 manga/anime 展示标题追加父目录名；非重名与 online 保持原样。
    #[test]
    fn disambiguate_only_duplicate_titles() {
        let mut items = vec![
            json!({"kind": "manga", "title": "桌面图", "path": "D:/A/桌面图"}),
            json!({"kind": "manga", "title": "桌面图", "path": "D:/B/桌面图"}),
            json!({"kind": "manga", "title": "唯一", "path": "D:/C/唯一"}),
            json!({"kind": "online", "title": "桌面图", "path": "https://x/o"}),
        ];
        disambiguate_titles(&mut items);
        assert_eq!(items[0]["title"].as_str(), Some("桌面图（A）"), "同名第一条加父目录 A：{}", items[0]);
        assert_eq!(items[1]["title"].as_str(), Some("桌面图（B）"), "同名第二条加父目录 B：{}", items[1]);
        assert_eq!(items[2]["title"].as_str(), Some("唯一"), "非重名保持原样：{}", items[2]);
        assert_eq!(items[3]["title"].as_str(), Some("桌面图"), "online 不参与重名统计：{}", items[3]);
    }

    #[test]
    fn dismiss_removes_card_but_keeps_block_and_file() {
        let (st, d) = app("dismiss-anime");
        let p = r"D:\Anime\Bad";
        let mut patch = Map::new();
        patch.insert("animeBlocked".into(), json!([p]));
        st.store.save_config(&patch);
        let cfg = st.store.config();
        let mut items = sync_with_config(&st, &cfg);
        assert_eq!(items.len(), 1, "{items:?}");
        let id = items[0].id.clone();
        let out = do_dismiss(&st, &mut items, &[id]);
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["removedCount"], 1, "{out}");
        assert_eq!(out["failed"].as_array().map(|a| a.len()), Some(0), "{out}");
        // Store 移除条目。
        assert!(load_items(&d).iter().all(|it| it.path != p));
        // recycleDismissed 写入规范化路径；animeBlocked 保留。
        let cfg2 = st.store.config();
        let dismissed = str_array(&cfg2, "recycleDismissed");
        assert!(
            dismissed.iter().any(|x| norm_path(x) == norm_path(p)),
            "{dismissed:?}"
        );
        assert!(
            str_array(&cfg2, "animeBlocked")
                .iter()
                .any(|x| norm_path(x) == norm_path(p)),
            "animeBlocked 必须保留"
        );
        // 再次同步不会把卡片捞回回收站；trashed_paths 仍含该路径。
        let items2 = sync_with_config(&st, &cfg2);
        assert!(items2.is_empty(), "dismiss 后不应再出现在回收站：{items2:?}");
        assert!(trashed_paths(&d, &cfg2).contains(&norm_path(p)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn dismiss_empty_ids_does_nothing() {
        let (st, d) = app("dismiss-empty");
        let mut items = vec![item_manga("A", r"F:\Comics\A")];
        let before = items_signature(&items);
        let out = do_dismiss(&st, &mut items, &[]);
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["removedCount"], 0, "{out}");
        assert_eq!(items_signature(&items), before, "空 ids 不得改 items");
        assert!(str_array(&st.store.config(), "recycleDismissed").is_empty());
        assert!(load_items(&d).is_empty(), "空 ids 不得写 Store");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn dismiss_manga_keeps_hidden_but_leaves_recycle_list() {
        let (st, d) = app("dismiss-manga");
        let p = r"F:\Comics\A";
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!([p]));
        st.store.save_config(&patch);
        let cfg = st.store.config();
        let mut items = sync_with_config(&st, &cfg);
        assert_eq!(items.len(), 1, "{items:?}");
        let id = items[0].id.clone();
        let out = do_dismiss(&st, &mut items, &[id]);
        assert_eq!(out["removedCount"], 1, "{out}");
        let cfg2 = st.store.config();
        assert!(
            str_array(&cfg2, "hiddenBooks")
                .iter()
                .any(|x| norm_path(x) == norm_path(p)),
            "hiddenBooks 必须保留（卡片不回书架）"
        );
        assert!(str_array(&cfg2, "recycleDismissed")
            .iter()
            .any(|x| norm_path(x) == norm_path(p)));
        let items2 = sync_with_config(&st, &cfg2);
        assert!(items2.is_empty(), "回收站列表不含该 manga：{items2:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn sync_auto_cleans_stale_dismissed_keeps_online() {
        let (st, d) = app("dismiss-stale");
        let p = r"D:\Anime\Gone";
        let mut patch = Map::new();
        patch.insert("recycleDismissed".into(), json!([p, "online:42"]));
        st.store.save_config(&patch);
        let cfg = st.store.config();
        let items = sync_with_config(&st, &cfg);
        assert!(items.is_empty(), "{items:?}");
        let after = str_array(&st.store.config(), "recycleDismissed");
        assert!(
            !after.iter().any(|x| norm_path(x) == norm_path(p)),
            "陈旧非 online 记录应剔除：{after:?}"
        );
        assert!(
            after.iter().any(|x| x == "online:42"),
            "online 记录不应被自动清理：{after:?}"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn restore_clears_dismissed_record() {
        let (st, d) = app("dismiss-restore");
        let p = r"F:\Comics\A";
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!([p]));
        patch.insert("recycleDismissed".into(), json!([norm_path(p)]));
        st.store.save_config(&patch);
        let mut items = vec![item_manga("A", p)];
        let id = items[0].id.clone();
        let out = do_restore(&st, &mut items, &[id]);
        assert_eq!(out["removedCount"], 1, "{out}");
        assert!(
            str_array(&st.store.config(), "recycleDismissed").is_empty(),
            "恢复成功后应清理 dismiss 记录：{:?}",
            st.store.config()
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    /// online 卡（kind="online" 但 path 是真实目录）dismiss 后：路径并入 animeBlocked，
    /// sync 不会清理它的 dismissed 记录，卡片不会重新冒回；解屏蔽后两表都清干净。
    #[test]
    fn dismiss_online_dir_path_does_not_resurrect_after_sync() {
        let (st, d) = app("dismiss-online-dir");
        let p = d.join("online_series_dir").to_string_lossy().to_string();
        record_trashed(&d, &st.store.config(), "online", "在线番", &p, "removed");
        let mut items = load_items(&d);
        assert_eq!(items.len(), 1, "{items:?}");
        let id = items[0].id.clone();
        let key = norm_path(&p);

        let out = do_dismiss(&st, &mut items, &[id.clone()]);
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["removedCount"], 1, "{out}");
        assert_eq!(out["failed"].as_array().map(|a| a.len()), Some(0), "{out}");
        assert!(load_items(&d).iter().all(|it| it.id != id), "Store items 中该 id 应消失");
        let cfg2 = st.store.config();
        assert!(str_array(&cfg2, "animeBlocked").iter().any(|x| norm_path(x) == key), "真实目录路径应并入 animeBlocked：{:?}", str_array(&cfg2, "animeBlocked"));
        assert!(str_array(&cfg2, "recycleDismissed").iter().any(|x| norm_path(x) == key), "{:?}", str_array(&cfg2, "recycleDismissed"));

        // 连续两次 sync：卡片不应被捞回，dismissed 记录也不应被陈旧清理剔掉。
        for round in 0..2 {
            let cfg = st.store.config();
            let items2 = sync_with_config(&st, &cfg);
            assert!(items2.iter().all(|it| it.id != id), "第 {round} 次 sync 后不应复活：{items2:?}");
            let cfg_now = st.store.config();
            assert!(str_array(&cfg_now, "recycleDismissed").iter().any(|x| norm_path(x) == key), "第 {round} 次 sync 后 recycleDismissed 仍应含该路径：{:?}", str_array(&cfg_now, "recycleDismissed"));
            assert!(trashed_paths(&d, &cfg_now).contains(&key), "trashed_paths 仍应含该路径（在线卡继续被过滤）");
        }

        // 解屏蔽后 animeBlocked 与 recycleDismissed 都不再残留该路径。
        crate::anime_online::anime_block(&st.store, &d, &p, false).expect("解屏蔽应成功");
        let cfg3 = st.store.config();
        assert!(!str_array(&cfg3, "animeBlocked").iter().any(|x| norm_path(x) == key), "animeBlocked 应清干净：{:?}", str_array(&cfg3, "animeBlocked"));
        assert!(!str_array(&cfg3, "recycleDismissed").iter().any(|x| norm_path(x) == key), "recycleDismissed 应清干净：{:?}", str_array(&cfg3, "recycleDismissed"));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// online 真实目录路径在 animeBlocked + recycleDismissed 中时可被 do_restore 正常恢复，
    /// 恢复后两表与 Store 均无残留。
    #[test]
    fn restore_online_dir_path_clears_block_and_dismiss() {
        let (st, d) = app("restore-online-dir");
        let p = d.join("online_series_dir").to_string_lossy().to_string();
        let key = norm_path(&p);
        let mut patch = Map::new();
        patch.insert("animeBlocked".into(), json!([p.clone()]));
        patch.insert("recycleDismissed".into(), json!([key.clone()]));
        st.store.save_config(&patch);
        record_trashed(&d, &st.store.config(), "online", "在线番", &p, "removed");
        let mut items = load_items(&d);
        assert_eq!(items.len(), 1, "{items:?}");
        let id = items[0].id.clone();
        let out = do_restore(&st, &mut items, &[id.clone()]);
        assert_eq!(out["removedCount"], 1, "{out}");
        assert_eq!(out["failed"].as_array().map(|a| a.len()), Some(0), "{out}");
        let cfg = st.store.config();
        assert!(
            !str_array(&cfg, "animeBlocked")
                .iter()
                .any(|x| norm_path(x) == key),
            "animeBlocked 应无残留：{:?}",
            str_array(&cfg, "animeBlocked")
        );
        assert!(
            !str_array(&cfg, "recycleDismissed")
                .iter()
                .any(|x| norm_path(x) == key),
            "recycleDismissed 应无残留：{:?}",
            str_array(&cfg, "recycleDismissed")
        );
        assert!(
            load_items(&d).iter().all(|it| it.id != id),
            "Store 记录应移除"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 回收站恢复在线卡：tombstone 带 rec 时写回 items（保留元数据、刷新 ts）、删 tombstone，
    /// 恢复后 online_state kept=true。
    #[test]
    fn restore_online_card_rebuilds_from_tombstone_rec() {
        let (st, d) = app("restore-online-rec");
        let p = d.join("online_dir").to_string_lossy().to_string();
        let k = mh_core::anime::name_key("在线番");
        let online = json!({
            "items": {},
            "tombstones": {
                k.clone(): {
                    "deleted_at": 1000.0,
                    "rec": {
                        "name": "在线番",
                        "sid": "s-9",
                        "cover": "https://x/c.jpg",
                        "eps": 7,
                        "ts": 10.0
                    }
                }
            }
        });
        std::fs::write(
            d.join("anime_online.json"),
            serde_json::to_vec(&online).unwrap(),
        )
        .unwrap();
        record_trashed(&d, &st.store.config(), "online", "在线番", &p, "removed");
        let mut items = load_items(&d);
        let id = items[0].id.clone();
        let out = do_restore(&st, &mut items, &[id.clone()]);
        assert_eq!(out["removedCount"], 1, "{out}");
        assert_eq!(out["failed"].as_array().map(|a| a.len()), Some(0), "{out}");
        let stt = crate::anime_online::online_state(&d, "在线番");
        assert_eq!(stt["kept"], true, "{stt}");
        assert_eq!(stt["rec"]["sid"], "s-9");
        assert_eq!(stt["rec"]["eps"], 7);
        assert_eq!(stt["rec"]["cover"], "https://x/c.jpg");
        assert!(
            stt["rec"]["ts"].as_f64().unwrap_or(0.0) > 1000.0,
            "恢复后 ts 应刷新：{stt}"
        );
        let (_, tombs) = crate::anime_online::read_online_doc(&d);
        assert!(!tombs.contains_key(&k), "tombstone 应删除");
        assert!(load_items(&d).iter().all(|it| it.id != id));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 旧 tombstone 只有 deleted_at、无 rec：恢复只清 tombstone，不崩溃且不重建 item。
    #[test]
    fn restore_old_tombstone_without_rec_is_noop() {
        let (st, d) = app("restore-online-old");
        let p = d.join("old_dir").to_string_lossy().to_string();
        let k = mh_core::anime::name_key("旧番");
        let online = json!({
            "items": {},
            "tombstones": { k.clone(): { "deleted_at": 1000.0 } }
        });
        std::fs::write(
            d.join("anime_online.json"),
            serde_json::to_vec(&online).unwrap(),
        )
        .unwrap();
        record_trashed(&d, &st.store.config(), "online", "旧番", &p, "removed");
        let mut items = load_items(&d);
        let id = items[0].id.clone();
        let out = do_restore(&st, &mut items, &[id.clone()]);
        assert_eq!(out["removedCount"], 1, "{out}");
        assert_eq!(out["failed"].as_array().map(|a| a.len()), Some(0), "{out}");
        let (_, tombs) = crate::anime_online::read_online_doc(&d);
        assert!(!tombs.contains_key(&k), "旧 tombstone 应清除");
        assert_eq!(
            crate::anime_online::online_state(&d, "旧番")["kept"],
            false
        );
        assert!(load_items(&d).iter().all(|it| it.id != id));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// dismiss 删除在线卡（保留文件）也要摘除在线登记并写带 rec 的 tombstone。
    #[test]
    fn dismiss_online_card_detaches_registration_with_rec() {
        let (st, d) = app("dismiss-online-detach");
        let root = d.join("Anime");
        std::fs::create_dir_all(root.join("在线番")).unwrap();
        let mut patch = Map::new();
        patch.insert("animeRoot".into(), json!(root.to_string_lossy()));
        st.store.save_config(&patch);
        let mut rec = Map::new();
        rec.insert("name".into(), json!("在线番"));
        rec.insert("sid".into(), json!("s-d"));
        assert_eq!(
            crate::anime_online::online_keep(&st.store, &d, &rec, true)["kept"],
            true
        );
        let p = root.join("在线番").to_string_lossy().to_string();
        record_trashed(&d, &st.store.config(), "online", "在线番", &p, "removed");
        let mut items = load_items(&d);
        let id = items[0].id.clone();
        let out = do_dismiss(&st, &mut items, &[id]);
        assert_eq!(out["removedCount"], 1, "{out}");
        assert_eq!(out["failed"].as_array().map(|a| a.len()), Some(0), "{out}");
        assert_eq!(
            crate::anime_online::online_state(&d, "在线番")["kept"],
            false
        );
        let k = mh_core::anime::name_key("在线番");
        let (_, tombs) = crate::anime_online::read_online_doc(&d);
        assert_eq!(tombs[&k]["rec"]["sid"], "s-d", "应保留原记录体");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 并发 `record_trashed` / `remove_trashed_by_path` 必须串行化，不许后写覆盖先写丢条目。
    /// 用同步屏障让所有线程同时起跑（不依赖真实 sleep / 墙钟）。
    #[test]
    fn concurrent_record_and_remove_do_not_lose_items() {
        use std::sync::{Arc, Barrier};
        let d = tmp("concurrent");
        let n = 16usize;

        // 16 线程同时 record，每条路径互不相同 → 最终必须一条不少。
        let barrier = Arc::new(Barrier::new(n));
        let mut handles = Vec::new();
        for i in 0..n {
            let dd = d.clone();
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                record_trashed(
                    &dd,
                    &Map::new(),
                    "anime",
                    &format!("番{i}"),
                    &format!("D:\\Anime\\番{i}"),
                    "removed",
                );
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let items = load_items(&d);
        assert_eq!(items.len(), n, "并发 record 不得丢条目：{items:?}");

        // 再 16 线程同时 remove → 最终应为空（一条都不许残留）。
        let barrier2 = Arc::new(Barrier::new(n));
        let mut handles2 = Vec::new();
        for i in 0..n {
            let dd = d.clone();
            let b = barrier2.clone();
            handles2.push(std::thread::spawn(move || {
                b.wait();
                remove_trashed_by_path(&dd, &format!("D:\\Anime\\番{i}"));
            }));
        }
        for h in handles2 {
            h.join().unwrap();
        }
        assert!(load_items(&d).is_empty(), "并发 remove 后应为空：{:?}", load_items(&d));
        let _ = std::fs::remove_dir_all(&d);
    }

    fn item_count(data_dir: &Path) -> usize {
        let raw = std::fs::read_to_string(data_dir.join("recycle_state.json")).unwrap_or_default();
        let v: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        v.get("items").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0)
    }

    /// 两个线程各建 current_thread 运行时，在 barrier 后并发发一条 `post_recycle`。
    fn run_concurrent(st: &Arc<AppState>, bodies: [Value; 2]) {
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let mut hs = Vec::new();
        for body in bodies {
            let (st2, b) = (Arc::clone(st), Arc::clone(&barrier));
            hs.push(std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("建运行时");
                let bytes = Bytes::from(serde_json::to_vec(&body).expect("序列化请求体"));
                b.wait();
                rt.block_on(post_recycle(State(st2), bytes));
            }));
        }
        for h in hs { h.join().expect("线程不应 panic"); }
    }

    /// R5-2：并发两次 dismiss 不同条目，旧快照整表覆盖会残留一条并丢一条 dismiss 记录。
    #[test]
    fn concurrent_post_recycle_dismiss_keeps_no_stale_items() {
        let (st, d) = app("dismiss");
        let (pa, pb) = (r"F:\Comics\A", r"F:\Comics\B");
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!([pa, pb]));
        st.store.save_config(&patch);
        run_concurrent(&st, [
            json!({"action": "dismiss", "ids": [format!("item:{}", norm_path(pa))]}),
            json!({"action": "dismiss", "ids": [format!("item:{}", norm_path(pb))]}),
        ]);
        assert_eq!(item_count(&d), 0, "并发 dismiss 两条后不得残留旧条目");
        let dismissed = str_array(&st.store.config(), "recycleDismissed");
        assert!(dismissed.iter().any(|x| norm_path(x) == norm_path(pa)), "A 的 dismiss 记录不得被覆盖丢失：{dismissed:?}");
        assert!(dismissed.iter().any(|x| norm_path(x) == norm_path(pb)), "B 的 dismiss 记录不得被覆盖丢失：{dismissed:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// R9-2：并发恢复两部隐藏书，各删自己的 hiddenBooks 项，整数组覆盖会把对方写回而「复活」。
    #[test]
    fn concurrent_post_recycle_restore_does_not_resurrect_hidden_books() {
        let (st, d) = app("restore");
        let (pa, pb, pc) = (r"F:\Comics\A", r"F:\Comics\B", r"F:\Comics\C");
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!([pa, pb, pc]));
        st.store.save_config(&patch);
        run_concurrent(&st, [
            json!({"action": "restore", "ids": [format!("item:{}", norm_path(pa))]}),
            json!({"action": "restore", "ids": [format!("item:{}", norm_path(pb))]}),
        ]);
        let hidden = str_array(&st.store.config(), "hiddenBooks");
        let keys: Vec<String> = hidden.iter().map(|x| norm_path(x)).collect();
        assert!(!keys.contains(&norm_path(pa)), "A 不应被并发写回复活：{hidden:?}");
        assert!(!keys.contains(&norm_path(pb)), "B 不应被并发写回复活：{hidden:?}");
        assert!(keys.contains(&norm_path(pc)), "未涉及的 C 必须保留：{hidden:?}");
        let left = item_count(&d);
        assert!(left <= 1, "A/B 恢复后不应残留其条目：left={left}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
