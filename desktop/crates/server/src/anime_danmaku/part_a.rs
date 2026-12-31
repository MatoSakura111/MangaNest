use super::*;

pub(super) const CACHE_TTL_SECS: f64 = 7.0 * 86400.0;

pub(super) const INDEX_TTL_SECS: f64 = 14.0 * 86400.0;

pub(super) const MAX_COMMENTS: usize = 6000;

pub(super) const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DanmakuItem {
    pub t: f64,
    pub mode: u8,
    pub color: u32,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct BgmEntry {
    pub(super) title: String,
    #[serde(default)]
    pub(super) zh_hans: Vec<String>,
    #[serde(default)]
    pub(super) zh_hant: Vec<String>,
    #[serde(default)]
    pub(super) bili: String,
    #[serde(default)]
    pub(super) bili_hk: String,
    #[serde(default)]
    pub(super) gamer: String,
    #[serde(default)]
    pub(super) bgm: String,
}

#[derive(Default)]
pub(super) struct BgmCache {
    pub(super) loaded_at: f64,
    pub(super) entries: Vec<BgmEntry>,
}

pub(super) static BGM_INDEX: LazyLock<Mutex<BgmCache>> = LazyLock::new(|| Mutex::new(BgmCache::default()));

pub(super) static BILI_BUVID: LazyLock<Mutex<Option<(f64, String)>>> = LazyLock::new(|| Mutex::new(None));

/// 直连客户端（显式禁用 Windows 系统代理，避免读取注册表残留死端口）。
pub(super) static DIRECT_HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(12))
        .user_agent(UA)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

pub(super) fn build_client(proxy: &str, follow_redirect: bool) -> reqwest::Client {
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(12))
        .user_agent(UA);
    if !follow_redirect {
        b = b.redirect(reqwest::redirect::Policy::none());
    }
    let p = proxy.trim();
    if p.is_empty() {
        b = b.no_proxy();
    } else if let Ok(pr) = reqwest::Proxy::all(p) {
        b = b.proxy(pr);
    } else {
        b = b.no_proxy();
    }
    b.build().unwrap_or_else(|_| DIRECT_HTTP.clone())
}

/// 按 (代理, 是否跟随重定向) 复用 `reqwest::Client`（共享连接池/TLS 会话）。
/// 容量 16，满则清空重建（代理配置极少切换，粗暴有界即可）。
pub(super) fn cached_client(proxy: &str, follow_redirect: bool) -> reqwest::Client {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<(String, bool), reqwest::Client>>,
    > = std::sync::OnceLock::new();
    let map = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let key = (proxy.to_string(), follow_redirect);
    if let Ok(g) = map.lock() {
        if let Some(c) = g.get(&key) {
            return c.clone();
        }
    }
    // 同步 build 不持锁执行，避免在锁内做 TLS 初始化。
    let built = build_client(proxy, follow_redirect);
    if let Ok(mut g) = map.lock() {
        if g.len() >= 16 {
            g.clear();
        }
        g.insert(key, built.clone());
    }
    built
}

pub(super) async fn resp_json(resp: reqwest::Response) -> Option<Value> {
    let bytes = resp.bytes().await.ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()
}

/// 剥离剧集后缀与分组标记，得到用于弹幕检索的干净番剧名。
pub fn clean_series_title(raw: &str) -> String {
    static RE_EP_TAIL: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*(?:[·\-–]\s*)?(?:S\d+E\d+|第\s*\d+\s*[话話集期回]|EP?\s*\d+).*$").ok()
    });
    static RE_BGM: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*\[bgm-\d+\]\s*$").ok()
    });
    let mut s = raw.trim().to_string();
    if let Some(re) = RE_EP_TAIL.as_ref() {
        s = re.replace(&s, "").trim().to_string();
    }
    if let Some(re) = RE_BGM.as_ref() {
        s = re.replace(&s, "").trim().to_string();
    }
    s
}

/// 从标题提取季数（0 = 未写季数 / 未知）。统一委托 `mh_core::anime::title::season_normalize`：
/// 支持中文数字 1–99、罗马 Ⅰ–Ⅻ / ASCII 罗马、Season N / Sxx / 第N季期，禁止本地再造解析器。
pub fn season_of(title: &str) -> u32 {
    mh_core::anime::title::season_normalize(title)
        .map(u32::from)
        .unwrap_or(0)
}

pub(super) fn norm_key(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '！' | '!' | '？' | '?' | '：' | ':' | '·' | '-' | '～' | '~' | '，' | ','
                        | '。' | '.' | '「' | '」' | '《' | '》' | '【' | '】' | '(' | ')' | '（' | '）'
                )
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

pub(super) fn strip_html_tags(s: &str) -> String {
    static RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"<[^>]+>").ok());
    match RE.as_ref() {
        Some(re) => re.replace_all(s, "").to_string(),
        None => s.to_string(),
    }
}

pub(super) fn strip_season_words(s: &str) -> String {
    mh_core::anime::title::strip_season_words(s)
}

pub(super) fn query_wants_special(q: &str) -> bool {
    let low = q.to_lowercase();
    ["剧场版", "劇場版", "总集篇", "總集篇", "ova", "oad", "movie", "特别篇", "特別篇", "中配", "粤配"]
        .iter()
        .any(|k| low.contains(k))
}

pub(super) fn special_penalty(cand_title: &str, query: &str) -> i32 {
    if query_wants_special(query) {
        return 0;
    }
    let low = cand_title.to_lowercase();
    let mut pen = 0;
    if ["中配", "粤配", "粵配", "国配", "英語配音", "英语配音"].iter().any(|k| low.contains(k)) {
        pen -= 45;
    }
    if ["剧场版", "劇場版", "总集篇", "總集篇", "ova", "oad", "特别篇", "特別篇", "movie", "先行"]
        .iter()
        .any(|k| low.contains(k))
    {
        pen -= 40;
    }
    pen
}

pub(super) fn decode_xml_entities(raw: &str) -> String {
    raw.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// 解析 Bilibili XML 弹幕（`<d p="time,mode,size,color,...">text</d>`）。
pub fn parse_bili_xml(xml: &str) -> Vec<DanmakuItem> {
    static RE: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r#"(?is)<d\s+[^>]*p="([^"]+)"[^>]*>(.*?)</d>"#).ok());
    let Some(re) = RE.as_ref() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for cap in re.captures_iter(xml) {
        let p = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let body = cap.get(2).map(|m| m.as_str()).unwrap_or("");
        let mut parts = p.split(',');
        let t = parts.next().and_then(|v| v.parse::<f64>().ok()).unwrap_or(-1.0);
        let raw_mode = parts.next().and_then(|v| v.parse::<u8>().ok()).unwrap_or(1);
        let _size = parts.next();
        let color = parts.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0xFFFFFF);
        if !t.is_finite() || t < 0.0 {
            continue;
        }
        let text = decode_xml_entities(body).replace(['\r', '\n'], " ").trim().to_string();
        if text.is_empty() {
            continue;
        }
        let mode = if raw_mode == 4 || raw_mode == 5 { raw_mode } else { 1 };
        out.push(DanmakuItem {
            t: (t * 100.0).round() / 100.0,
            mode,
            color: color & 0xFFFFFF,
            text,
        });
    }
    out
}

/// 解析巴哈姆特动画疯 JSON 弹幕（`time` 单位为 0.1 秒）。
pub fn parse_bahamut_json(v: &Value) -> Vec<DanmakuItem> {
    let arr = v
        .get("data")
        .and_then(|d| d.get("danmu"))
        .and_then(Value::as_array)
        .or_else(|| v.get("danmu").and_then(Value::as_array));
    let Some(list) = arr else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(list.len());
    for it in list {
        let text = it
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .replace(['\r', '\n'], " ")
            .trim()
            .to_string();
        if text.is_empty() {
            continue;
        }
        let t = it.get("time").and_then(Value::as_f64).unwrap_or(-1.0) / 10.0;
        if !t.is_finite() || t < 0.0 {
            continue;
        }
        let pos = it.get("position").and_then(Value::as_i64).unwrap_or(0);
        let mode = match pos {
            1 => 5,
            2 => 4,
            _ => 1,
        };
        let color_s = it.get("color").and_then(Value::as_str).unwrap_or("#FFFFFF");
        let color = u32::from_str_radix(color_s.trim().trim_start_matches('#'), 16).unwrap_or(0xFFFFFF);
        out.push(DanmakuItem {
            t: (t * 100.0).round() / 100.0,
            mode,
            color: color & 0xFFFFFF,
            text,
        });
    }
    out
}

/// 解析 DanDanPlay v2 JSON 弹幕（`comments: [{ p: "t,m,c,u", m: "text" }]`）。
pub fn parse_dandan_json(v: &Value) -> Vec<DanmakuItem> {
    let Some(list) = v.get("comments").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(list.len());
    for it in list {
        let p = it.get("p").and_then(Value::as_str).unwrap_or("");
        let text = it
            .get("m")
            .and_then(Value::as_str)
            .unwrap_or("")
            .replace(['\r', '\n'], " ")
            .trim()
            .to_string();
        if p.is_empty() || text.is_empty() {
            continue;
        }
        let mut parts = p.split(',');
        let t = parts.next().and_then(|x| x.parse::<f64>().ok()).unwrap_or(-1.0);
        let raw_mode = parts.next().and_then(|x| x.parse::<u8>().ok()).unwrap_or(1);
        let color = parts.next().and_then(|x| x.parse::<u32>().ok()).unwrap_or(0xFFFFFF);
        if !t.is_finite() || t < 0.0 {
            continue;
        }
        let mode = if raw_mode == 4 || raw_mode == 5 { raw_mode } else { 1 };
        out.push(DanmakuItem {
            t: (t * 100.0).round() / 100.0,
            mode,
            color: color & 0xFFFFFF,
            text,
        });
    }
    out
}

/// 合并多源弹幕：按时间排序，0.8 秒内同文本去重，封顶 MAX_COMMENTS。
pub fn merge_items(mut items: Vec<DanmakuItem>) -> Vec<Value> {
    items.sort_by(|a, b| a.t.total_cmp(&b.t));
    let mut out = Vec::with_capacity(items.len().min(MAX_COMMENTS));
    let mut seen: HashMap<String, f64> = HashMap::new();
    for it in items {
        if let Some(&prev) = seen.get(&it.text) {
            if it.t - prev < 0.8 {
                continue;
            }
        }
        seen.insert(it.text.clone(), it.t);
        out.push(json!([it.t, it.mode, it.color, it.text]));
        if out.len() >= MAX_COMMENTS {
            break;
        }
    }
    out
}

pub(super) fn inflate_maybe(bytes: &[u8]) -> String {
    if bytes.starts_with(b"<?xml") || bytes.starts_with(b"<i>") || bytes.starts_with(b"\xef\xbb\xbf") {
        return String::from_utf8_lossy(bytes).to_string();
    }
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        let mut dec = flate2::read::GzDecoder::new(bytes);
        let mut s = String::new();
        if dec.read_to_string(&mut s).is_ok() && !s.is_empty() {
            return s;
        }
    }
    let mut raw_dec = flate2::read::DeflateDecoder::new(bytes);
    let mut s = String::new();
    if raw_dec.read_to_string(&mut s).is_ok() && s.contains("<d ") {
        return s;
    }
    let mut zlib_dec = flate2::read::ZlibDecoder::new(bytes);
    s.clear();
    if zlib_dec.read_to_string(&mut s).is_ok() && s.contains("<d ") {
        return s;
    }
    String::from_utf8_lossy(bytes).to_string()
}

pub(super) fn try_local_sidecar(video_path: &str) -> Option<(String, Vec<DanmakuItem>)> {
    if video_path.trim().is_empty() {
        return None;
    }
    let p = Path::new(video_path);
    if !p.is_file() {
        return None;
    }
    let xml = p.with_extension("xml");
    if xml.is_file() {
        if let Ok(bytes) = std::fs::read(&xml) {
            let items = parse_bili_xml(&inflate_maybe(&bytes));
            if !items.is_empty() {
                return Some(("本地 XML".to_string(), items));
            }
        }
    }
    let j = p.with_extension("danmaku.json");
    if j.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&j) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                let mut items = parse_dandan_json(&v);
                if items.is_empty() {
                    items = parse_bahamut_json(&v);
                }
                if !items.is_empty() {
                    return Some(("本地 JSON".to_string(), items));
                }
            }
        }
    }
    None
}

pub(super) fn parse_bgm_items(items: &[Value]) -> Vec<BgmEntry> {
    let mut entries = Vec::with_capacity(items.len());
    for it in items {
        let title = it.get("title").and_then(Value::as_str).unwrap_or("").trim();
        if title.is_empty() {
            continue;
        }
        let mut bili = String::new();
        let mut bili_hk = String::new();
        let mut gamer = String::new();
        if let Some(sites) = it.get("sites").and_then(Value::as_array) {
            for s in sites {
                let sid = s.get("site").and_then(Value::as_str).unwrap_or("");
                let id = s.get("id").and_then(Value::as_str).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                if sid == "bilibili" && bili.is_empty() {
                    bili = id.to_string();
                } else if (sid == "bilibili_hk_mo_tw" || sid == "bilibili_hk_mo") && bili_hk.is_empty() {
                    bili_hk = id.to_string();
                } else if (sid == "gamer" || sid == "gamer_hk") && gamer.is_empty() {
                    gamer = id.to_string();
                }
            }
        }
        let str_vec = |k: &str| -> Vec<String> {
            it.get("titleTranslate")
                .and_then(|m| m.get(k))
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default()
        };
        entries.push(BgmEntry {
            title: title.to_string(),
            zh_hans: str_vec("zh-Hans"),
            zh_hant: str_vec("zh-Hant"),
            bili,
            bili_hk,
            gamer,
            bgm: it
                .get("id")
                .map(|v| {
                    v.as_u64()
                        .map(|n| n.to_string())
                        .or_else(|| v.as_str().map(str::to_string))
                        .unwrap_or_default()
                })
                .unwrap_or_default(),
        });
    }
    entries
}

pub(super) async fn ensure_bgm_index(
    data_dir: &Path,
    proxy_client: &reqwest::Client,
    direct_client: &reqwest::Client,
) -> Vec<BgmEntry> {
    let now = now_secs_f64();
    {
        let g = BGM_INDEX.lock().unwrap_or_else(|e| e.into_inner());
        if !g.entries.is_empty() && now - g.loaded_at < INDEX_TTL_SECS {
            return g.entries.clone();
        }
    }
    let cache_path = data_dir.join("cache").join("bangumi_data_idx_v2.json");
    if let Ok(md) = std::fs::metadata(&cache_path) {
        let fresh = md
            .modified()
            .ok()
            .and_then(|t| t.elapsed().ok())
            .map(|d| d.as_secs_f64() < INDEX_TTL_SECS)
            .unwrap_or(false);
        if fresh {
            if let Ok(raw) = std::fs::read_to_string(&cache_path) {
                if let Ok(entries) = serde_json::from_str::<Vec<BgmEntry>>(&raw) {
                    if !entries.is_empty() {
                        let mut g = BGM_INDEX.lock().unwrap_or_else(|e| e.into_inner());
                        g.loaded_at = now;
                        g.entries = entries.clone();
                        return entries;
                    }
                }
            }
        }
    }
    let urls = [
        "https://cdn.jsdelivr.net/npm/bangumi-data@0.3/dist/data.json",
        "https://unpkg.com/bangumi-data@0.3/dist/data.json",
    ];
    for c in [proxy_client, direct_client] {
        for u in urls {
            let Ok(resp) = c.get(u).send().await else { continue };
            if !resp.status().is_success() {
                continue;
            }
            let Some(doc) = resp_json(resp).await else { continue };
            let Some(items) = doc.get("items").and_then(Value::as_array) else { continue };
            let entries = parse_bgm_items(items);
            if !entries.is_empty() {
                if let Ok(bytes) = serde_json::to_vec(&entries) {
                    let _ = atomic_bytes(&cache_path, &bytes);
                }
                let mut g = BGM_INDEX.lock().unwrap_or_else(|e| e.into_inner());
                g.loaded_at = now;
                g.entries = entries.clone();
                return entries;
            }
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dm01_season_parser_covers_cn_and_roman() {
        assert_eq!(season_of("某番 第六季"), 6);
        assert_eq!(season_of("某番 第十一季"), 11);
        assert_eq!(season_of("某番 Season 6"), 6);
        assert_eq!(season_of("某番 S06"), 6);
        assert_eq!(season_of("某番 Ⅳ"), 4);
        assert_eq!(season_of("某番 III"), 3);
        assert_eq!(season_of("无职转生 第三季"), 3);
        assert_eq!(season_of("Frieren Season 2"), 2);
        assert_eq!(season_of("無職轉生Ⅱ"), 2);
    }

    #[test]
    fn dm02_clean_series_title_strips_qi_and_hui_suffix() {
        assert_eq!(clean_series_title("某番 第14期"), "某番");
        assert_eq!(clean_series_title("某番 第14回"), "某番");
        assert_eq!(clean_series_title("水星领航员 · 第 5 话"), "水星领航员");
        assert_eq!(clean_series_title("某番 第三季"), "某番 第三季");
    }
}

