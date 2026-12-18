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
        for rec in index.all() {
            let path = rec.get("path").and_then(Value::as_str).unwrap_or("");
            if !path.is_empty() {
                by_id.insert(book_id_str(path), rec.clone());
            }
            if let Some(cid) = rec.get("cloudId").and_then(Value::as_str) {
                aliases.entry(cid.to_string()).or_insert_with(|| {
                    if path.is_empty() {
                        cid.to_string()
                    } else {
                        book_id_str(path)
                    }
                });
            }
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

