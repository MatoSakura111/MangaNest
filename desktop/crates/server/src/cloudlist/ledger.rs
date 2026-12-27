use super::*;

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
