use super::*;

/// 季数：`第三季` / `第2部分` / `Season 3` / `S02`（兼容旧调用；主口径走 `mh_core::anime::title`）。
pub(super) static SEASON_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(r"(?i)第\s*([0-9]+|[一二三四五六七八九十百零〇两]+)\s*(?:季|期|部|作|クール)").ok()
});

pub(super) static SEASON_EN_RE: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?i)(?:season|\bS)\s*\.?\s*([0-9]+)").ok());

/// 去季号：`第2部分` 必须排在 `第2部` 前面，否则会剩一个孤零零的「分」。
pub(super) static SEASON_STRIP_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(
        r"(?i)[\s　]*(?:第\s*[0-9一二三四五六七八九十百零〇两]+\s*(?:部分|クール)|第\s*[0-9一二三四五六七八九十百零〇两]+\s*[季期部作]|(?:part|season|\bS)\s*\.?\s*[0-9]+)",
    )
    .ok()
});

/// 巴比伦/凯撒无关，仅用于判断标题里是否真的写了季标记。
static SEASON_MARK_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(
        r"(?i)(?:第\s*[0-9一二三四五六七八九十百零〇两]+\s*(?:部分|クール|[季期部作])|(?:season|part|\bS)\s*\.?\s*[0-9]+)",
    )
    .ok()
});

static SPECIAL_TITLE_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(
        r"(?i)(?:\b(?:CM|PV|OP|ED|SP|OVA|OAD)\b|预告|总集篇|特別篇|特别篇|剧场版|電影|电影|番外|花絮)",
    )
    .ok()
});

pub(super) static PAREN_RE: Lazy<Option<Regex>> = Lazy::new(|| Regex::new(r"[（(][^）)]*[）)]").ok());

const ROMAN: [(char, u32); 24] = [
    ('Ⅰ', 1), ('Ⅱ', 2), ('Ⅲ', 3), ('Ⅳ', 4), ('Ⅴ', 5), ('Ⅵ', 6),
    ('Ⅶ', 7), ('Ⅷ', 8), ('Ⅸ', 9), ('Ⅹ', 10), ('Ⅺ', 11), ('Ⅻ', 12),
    ('ⅰ', 1), ('ⅱ', 2), ('ⅲ', 3), ('ⅳ', 4), ('ⅴ', 5), ('ⅵ', 6),
    ('ⅶ', 7), ('ⅷ', 8), ('ⅸ', 9), ('ⅹ', 10), ('ⅺ', 11), ('ⅻ', 12),
];

pub(super) fn is_roman_char(c: char) -> bool {
    ROMAN.iter().any(|(ch, _)| *ch == c)
}

fn roman_value(c: char) -> Option<u32> {
    ROMAN.iter().find(|(ch, _)| *ch == c).map(|(_, n)| *n)
}

/// 标题是否含季标记（即使统一解析器没认出具体季号，也不能当“无季”盲选）。
pub(super) fn has_season_marker(text: &str) -> bool {
    let t = text.trim();
    if t.chars().any(is_roman_char) {
        return true;
    }
    SEASON_MARK_RE
        .as_ref()
        .is_some_and(|re| re.is_match(t))
}

/// 名字里的季数：`第三季` / `Season 3` / `Ⅵ` / `S06` / `第六季` / `第十一季`；没写 = 0。
///
/// 主口径统一走 PKG-06 的 `mh_core::anime::title::parse_title`，这里只保留旧正则兜底。
pub(crate) fn season_no(text: &str) -> u32 {
    let t = text.trim();
    let parsed = mh_core::anime::title::parse_title(t);
    if let Some(season) = parsed.season {
        return season as u32;
    }
    if let Some(re) = SEASON_RE.as_ref() {
        if let Some(c) = re.captures(t) {
            if let Some(m) = c.get(1) {
                let v = m.as_str();
                if let Ok(n) = v.parse::<u32>() {
                    return n;
                }
                if let Some(n) = cn_digit(v) {
                    return n;
                }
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
    for (ch, n) in ROMAN {
        if t.contains(ch) {
            return n;
        }
    }
    0
}

/// 中文数字（含复合十一/二十一/一百以内）→ 数值。
pub(super) fn cn_digit(s: &str) -> Option<u32> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if s.chars().all(|c| c.is_ascii_digit()) {
        return s.parse::<u32>().ok();
    }
    let digit = |c: char| -> Option<u32> {
        Some(match c {
            '零' | '〇' => 0,
            '一' | '壹' => 1,
            '二' | '两' | '贰' => 2,
            '三' | '叁' => 3,
            '四' | '肆' => 4,
            '五' | '伍' => 5,
            '六' | '陆' => 6,
            '七' | '柒' => 7,
            '八' | '捌' => 8,
            '九' | '玖' => 9,
            _ => return None,
        })
    };
    let mut total = 0u32;
    let mut cur = 0u32;
    let mut any = false;
    for ch in s.chars() {
        if ch == '十' {
            if cur == 0 {
                cur = 1;
            }
            total = total.saturating_add(cur.saturating_mul(10));
            cur = 0;
            any = true;
        } else if ch == '百' {
            if cur == 0 {
                cur = 1;
            }
            total = total.saturating_add(cur.saturating_mul(100));
            cur = 0;
            any = true;
        } else {
            cur = digit(ch)?;
            any = true;
        }
    }
    if any {
        Some(total.saturating_add(cur))
    } else {
        None
    }
}

/// 搜索/映射用的查询签名：保留括号副标题（`作品 (2020)` ≠ `作品 (剧场版)`），只做空白与大小写归一。
pub(super) fn query_sig(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// 搜索缓存键：版本 + 原文查询签名（不再用剥括号的 clean_name 裸名）。
pub(super) fn search_cache_key(name: &str) -> String {
    format!("v{COVER_RECIPE}|{}", query_sig(name))
}

fn item_title(it: &Value) -> String {
    let cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("").trim();
    let jp = it.get("name").and_then(Value::as_str).unwrap_or("").trim();
    format!("{cn} {jp}")
}

fn is_special_title(title: &str) -> bool {
    SPECIAL_TITLE_RE.as_ref().is_some_and(|re| re.is_match(title))
}

/// 相关性比对用的规范形：trim、小写、去尾部「。」/「.」/感叹问号/书名号等标点。
fn rel_norm(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .trim_end_matches(|c: char| {
            " \t。．.!！?？、,，;；:：·・~～-—_「」『』《》【】[]()（）\"'".contains(c)
        })
        .trim()
        .to_string()
}

/// 候选与查询词的相关性档位：0 精确相等 / 1 前缀 / 2 包含 / 3 无关（取 name_cn 与 name 中更优者）。
fn relevance_rank(query: &str, it: &Value) -> u8 {
    let q = rel_norm(query);
    if q.is_empty() {
        return 1;
    }
    let mut best = 3u8;
    for key in ["name_cn", "name"] {
        let cand = rel_norm(it.get(key).and_then(Value::as_str).unwrap_or(""));
        if cand.is_empty() {
            continue;
        }
        let r = if cand == q {
            0
        } else if cand.starts_with(&q) {
            1
        } else if cand.contains(&q) {
            2
        } else {
            3
        };
        if r < best {
            best = r;
        }
    }
    best
}

/// 从候选中挑「与查询词最相关」的主条目：精确相等 > 前缀 > 包含 > 无关，
/// 再依次按「非特别篇 > 标题更短 > 索引更小」。不再单纯取最短字符串。
fn pick_main<'a>(cands: &[(&'a Value, String)], query: &str) -> Option<&'a Value> {
    let mut best: Option<(&'a Value, (u8, bool, usize, usize))> = None;
    for (idx, (it, t)) in cands.iter().enumerate() {
        let key = (
            relevance_rank(query, it),
            is_special_title(t),
            t.chars().count(),
            idx,
        );
        if best.as_ref().map(|(_, k)| key < *k).unwrap_or(true) {
            best = Some((*it, key));
        }
    }
    best.map(|(it, _)| it)
}

/// 搜索结果里挑季数对得上的那条（无查询词，兼容旧调用：封面服务等）。
pub(crate) fn pick_by_season<'a>(list: &'a [Value], want: u32) -> Option<&'a Value> {
    pick_by_season_q(list, want, "")
}

/// 搜索结果里挑季数对得上、且与查询词最相关的那条。
///
/// - `want > 0`：必须精确匹配季号；没有就 `None`（绝不回落 first，防跨季污染绑定/合并键）。
/// - `want == 0`：过滤掉明确的高季续作候选（season_no > 1，或含无法识别季号的季标记），
///   保留主条目/S1 候选后按相关性挑；若候选全是续作（没有任何主条目/S1）才返回 `None`。
/// - `query`：原始查询词，用于相关性优先（精确 > 前缀 > 包含 > 无关），再按非特别篇/长度/序号。
pub(crate) fn pick_by_season_q<'a>(
    list: &'a [Value],
    want: u32,
    query: &str,
) -> Option<&'a Value> {
    if list.is_empty() {
        return None;
    }
    if want == 0 {
        let main: Vec<(&Value, String)> = list
            .iter()
            .filter_map(|it| {
                let t = item_title(it);
                let s = season_no(&t);
                // 保留无季标记的主条目（0）与第一季（1）；明确高季或无季号的季标记视为续作。
                if s > 1 || (s == 0 && has_season_marker(&t)) {
                    None
                } else {
                    Some((it, t))
                }
            })
            .collect();
        if main.is_empty() {
            tracing::warn!(want = 0, "候选全为高季续作（无主条目/S1），拒绝盲选");
            return None;
        }
        return pick_main(&main, query);
    }
    let exact: Vec<(&Value, String)> = list
        .iter()
        .filter_map(|it| {
            let t = item_title(it);
            if season_no(&t) == want {
                Some((it, t))
            } else {
                None
            }
        })
        .collect();
    if exact.is_empty() {
        tracing::warn!(want, "未找到精确匹配季号的候选，拒绝回落 first");
        return None;
    }
    pick_main(&exact, query)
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
    // 尾部「。」「.」等标点会让搜索漏掉正确条目（如「你的名字。」），
    // 额外加一个去尾标点的变体参与搜索；不改 query_sig 的「保留括号副标题」语义。
    push_variant(&mut out, &strip_tail_punct(name));
    let base: String = name.chars().take_while(|c| !is_roman_char(*c)).collect();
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

/// 去掉尾部标点（不改变大小写），用于生成「你的名字。」→「你的名字」的搜索变体。
fn strip_tail_punct(s: &str) -> String {
    s.trim()
        .trim_end_matches(|c: char| " \t。．.!！?？、,，;；:：·・~～-—".contains(c))
        .trim()
        .to_string()
}

/// 从 `anime_bgm_series.json` 里找这部番的封面地址。
///
/// 两种键：`id:<bgm-id>`（目录名带 `[bgm-554779]` 时最准）与新查询签名 `q:<query_sig>`；
/// 旧 `q:<name_key>` 仅在查询本身未被清理改写时兼容读取，避免 `作品 (2020)`/`作品 (剧场版)` 共键。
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
    let sig = query_sig(name);
    keys.push(format!("q:{sig}"));
    let nk = mh_core::anime::name_key(name);
    if sig == nk {
        keys.push(format!("q:{nk}"));
    }
    for k in keys {
        let Some(row) = doc.get(&k) else { continue };
        let Some(items) = row.get("items").and_then(Value::as_array) else {
            continue;
        };
        // ★ 不能闭眼拿 items[0]：`id:554779` 的第一条是「学生会也有洞！动画CM」，
        //   正片排在第二条。只认 id == root（或目录里那个 `[bgm-N]`）；root 缺失时不回落首条。
        let want: Vec<u64> = [row.get("root").and_then(Value::as_u64), key_id(&k)]
            .into_iter()
            .flatten()
            .collect();
        let pick = items.iter().find(|it| {
            it.get("id")
                .and_then(Value::as_u64)
                .map(|id| want.contains(&id))
                .unwrap_or(false)
        });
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

/// 封面搜索结果负缓存 TTL：3 天（network_fail 不写它，走 down_until 120s）。
pub(super) const SEARCH_NOTFOUND_TTL: f64 = 3.0 * 24.0 * 3600.0;

pub(super) fn read_search_cache(state: &AppState, name: &str) -> Option<Map<String, Value>> {
    let raw = std::fs::read(search_cache_path(state)).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let row = doc.get("items")?.get(name)?;
    let at = row.get("at").and_then(Value::as_f64).unwrap_or(0.0);
    let notfound = row.get("state").and_then(Value::as_str) == Some("notfound");
    let ttl = if notfound { SEARCH_NOTFOUND_TTL } else { SEARCH_TTL };
    if at <= 0.0 || now() - at >= ttl {
        return None;
    }
    if notfound {
        return Some(Map::new());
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

pub(super) fn write_search_notfound(state: &AppState, name: &str) {
    let path = search_cache_path(state);
    let mut doc: Value = std::fs::read(&path)
        .ok()
        .and_then(|r| serde_json::from_slice(&r).ok())
        .unwrap_or_else(|| json!({"items": {}}));
    if !doc.get("items").map(Value::is_object).unwrap_or(false) {
        doc = json!({"items": {}});
    }
    if let Some(items) = doc.get_mut("items").and_then(Value::as_object_mut) {
        items.insert(
            name.to_string(),
            json!({"at": now(), "images": {}, "state": "notfound"}),
        );
    }
    if let Err(e) = mh_core::atomic::atomic_json(&path, &doc, None) {
        tracing::warn!(path = %path.display(), error = %e, "写封面搜索负缓存失败");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: u64, cn: &str, jp: &str) -> Value {
        json!({"id": id, "name_cn": cn, "name": jp, "images": {"large": format!("https://x/{id}.jpg")}})
    }

    #[test]
    fn season_no_supports_cn_roman_and_s_en() {
        assert_eq!(season_no("某番 第六季"), 6);
        assert_eq!(season_no("某番 第十一季"), 11);
        assert_eq!(season_no("某番 Ⅵ"), 6);
        assert_eq!(season_no("Mushoku Tensei Ⅺ"), 11);
        assert_eq!(season_no("Season 6"), 6);
        assert_eq!(season_no("某番 S06"), 6);
        assert_eq!(season_no("某番"), 0);
    }

    #[test]
    fn pick_by_season_sixth_is_not_first_and_missing_is_none() {
        let list = vec![
            entry(1, "某番", "某番 第一季"),
            entry(6, "某番 第六季", "某番 Season 6"),
        ];
        let hit = pick_by_season(&list, 6).expect("第六季应命中");
        assert_eq!(hit.get("id").and_then(Value::as_u64), Some(6));
        assert!(pick_by_season(&list, 3).is_none(), "无 S3 不得回落 first");
        let only_s1 = vec![entry(1, "某番", "某番")];
        assert!(pick_by_season(&only_s1, 11).is_none());
        let s1_s2 = vec![entry(1, "某番", "某番 第一季"), entry(2, "某番", "某番 第二季")];
        assert_eq!(
            pick_by_season(&s1_s2, 0).and_then(|v| v.get("id")).and_then(Value::as_u64),
            Some(1),
            "混合候选含第一季时应过滤掉第二季并命中第一季"
        );
        let only_s2 = vec![entry(2, "某番 第二季", "某番 Season 2")];
        assert!(pick_by_season(&only_s2, 0).is_none(), "全是高季续作时 want=0 必须拒绝盲选");
        assert_eq!(
            pick_by_season(&only_s1, 0).and_then(|v| v.get("id")).and_then(Value::as_u64),
            Some(1)
        );
    }

    #[test]
    fn pick_by_season_prefers_main_entry_over_cm() {
        let list = vec![
            entry(10, "某番 第二季", "某番 第二季 CM"),
            entry(20, "某番 第二季", "某番 第二季"),
        ];
        let hit = pick_by_season(&list, 2).expect("第二季");
        assert_eq!(hit.get("id").and_then(Value::as_u64), Some(20));
    }

    #[test]
    fn series_variants_handle_extended_roman_and_cache_key_keeps_parens() {
        let v = series_variants("Mushoku Tensei Ⅺ");
        assert!(v.iter().any(|x| x == "Mushoku Tensei"), "{v:?}");
        assert_ne!(search_cache_key("作品 (2020)"), search_cache_key("作品 (剧场版)"));
        assert!(series_variants("某番 第六季").iter().any(|x| x == "某番"));
    }

    /// 真实案例：搜「你的名字。」时正确的 160209 必须胜过更短的 238986/425543。
    #[test]
    fn pick_main_prefers_query_relevant_entry_not_shortest() {
        let a = entry(160209, "你的名字。", "君の名は。");
        let b = entry(238986, "肆式青春", "詩季織々");
        let c = entry(425543, "去你的岛", "去你的岛");
        let cands = vec![
            (&a, "你的名字。 君の名は。".to_string()),
            (&b, "肆式青春 詩季織々".to_string()),
            (&c, "去你的岛 去你的岛".to_string()),
        ];
        let hit = pick_main(&cands, "你的名字。").expect("应选中正确条目");
        assert_eq!(hit.get("id").and_then(Value::as_u64), Some(160209));
        // 去尾标点的查询同样命中（系列变体里会生成「你的名字」）
        let hit2 = pick_main(&cands, "你的名字").expect("应选中正确条目");
        assert_eq!(hit2.get("id").and_then(Value::as_u64), Some(160209));
    }

    /// query_sig 保留尾部「。」（旧缓存键 `q:你的名字。` 才能回退命中）；
    /// series_variants 额外给出「你的名字」变体用于搜索。
    #[test]
    fn query_sig_keeps_tail_punct_and_variants_strip_it() {
        assert_eq!(query_sig("你的名字。"), "你的名字。");
        assert!(series_variants("你的名字。").iter().any(|x| x == "你的名字"));
    }
}
