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
