use super::*;

/// 季数：`第三季` / `第2部分` / `Season 3` / `S02`。
pub(super) static SEASON_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(r"(?i)第\s*([0-9]+|[一二三四五六七八九十])\s*(?:季|期|部|作|クール)").ok()
});

pub(super) static SEASON_EN_RE: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?i)(?:season|\bS)\s*\.?\s*([0-9]+)").ok());

/// 去季号：`第2部分` 必须排在 `第2部` 前面，否则会剩一个孤零零的「分」。
pub(super) static SEASON_STRIP_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(
        r"(?i)[\s　]*(?:第\s*[0-9一二三四五六七八九十]+\s*(?:部分|クール)|第\s*[0-9一二三四五六七八九十]+\s*[季期部作]|(?:part|season|\bS)\s*\.?\s*[0-9]+)",
    )
    .ok()
});

pub(super) static PAREN_RE: Lazy<Option<Regex>> = Lazy::new(|| Regex::new(r"[（(][^）)]*[）)]").ok());

/// 名字里的季数：`第三季` / `Season 3` / `Ⅲ` / `第2部分`；没写 = 0。
///
/// 与现版 `anime_meta._season_no` 同一口径。Bangumi 的条目名三种写法都出现过，
/// 少认一种就会把第三季的搜索判成"没写季"，等于回退到 `list[0]`。
pub(crate) fn season_no(text: &str) -> u32 {
    let t = text.trim();
    if let Some(re) = SEASON_RE.as_ref() {
        if let Some(c) = re.captures(t) {
            if let Some(m) = c.get(1) {
                let v = m.as_str();
                if let Ok(n) = v.parse::<u32>() {
                    return n;
                }
                return cn_digit(v).unwrap_or(0);
            }
        }
    }
    if let Some(re) = SEASON_EN_RE.as_ref() {
        if let Some(c) = re.captures(t) {
            if let Some(n) = c.get(1).and_then(|m| m.as_str().parse::<u32>().ok()) {
                return n;
            }
        }
    }
    for (ch, n) in [
        ('Ⅰ', 1),
        ('Ⅱ', 2),
        ('Ⅲ', 3),
        ('Ⅳ', 4),
        ('Ⅴ', 5),
        ('Ⅵ', 6),
        ('Ⅶ', 7),
        ('Ⅷ', 8),
        ('Ⅸ', 9),
        ('Ⅹ', 10),
    ] {
        if t.contains(ch) {
            return n;
        }
    }
    0
}

pub(super) fn cn_digit(s: &str) -> Option<u32> {
    Some(match s {
        "一" => 1,
        "二" => 2,
        "三" => 3,
        "四" => 4,
        "五" => 5,
        "六" => 6,
        "七" => 7,
        "八" => 8,
        "九" => 9,
        "十" => 10,
        _ => return None,
    })
}

/// 搜索结果里挑季数对得上的那条；`want=0` 或都不匹配 → 第一条（同现版）。
pub(crate) fn pick_by_season<'a>(list: &'a [Value], want: u32) -> Option<&'a Value> {
    let first = list.first()?;
    if want == 0 {
        return Some(first);
    }
    for it in list {
        let cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("");
        let jp = it.get("name").and_then(Value::as_str).unwrap_or("");
        if season_no(&format!("{cn} {jp}")) == want {
            return Some(it);
        }
    }
    Some(first)
}

/// 一个番名的几种叫法：整名 → 罗马数字前的主名 → 去季号 → 分隔符前的主名。
///
/// 两家站的搜索都不是模糊匹配：整名搜不到时换叫法重试是必需的一步。
pub(crate) fn series_variants(name: &str) -> Vec<String> {
    let name = name.trim();
    if name.is_empty() {
        return Vec::new();
    }
    let mut out = vec![name.to_string()];
    let base: String = name
        .chars()
        .take_while(|c| !"ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ".contains(*c))
        .collect();
    push_variant(&mut out, &base);

    let mut s = name.to_string();
    if let Some(re) = SEASON_STRIP_RE.as_ref() {
        s = re.replace_all(&s, " ").to_string();
    }
    if let Some(re) = PAREN_RE.as_ref() {
        s = re.replace_all(&s, " ").to_string();
    }
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    push_variant(&mut out, &s);
    let head = s
        .split(|c| "～~〜:：,，/·".contains(c))
        .next()
        .unwrap_or("");
    push_variant(&mut out, head);
    out.truncate(4);
    out
}

pub(super) fn push_variant(out: &mut Vec<String>, raw: &str) {
    let s = raw.trim_matches(|c: char| " -·:：～~〜".contains(c)).trim();
    if s.chars().count() >= 2 && !out.iter().any(|x| x == s) {
        out.push(s.to_string());
    }
}

/// 从 `anime_bgm_series.json` 里找这部番的封面地址。
///
/// 两种键：`id:<bgm-id>`（目录名带 `[bgm-554779]` 时最准）与 `q:<name_key>`。
/// 这只是**离线兜底**：映射没有的番仍然走搜索。
pub(super) fn mapped_cover(state: &AppState, name: &str, dir: &str) -> Option<String> {
    let raw = std::fs::read(state.data_dir.join("anime_bgm_series.json")).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let folder = Path::new(dir)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut keys: Vec<String> = Vec::new();
    if let Some(p) = folder.find("[bgm-") {
        let tail = &folder[p + 5..];
        let id: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !id.is_empty() {
            keys.push(format!("id:{id}"));
        }
    }
    keys.push(format!("q:{}", mh_core::anime::name_key(name)));
    for k in keys {
        let Some(row) = doc.get(&k) else { continue };
        let Some(items) = row.get("items").and_then(Value::as_array) else {
            continue;
        };
        // ★ 不能闭眼拿 items[0]：`id:554779` 的第一条是「学生会也有洞！动画CM」，
        //   正片排在第二条。优先取 id == root（或目录里那个 `[bgm-N]`）的那条。
        let want: Vec<u64> = [row.get("root").and_then(Value::as_u64), key_id(&k)]
            .into_iter()
            .flatten()
            .collect();
        let pick = items
            .iter()
            .find(|it| {
                it.get("id")
                    .and_then(Value::as_u64)
                    .map(|id| want.contains(&id))
                    .unwrap_or(false)
            })
            .or_else(|| items.first());
        if let Some(u) = pick
            .and_then(|it| it.get("cover"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(u.to_string());
        }
    }
    None
}

/// `id:554779` → 554779
pub(super) fn key_id(key: &str) -> Option<u64> {
    key.strip_prefix("id:")?.trim().parse().ok()
}

pub(super) fn search_cache_path(state: &AppState) -> PathBuf {
    state.data_dir.join("anime_cover_search.json")
}

pub(super) fn read_search_cache(state: &AppState, name: &str) -> Option<Map<String, Value>> {
    let raw = std::fs::read(search_cache_path(state)).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let row = doc.get("items")?.get(name)?;
    let at = row.get("at").and_then(Value::as_f64).unwrap_or(0.0);
    if now() - at > SEARCH_TTL {
        return None;
    }
    row.get("images").and_then(Value::as_object).cloned()
}

pub(super) fn write_search_cache(state: &AppState, name: &str, images: &Map<String, Value>) {
    let path = search_cache_path(state);
    let mut doc: Value = std::fs::read(&path)
        .ok()
        .and_then(|r| serde_json::from_slice(&r).ok())
        .unwrap_or_else(|| json!({"items": {}}));
    if !doc.get("items").map(Value::is_object).unwrap_or(false) {
        doc = json!({"items": {}});
    }
    if let Some(items) = doc.get_mut("items").and_then(Value::as_object_mut) {
        items.insert(name.to_string(), json!({"at": now(), "images": images}));
    }
    if let Err(e) = mh_core::atomic::atomic_json(&path, &doc, None) {
        tracing::warn!(path = %path.display(), error = %e, "写封面搜索缓存失败");
    }
}
