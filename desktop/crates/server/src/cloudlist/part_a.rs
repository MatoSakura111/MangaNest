use super::*;

/// 一次清单最多列多少对象（1000 一批，5 万个 = 50 次 List）。
pub const LIST_LIMIT: usize = 50_000;

/// 磁盘缓存最多留 6 小时（再旧就只当兜底，不主动用）。
pub(super) const CACHE_TTL: u64 = 6 * 3600;

/// 超过这个年龄 → 前端自己在后台重拉（后端只把年龄报给它）。
pub(super) const STALE_SEC: u64 = 90;

#[derive(Default)]
pub struct Group {
    pub pages: BTreeSet<u64>,
    pub bytes: u64,
    pub first: String,
    pub first_no: u64,
    pub pack: String,
    pub map: BTreeMap<u64, String>,
}

/// `<prefix>/<书id>/<文件名>` → (书id, 文件名)；形状不对 → ("", "")。
pub(super) fn split_obj(key: &str, prefix: &str) -> (String, String) {
    let head = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let rest = if head.is_empty() {
        key
    } else {
        match key.strip_prefix(&head) {
            Some(r) => r,
            None => return (String::new(), String::new()),
        }
    };
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() != 2 {
        return (String::new(), String::new());
    }
    (parts[0].to_string(), parts[1].to_string())
}

pub(super) fn pack_name(name: &str) -> bool {
    let low = name.to_lowercase();
    media::ARCH_SUFFIX
        .iter()
        .any(|(suf, _)| low == format!("book{suf}"))
}

/// `p0007.jpg` → 7；不是页图 → 0。
pub(super) fn page_no(name: &str) -> u64 {
    let low = name.to_lowercase();
    let stem = match low.rsplit_once('.') {
        Some((a, _)) => a,
        None => low.as_str(),
    };
    let digits = match stem.strip_prefix('p') {
        Some(d) => d,
        None => return 0,
    };
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return 0;
    }
    digits.parse().unwrap_or(0)
}

/// `[(key, size)]` → `{书id: Group}`。页数用**页号集合**，重复键也只算一页。
pub fn group_objects(items: &[(String, u64)], prefix: &str) -> BTreeMap<String, Group> {
    let mut out: BTreeMap<String, Group> = BTreeMap::new();
    for (key, size) in items {
        let (bid, name) = split_obj(key, prefix);
        if bid.is_empty() {
            continue;
        }
        let g = out.entry(bid).or_default();
        if pack_name(&name) {
            g.pack = key.clone();
            g.bytes += size;
            continue;
        }
        let no = page_no(&name);
        if no == 0 {
            continue;
        }
        // 同一页号只算一次（键相同 → 对象只有一个，重复列出时别把体积算两遍）
        if g.pages.insert(no) {
            g.bytes += size;
        }
        g.map.insert(no, key.clone());
        if g.first_no == 0 || no < g.first_no {
            g.first = key.clone();
            g.first_no = no;
        }
    }
    out
}

/// 账本索引：`{书id: 记录}`，外加 `cloudId → 书id` 的别名。
///
/// 「放进书库」写进来的记录用的是虚拟路径 `cloud:/<库>/<书id>`，按它算出的哈希
/// 和桶里的目录名不一样 —— 那条记录还挂着 `cloudId`，靠它把两边对上。
pub struct Ledger {
    pub by_id: HashMap<String, Map<String, Value>>,
    pub(super) aliases: HashMap<String, String>,
}

impl Ledger {
    pub fn build(index: &mh_core::index::Index) -> Self {
        let mut by_id = HashMap::new();
        let mut aliases = HashMap::new();
        // 以 pairs 的键兜底：老记录/上传记录可能没有冗余的 "path" 字段，
        // 键本身就是归一化路径，不能因此把这本从账本映射里漏掉。
        for (key, rec) in index.pairs() {
            let stored = rec.get("path").and_then(Value::as_str).unwrap_or("");
            let path = if stored.is_empty() { key.as_str() } else { stored };
            let bid = book_id_str(path);
            if let Some(cid) = rec.get("cloudId").and_then(Value::as_str) {
                aliases.entry(cid.to_string()).or_insert_with(|| bid.clone());
            }
            by_id.insert(bid, rec);
        }
        Self { by_id, aliases }
    }

    pub fn rec(&self, bid: &str) -> Option<&Map<String, Value>> {
        self.by_id.get(bid).or_else(|| {
            self.aliases
                .get(bid)
                .and_then(|real| self.by_id.get(real))
        })
    }

    /// 这条记录在**桶里**的目录名：有 `cloudId` 就用它。
    pub fn bucket_id(&self, bid: &str, rec: Option<&Map<String, Value>>) -> String {
        rec.and_then(|r| r.get("cloudId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(bid)
            .to_string()
    }

    /// 去重后的 `(书id, 记录)`，按 id 排序（输出稳定）。
    pub fn uniq(&self) -> Vec<(String, &Map<String, Value>)> {
        let mut rows: Vec<(String, &Map<String, Value>)> =
            self.by_id.iter().map(|(k, v)| (k.clone(), v)).collect();
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        rows
    }
}

pub(super) fn store_of(rec: &Map<String, Value>) -> String {
    let got = s_of(rec.get("store"));
    if got.is_empty() {
        "main".to_string() // 老记录没有 store，一律当 main（升级不迁移）
    } else {
        got
    }
}

pub(super) fn has_refs(rec: &Map<String, Value>) -> bool {
    let pf = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    pf || !s_of(rec.get("fileId")).is_empty()
}

pub(super) fn page_count(rec: &Map<String, Value>) -> usize {
    rec.get("pageFiles")
        .and_then(Value::as_object)
        .filter(|m| !m.is_empty())
        .map(|m| m.len())
        .unwrap_or_else(|| {
            rec.get("totalCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize
        })
}

pub(super) fn prefix_of(row: &Map<String, Value>) -> String {
    let p = s_of(row.get("prefix"));
    if p.is_empty() { "mh".to_string() } else { p.trim_matches('/').to_string() }
}

pub(super) fn relay_enabled(cfg: &Map<String, Value>, provider: &str) -> bool {
    if provider != "s3" {
        return false; // Telegram 走自建 Worker，本来就不慢，不绕这一跳
    }
    s_of(cfg.get("cloudRelay")).to_lowercase() != "direct"
}

/// 整包书的封面地址：让后端现取包里第一张图（`cloudimg` 有 64MB 上限与磁盘缓存）。
pub(super) fn pack_thumb_url(store: &str, bid: &str) -> String {
    format!(
        "/api/cloud/thumb?store={}&id={}",
        uri_encode(store, false),
        uri_encode(bid, false)
    )
}

pub(super) fn object_url(store: &str, key: &str, thumb: bool) -> String {    let tail: Vec<String> = key
        .split('/')
        .map(|p| uri_encode(p, false))
        .collect();
    format!(
        "/api/cloud/img/{}/{}{}",
        uri_encode(store, false),
        tail.join("/"),
        if thumb { "?t=1" } else { "" }
    )
}

/// 一本书的公开形状。
pub(super) fn entry(
    bid: &str,
    rec: Option<&Map<String, Value>>,
    local: &HashMap<String, String>,
    pages: usize,
    size: u64,
    thumb: &str,
    source: &str,
    missing: bool,
    man: Option<&(String, usize)>,
) -> Value {
    let rec = rec.cloned().unwrap_or_default();
    let title = {
        let t = s_of(rec.get("title"));
        if !t.is_empty() {
            t
        } else {
            man.map(|m| m.0.clone()).unwrap_or_default()
        }
    };
    let pages = if pages > 0 {
        pages
    } else {
        man.map(|m| m.1).unwrap_or(0)
    };
    // 云端认得出这本书、书库里还没有 —— 前端靠这一个字段决定要不要给「放进书库」
    let importable = man.is_some() && rec.is_empty();
    json!({
        "id": bid,
        "title": title,
        "pages": pages,
        "bytes": size,
        "thumb": thumb,
        "inLib": local.contains_key(bid),
        "inLedger": !rec.is_empty(),
        "importable": importable,
        "localPath": local.get(bid).cloned().unwrap_or_else(|| s_of(rec.get("path"))),
        "source": source,
        "missing": missing,
    })
}

pub(super) fn sort_books(books: &mut [Value]) {
    // 本机还没有的排前面（那才是用户要处理的事），同组按书名
    books.sort_by(|a, b| {
        let key = |v: &Value| {
            let in_lib = v.get("inLib").and_then(Value::as_bool).unwrap_or(false);
            let title = v.get("title").and_then(Value::as_str).unwrap_or("");
            let id = v.get("id").and_then(Value::as_str).unwrap_or("");
            let t = if title.is_empty() {
                format!("\u{ffff}{id}")
            } else {
                title.to_string()
            };
            (if in_lib { 1 } else { 0 }, t)
        };
        key(a).cmp(&key(b))
    });
}

/// 盘上是否真有这本书：分话书的 path 是 `<zip>#<子话>`，虚拟子路径本身不在盘上，
/// 但宿主 zip 在盘上就算本地已有（和 relocate_api::disk_path 同一口径）。
pub(super) fn local_exists(path: &str) -> bool {
    if Path::new(path).exists() {
        return true;
    }
    match path.split_once('#') {
        Some((real, _)) => !real.is_empty() && Path::new(real).exists(),
        None => false,
    }
}

pub(super) fn local_paths(index: &mh_core::index::Index) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for rec in index.all() {
        let path = s_of(rec.get("path"));
        if path.is_empty() || !local_exists(&path) {
            continue;
        }
        out.insert(book_id_str(&path), path);
    }
    out
}

pub(super) struct BucketArgs<'a> {
    pub(super) row: &'a Map<String, Value>,
    pub(super) drv: Arc<dyn Driver>,
    pub(super) led: &'a Ledger,
    pub(super) local: &'a HashMap<String, String>,
    pub(super) cfg: &'a Map<String, Value>,
}

pub(super) async fn bucket_books(a: BucketArgs<'_>) -> Value {
    let key = s_of(a.row.get("key"));
    let prefix = prefix_of(a.row);
    let list_prefix = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let items = match a.drv.list_prefix(&list_prefix, LIST_LIMIT).await {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "state": "error", "error": format!("连不上这个库：{e}"),
                "books": [], "objects": 0, "bytes": 0, "unverified": false,
                "truncated": false, "backfillable": 0
            })
        }
    };
    let mut groups = group_objects(&items, &prefix);
    groups.retain(|_, g| !g.pages.is_empty() || !g.pack.is_empty());

    let unknown: Vec<String> = groups
        .keys()
        .filter(|b| a.led.rec(b).is_none())
        .cloned()
        .collect();
    let mans = meta::many(&a.drv, &unknown).await;
    let relay = relay_enabled(a.cfg, a.drv.provider());
    let base = a.drv.public_base();
    let keys: HashSet<&str> = items.iter().map(|(k, _)| k.as_str()).collect();

    let mut books = Vec::new();
    for (bid, g) in &groups {
        let rec = a.led.rec(bid);
        let man = mans.get(bid);
        let n_pages = if g.pages.is_empty() {
            // 整包在桶里只有一个对象，页数只有账本/清单知道 —— 不许写成「1 张」
            rec.map(page_count)
                .filter(|n| *n > 0)
                .or_else(|| man.map(|m| m.1))
                .unwrap_or(0)
        } else {
            g.pages.len()
        };
        let thumb = if g.first.is_empty() {
            if g.pack.is_empty() {
                String::new()
            } else {
                /* 整包书桶里只有一个 book.zip/pdf：让后端现取第一张图。
                   cloudimg::get_cloud_thumb 会按 64MB 上限取包、解首图并缓存；
                   以前这里回空串，云端列表里整包书全是占位图。 */
                pack_thumb_url(&key, bid)
            }        } else if relay {
            object_url(&key, &g.first, true)
        } else {
            format!("{base}{}", g.first)
        };
        books.push(entry(
            bid,
            rec,
            a.local,
            n_pages,
            g.bytes,
            &thumb,
            "remote",
            false,
            man,
        ));
    }

    // 账本说在**这个库**、桶里却没有 —— 只在这本确实登记过引用时才敢这么判
    for (bid, rec) in a.led.uniq() {
        let bucket = a.led.bucket_id(&bid, Some(rec));
        if groups.contains_key(&bucket) || store_of(rec) != key || !has_refs(rec) {
            continue;
        }
        books.push(entry(
            &bid,
            Some(rec),
            a.local,
            page_count(rec),
            rec.get("size").and_then(Value::as_u64).unwrap_or(0),
            "",
            "ledger",
            true,
            None,
        ));
    }
    sort_books(&mut books);

    // 「补清单」：库里有账本、桶里却没有 mh.json 的书
    let mut backfillable = 0;
    for (bid, rec) in a.led.uniq() {
        if store_of(rec) != key || !has_refs(rec) {
            continue;
        }
        let bucket = a.led.bucket_id(&bid, Some(rec));
        let meta_key = if prefix.is_empty() {
            format!("{bucket}/{}", meta::NAME)
        } else {
            format!("{prefix}/{bucket}/{}", meta::NAME)
        };
        if !keys.contains(meta_key.as_str()) {
            backfillable += 1;
        }
    }

    json!({
        "state": if books.is_empty() { "empty" } else { "ok" },
        "error": "",
        "objects": items.len(),
        "bytes": items.iter().map(|(_, s)| *s).sum::<u64>(),
        "unverified": false,
        "truncated": items.len() >= LIST_LIMIT,
        "backfillable": backfillable,
        "books": books,
    })
}

pub(super) fn ledger_books(row: &Map<String, Value>, led: &Ledger, local: &HashMap<String, String>) -> Value {
    let key = s_of(row.get("key"));
    let mut books = Vec::new();
    for (bid, rec) in led.uniq() {
        if store_of(rec) != key || !has_refs(rec) {
            continue;
        }
        books.push(entry(
            &bid,
            Some(rec),
            local,
            page_count(rec),
            rec.get("size").and_then(Value::as_u64).unwrap_or(0),
            "",
            "ledger",
            false,
            None,
        ));
    }
    sort_books(&mut books);
    json!({
        "state": if books.is_empty() { "empty" } else { "ledger" },
        "error": "",
        "objects": Value::Null,
        "bytes": Value::Null,
        "unverified": true,
        "truncated": false,
        "books": books,
    })
}

/// 只有 Telegraph 页面、从没进过任何库的书。
pub(super) fn legacy_pages(led: &Ledger, local: &HashMap<String, String>) -> Vec<Value> {
    let mut out = Vec::new();
    for (bid, rec) in led.uniq() {
        if has_refs(rec) {
            continue;
        }
        let pages = rec.get("pages").and_then(Value::as_array).cloned().unwrap_or_default();
        if pages.is_empty() {
            continue; // 连阅读页都没有 = 真的没传过，不列
        }
        let imgs: u64 = pages
            .iter()
            .map(|p| p.get("images").and_then(Value::as_u64).unwrap_or(0))
            .sum();
        out.push(json!({
            "id": bid,
            "title": s_of(rec.get("title")),
            "pages": imgs,
            "url": pages[0].get("url").and_then(Value::as_str).unwrap_or(""),
            "inLib": local.contains_key(&bid),
            "kind": "legacy",
        }));
    }
    out.sort_by(|a, b| {
        let t = |v: &Value| v.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        t(a).cmp(&t(b))
    });
    out
}

pub(super) fn cache_path(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("cloud_cache.json")
}

/// 云端有增删后清掉磁盘缓存，下一次 `/api/cloud/list` 必须真列桶。
pub fn invalidate_cache(state: &AppState) {
    let _ = std::fs::remove_file(cache_path(state));
}

pub(super) fn cache_read(state: &AppState) -> Option<(u64, Value)> {
    let raw = std::fs::read(cache_path(state)).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let saved = doc.get("savedAt").and_then(Value::as_u64)?;
    let payload = doc.get("payload")?.clone();
    Some((saved, payload))
}

pub(super) fn cache_write(state: &AppState, payload: &Value) {
    let doc = json!({"savedAt": now_secs(), "payload": payload});
    if let Err(e) = mh_core::atomic::atomic_json(&cache_path(state), &doc, Some(2)) {
        tracing::warn!(error = %e, "云端清单缓存写不进去");
    }
}


// ===== 云端删除共用的账本/Telegraph/TG 规划辅助（cloud_api 调用） =====

fn trunc_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

pub(crate) fn record_store_of(rec: &Map<String, Value>) -> String {
    rec.get("store")
        .and_then(Value::as_str)
        .filter(|x| !x.is_empty())
        .unwrap_or("main")
        .to_string()
}

/// 账本记录的路径：优先冗余 `path`，没有就用 pairs 的规范化键兜底。
pub(crate) fn ledger_path_of(key: &str, rec: &Map<String, Value>) -> String {
    rec.get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| key.to_string())
}

/// 宽口径 id 匹配：账本记录里可能出现的各种标识（book_id_str / cloudId / id /
/// cloud:/<store>/<桶目录> 的最后一段）都算。
pub(crate) fn record_matches_ids(ids: &[String], key: &str, rec: &Map<String, Value>) -> bool {
    if ids.is_empty() {
        return false;
    }
    let path = ledger_path_of(key, rec);
    let mut cands = vec![
        mh_core::bookid::book_id_str(&path),
        mh_core::bookid::book_id_str(key),
    ];
    if let Some(v) = rec.get("cloudId").and_then(Value::as_str) {
        if !v.is_empty() {
            cands.push(v.to_string());
        }
    }
    if let Some(v) = rec.get("id").and_then(Value::as_str) {
        if !v.is_empty() {
            cands.push(v.to_string());
        }
    }
    if let Some(rest) = path.strip_prefix("cloud:/") {
        if let Some((_, bid)) = rest.split_once('/') {
            if !bid.is_empty() {
                cands.push(bid.to_string());
            }
        } else if !rest.is_empty() {
            cands.push(rest.to_string());
        }
    }
    ids.iter().any(|id| cands.iter().any(|c| c == id))
}

pub(crate) fn matching_ledger(
    state: &Arc<AppState>,
    store: &str,
    ids: &[String],
) -> Vec<(String, Map<String, Value>)> {
    if ids.is_empty() {
        return Vec::new();
    }
    state
        .index
        .pairs()
        .into_iter()
        .filter(|(key, rec)| {
            record_store_of(rec) == store && record_matches_ids(ids, key, rec)
        })
        .collect()
}

pub(crate) struct LedgerRemoval {
    pub(crate) removed: usize,
    pub(crate) errors: Vec<String>,
    pub(crate) records: Vec<Map<String, Value>>,
}

pub(crate) fn remove_ledger_records(state: &Arc<AppState>, store: &str, ids: &[String]) -> LedgerRemoval {
    let mut out = LedgerRemoval {
        removed: 0,
        errors: Vec::new(),
        records: Vec::new(),
    };
    for (key, rec) in matching_ledger(state, store, ids) {
        match state.index.remove(&key) {
            Ok(true) => {
                out.removed += 1;
                out.records.push(rec);
            }
            Ok(false) => {}
            Err(e) => out.errors.push(format!(
                "账本：{}",
                trunc_chars(&e.to_string(), 60)
            )),
        }
    }
    out
}

/// 从账本记录里剔除「云端对象已经删成功」的那些页引用。
/// 返回 `(有没有改过, 引用是否已经全空)`。
pub(crate) fn prune_s3_refs(rec: &mut Map<String, Value>, deleted: &HashSet<String>) -> (bool, bool) {
    let mut changed = false;
    let mut removed_pages: HashSet<String> = HashSet::new();
    let mut updates: Vec<(String, Option<Map<String, Value>>)> = Vec::new();
    if let Some(pf) = rec.get("pageFiles").and_then(Value::as_object) {
        let mut keep = Map::new();
        for (k, v) in pf {
            let gone = v.as_str().map(|s| deleted.contains(s)).unwrap_or(false);
            if gone {
                removed_pages.insert(k.clone());
                changed = true;
            } else {
                keep.insert(k.clone(), v.clone());
            }
        }
        if changed {
            updates.push(("pageFiles".into(), if keep.is_empty() { None } else { Some(keep) }));
        }
    }
    if !removed_pages.is_empty() {
        for field in ["pageNames", "pageMsgIds"] {
            if let Some(m) = rec.get(field).and_then(Value::as_object) {
                let keep: Map<String, Value> = m
                    .iter()
                    .filter(|(k, _)| !removed_pages.contains(*k))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                if keep.len() != m.len() {
                    changed = true;
                    updates.push((field.to_string(), if keep.is_empty() { None } else { Some(keep) }));
                }
            }
        }
    }
    if let Some(fid) = rec.get("fileId").and_then(Value::as_str) {
        if !fid.is_empty() && deleted.contains(fid) {
            rec.remove("fileId");
            changed = true;
        }
    }
    for (field, val) in updates {
        match val {
            Some(m) => {
                rec.insert(field, Value::Object(m));
            }
            None => {
                rec.remove(&field);
            }
        }
    }
    let has_pf = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    let has_fid = rec
        .get("fileId")
        .and_then(Value::as_str)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    (changed, !has_pf && !has_fid)
}

pub(crate) fn s3_patch_from_rec(r: &Map<String, Value>) -> Map<String, Value> {
    let mut patch = Map::new();
    for f in ["pageFiles", "pageNames", "pageMsgIds", "fileId"] {
        match r.get(f) {
            Some(v) if f == "pageFiles" && v.as_object().map(|m| m.is_empty()).unwrap_or(false) => {
                patch.insert(f.into(), Value::Null);
            }
            Some(v) => {
                patch.insert(f.into(), v.clone());
            }
            None => {
                patch.insert(f.into(), Value::Null);
            }
        }
    }
    let n = r
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| {
            m.values()
                .filter(|v| !v.is_null() && v.as_str() != Some(""))
                .count()
        })
        .unwrap_or(0);
    patch.insert("uploadedCount".into(), json!(n));
    patch
}

/// 对象删除后的账本处理契约：
/// - 全部成功（`all_ok`）：整条账本删除，返回被删记录供 Telegraph 占位；
/// - 有任何失败：绝不整条删账本；只从 `pageFiles/pageNames/pageMsgIds/fileId`
///   里剔除**已删成功**的 key，未删项留在记录里可重试。若剔除后引用已全空，
///   清掉 `pages`（避免重传复用已失效的 Telegraph 页），旧页也改占位。
pub(crate) fn reconcile_s3_ledger(
    state: &Arc<AppState>,
    store: &str,
    ids: &[String],
    deleted: &HashSet<String>,
    all_ok: bool,
) -> (usize, usize, Vec<Map<String, Value>>, Vec<String>) {
    let mut removed = 0usize;
    let mut changed_n = 0usize;
    let mut recs = Vec::new();
    let mut errors = Vec::new();
    for (key, rec) in matching_ledger(state, store, ids) {
        if all_ok {
            match state.index.remove(&key) {
                Ok(true) => {
                    removed += 1;
                    recs.push(rec);
                }
                Ok(false) => {}
                Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
            }
            continue;
        }
        let mut r = rec.clone();
        let (did, refs_empty) = prune_s3_refs(&mut r, deleted);
        if !did && !refs_empty {
            continue;
        }
        let mut patch = s3_patch_from_rec(&r);
        // 部分页已删：旧 Telegraph 页里的图会裂，清掉 pages 并改占位；
        // 重传时不会再复用旧页（S3 键虽稳定，旧页占位后重传建新页最干净）。
        if did || refs_empty {
            patch.insert("pages".into(), Value::Null);
            recs.push(rec.clone());
        }
        match state.index.patch(&key, patch) {
            Ok(_) => changed_n += 1,
            Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
        }
    }
    (removed, changed_n, recs, errors)
}

/// Telegraph 页面地址 → slug path；只认 telegra.ph（含子域），其它域名一律不碰。
pub(crate) fn telegraph_path_from_url(raw: &str) -> Option<String> {
    let u = raw.trim();
    let rest = u
        .strip_prefix("https://")
        .or_else(|| u.strip_prefix("http://"))?;
    let hostport = rest.split('/').next().unwrap_or("");
    let host = hostport.split(':').next().unwrap_or("").to_lowercase();
    if host != "telegra.ph" && !host.ends_with(".telegra.ph") {
        return None;
    }
    let after = rest.splitn(2, '/').nth(1).unwrap_or("");
    let path = after
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_matches('/');
    if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    }
}

/// 从一组账本记录的 `pages` 里收集 Telegraph 旧页（去重），不碰 R2/CDN 图片直链。
pub(crate) fn collect_telegraph_targets(recs: &[Map<String, Value>]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for rec in recs {
        let rec_title = rec
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let pages = rec
            .get("pages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for page in pages {
            let url = page.get("url").and_then(Value::as_str).unwrap_or("");
            let Some(path) = telegraph_path_from_url(url) else {
                continue;
            };
            if !seen.insert(path.clone()) {
                continue;
            }
            let page_title = page
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let title = if !rec_title.is_empty() {
                rec_title.clone()
            } else if !page_title.is_empty() {
                page_title
            } else {
                "云端图集已删除".to_string()
            };
            out.push((path, title));
        }
    }
    out
}

pub(crate) fn placeholder_content() -> Value {
    json!([{
        "tag": "p",
        "children": [{"type": "text", "text": "云端图集已删除。"}]
    }])
}

/// 把 Telegraph 旧页正文改成占位说明；失败只记 notes，不阻断本地删账。
pub(crate) async fn update_telegraph_placeholders(
    state: &Arc<AppState>,
    cfg: &Map<String, Value>,
    targets: &[(String, String)],
) -> Vec<String> {
    if targets.is_empty() {
        return Vec::new();
    }
    let token = s_of(cfg.get("telegraphToken"));
    if token.is_empty() {
        return vec![format!(
            "Telegraph 旧页占位：未配置 telegraphToken，{} 个旧页未改",
            targets.len()
        )];
    }
    let transport = state.cloud.transport(cfg, 30).await;
    let cli = crate::telegraph_client::TelegraphClient::new(transport);
    let author = mh_core::telegraph::author_of(cfg);
    let content = placeholder_content();
    let mut notes = Vec::new();
    for (path, title) in targets {
        match cli
            .edit_page(&token, path, title, &content, &author, false)
            .await
        {
            Ok(_) => {}
            Err(e) => notes.push(format!(
                "Telegraph 旧页占位更新失败（{}）：{}",
                path,
                trunc_chars(&e, 60)
            )),
        }
    }
    notes
}

pub(crate) fn collect_u64_ids(rec: &Map<String, Value>, field: &str) -> Vec<u64> {
    rec.get(field)
        .and_then(Value::as_object)
        .map(|m| m.values().filter_map(Value::as_u64).collect())
        .unwrap_or_default()
}

pub(crate) fn record_msg_ids(rec: &Map<String, Value>) -> Vec<u64> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for field in ["pageMsgIds", "moveMsgIds"] {
        for id in collect_u64_ids(rec, field) {
            if seen.insert(id) {
                out.push(id);
            }
        }
    }
    out
}

pub(crate) fn untracked_image_count(rec: &Map<String, Value>) -> usize {
    let pfs = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| m.len())
        .unwrap_or(0);
    if pfs > 0 {
        return pfs;
    }
    let has_fid = rec
        .get("fileId")
        .and_then(Value::as_str)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if has_fid {
        return 1;
    }
    let imgs: u64 = rec
        .get("pages")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|p| p.get("images").and_then(Value::as_u64).unwrap_or(0))
                .sum()
        })
        .unwrap_or(0);
    imgs.max(1) as usize
}

pub(crate) struct TgPlan {
    pub(crate) records: Vec<(String, Map<String, Value>, Vec<u64>)>,
    pub(crate) all_ids: Vec<u64>,
    pub(crate) no_message_id: usize,
}

pub(crate) fn collect_tg_plan(state: &Arc<AppState>, store: &str, ids: &[String]) -> TgPlan {
    let mut plan = TgPlan {
        records: Vec::new(),
        all_ids: Vec::new(),
        no_message_id: 0,
    };
    let mut seen = HashSet::new();
    for (key, rec) in matching_ledger(state, store, ids) {
        let rids = record_msg_ids(&rec);
        if rids.is_empty() {
            plan.no_message_id += untracked_image_count(&rec);
        }
        for id in &rids {
            if seen.insert(*id) {
                plan.all_ids.push(*id);
            }
        }
        plan.records.push((key, rec, rids));
    }
    plan
}

/// 为部分失败的 TG 记录构造 patch：剔除已删成功的 message_id 及其对应页引用。
pub(crate) fn tg_record_patch(rec: &Map<String, Value>, succeeded: &HashSet<u64>) -> Option<Map<String, Value>> {
    let mut patch = Map::new();
    let pairs = [
        ("pageMsgIds", "pageFiles", "pageNames"),
        ("moveMsgIds", "moveFiles", "moveNames"),
    ];
    for (msg_field, files_field, names_field) in pairs {
        let Some(mm) = rec.get(msg_field).and_then(Value::as_object) else {
            continue;
        };
        let removed_keys: HashSet<String> = mm
            .iter()
            .filter(|(_, v)| v.as_u64().map(|n| succeeded.contains(&n)).unwrap_or(false))
            .map(|(k, _)| k.clone())
            .collect();
        if removed_keys.is_empty() {
            continue;
        }
        let remain: Map<String, Value> = mm
            .iter()
            .filter(|(k, _)| !removed_keys.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mv = if remain.is_empty() {
            Value::Null
        } else {
            Value::Object(remain)
        };
        patch.insert(msg_field.into(), mv);
        for field in [files_field, names_field] {
            if let Some(m) = rec.get(field).and_then(Value::as_object) {
                let keep: Map<String, Value> = m
                    .iter()
                    .filter(|(k, _)| !removed_keys.contains(*k))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                let uploaded = keep
                    .values()
                    .filter(|v| !v.is_null() && v.as_str() != Some(""))
                    .count();
                let vv = if keep.is_empty() {
                    Value::Null
                } else {
                    Value::Object(keep)
                };
                patch.insert(field.into(), vv);
                if field == files_field && msg_field == "pageMsgIds" {
                    patch.insert("uploadedCount".into(), json!(uploaded));
                }
            }
        }
    }
    if patch.is_empty() {
        None
    } else {
        Some(patch)
    }
}

pub(crate) fn reconcile_tg_ledger(
    state: &Arc<AppState>,
    store: &str,
    ids: &[String],
    plan: &TgPlan,
    succeeded: &HashSet<u64>,
) -> (usize, usize, Vec<Map<String, Value>>, Vec<String>) {
    let mut removed = 0usize;
    let mut changed = 0usize;
    let mut recs = Vec::new();
    let mut errors = Vec::new();
    let _ = (store, ids);
    for (key, rec, rids) in &plan.records {
        let remaining: Vec<u64> = rids
            .iter()
            .filter(|id| !succeeded.contains(id))
            .copied()
            .collect();
        if remaining.is_empty() {
            match state.index.remove(key) {
                Ok(true) => {
                    removed += 1;
                    recs.push(rec.clone());
                }
                Ok(false) => {}
                Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
            }
            continue;
        }
        if let Some(mut patch) = tg_record_patch(rec, succeeded) {
            // 删掉的消息对应的旧页图已失效：清掉 pages 并让旧页改占位，重传从头建干净新页。
            patch.insert("pages".into(), Value::Null);
            match state.index.patch(key, patch) {
                Ok(_) => {
                    changed += 1;
                    recs.push(rec.clone());
                }
                Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
            }
        }
    }
    (removed, changed, recs, errors)
}

