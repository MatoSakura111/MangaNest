use super::*;

/// 结果缓存：120 秒（现版 `_RES_TTL`）。
pub(super) const RES_TTL: Duration = Duration::from_secs(120);

/// 部分结果（有源超预算）只缓存 20 秒：先让人看到，别让「缺一源」顶两分钟。
pub(super) const RES_PARTIAL_TTL: Duration = Duration::from_secs(20);

/// 一次资源搜索的总预算。五个源并发跑，任何一个超过这个时间就先交已有结果；
/// 绝不再等 dmhy / nyaa 这种被墙源把整页拖 15 秒。
pub(super) const RES_BUDGET: Duration = Duration::from_secs(3);

/// 首次 RSS 请求不等自动代理探测：先从直连拿 acgnx / comicat 的结果，
/// 探测在后台跑，下一次搜索再用探到的代理。避免第一条资源搜索被 6 秒代理探测
/// 直接顶掉预算（`proxy::PROBE_TIMEOUT`）。
pub(super) static PROXY_WARM: AtomicBool = AtomicBool::new(false);

/// 缓存最多留几条（只是别让它无限长）。
pub(super) const RES_MAX: usize = 24;

/// UA 照现版（有几个源按 UA 分流）。
pub(super) const UA: &str = "MangaNest/0.1.0 (local anime library)";

pub(super) struct Cache {
    pub(super) map: HashMap<(String, usize), (Instant, Duration, Value)>,
}

pub(super) fn cache() -> &'static Mutex<Cache> {
    static C: std::sync::OnceLock<Mutex<Cache>> = std::sync::OnceLock::new();
    C.get_or_init(|| {
        Mutex::new(Cache {
            map: HashMap::new(),
        })
    })
}

pub(super) fn cache_get(q: &str, limit: usize) -> Option<Value> {
    let g = cache().lock().ok()?;
    let (at, ttl, doc) = g.map.get(&(q.to_string(), limit))?;
    if at.elapsed() < *ttl {
        Some(doc.clone())
    } else {
        None
    }
}

/// 扔掉某个关键词的缓存。补齐没找到资源时用：用户过一会儿再点，要的是
/// **新的一趟**，不是两分钟前那份「没有」（字幕组刚发的种子就靠这个进来）。
pub(crate) fn cache_drop(q: &str) {
    let Ok(mut g) = cache().lock() else { return };
    g.map.retain(|(k, _), _| k != q);
}

pub(super) fn cache_put(q: &str, limit: usize, doc: &Value, ttl: Duration) {
    let Ok(mut g) = cache().lock() else { return };
    g.map.insert(
        (q.to_string(), limit),
        (Instant::now(), ttl, doc.clone()),
    );
    if g.map.len() > RES_MAX {
        // 最旧的几条先扔
        let mut keys: Vec<((String, usize), Instant)> =
            g.map.iter().map(|(k, v)| (k.clone(), v.0)).collect();
        keys.sort_by_key(|(_, at)| *at);
        for (k, _) in keys.into_iter().take(g.map.len() - RES_MAX / 2) {
            g.map.remove(&k);
        }
    }
}

/// 一个 `<item>` 里抽出来的东西：局部标签名 → 文本，外加 `@url` / `@length`。
///
/// ⚠ 三条都是踩过的：
/// 1. **命名空间只取 localname**：nyaa 是 `nyaa:`，mikan 是它自己的，
///    写死任何一边另一边就全空。
/// 2. **用 `setdefault` 语义**（先到的赢）：mikan 的 `<torrent>` 里还有一个 `<link>`，
///    先到的（item 自己的详情页）才是我们要的。
/// 3. **`&amp;` 要还原**：ACG.RIP / 漫猫 的 CDATA 里原样躺着 HTML 实体，
///    不解就成了番名里的乱码，字幕组也永远认不出。
pub fn rss_items(xml: &str) -> Vec<Map<String, Value>> {
    let mut out = Vec::new();
    for block in split_items(xml) {
        let mut d = Map::new();
        collect_tags(&block, &mut d);
        out.push(d);
    }
    out
}

/// 大小写不敏感地找 `needle`（只折叠 ASCII），返回**原串**里的字节下标。
///
/// ⚠ 不能 `to_lowercase()` 之后再 `find` —— 个别 Unicode 字符（如 `İ`）
/// 小写后字节数会变，下标就整体错位，切片会切在字符中间直接 panic。
/// RSS 里 CJK 满地都是，这条路必须走字节级比较。
pub(super) fn find_ci(hay: &str, needle: &str) -> Option<usize> {
    let h = hay.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    (0..=h.len() - n.len()).find(|&i| {
        h[i..i + n.len()]
            .iter()
            .zip(n)
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
    })
}

/// 把 `<item>…</item>` 切成若干块（大小写不敏感，容忍属性）。
pub(super) fn split_items(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(i) = find_ci(&xml[from..], "<item") {
        let start = from + i;
        // 跳过 `<item` 自己的属性到 `>`
        let Some(gt) = xml[start..].find('>') else {
            break;
        };
        let body_start = start + gt + 1;
        let Some(close) = find_ci(&xml[body_start..], "</item>") else {
            break;
        };
        out.push(xml[body_start..body_start + close].to_string());
        from = body_start + close + "</item>".len();
    }
    out
}

/// 跳过 `<` 开头的一整块声明：注释 / CDATA / DOCTYPE / 处理指令。
///
/// ⚠ 必须整块吃掉。CDATA 里可能是**整段 HTML**（dmhy 的 description 就是），
/// 里面全是"裸"的 `<img>` / `<p>`；不整块吃掉，外层循环就会把每个裸标签
/// 当成真标签再扫一遍，把后面的 `<enclosure>` 卷进错误的位置。
pub(super) fn skip_decl(block: &str, p: usize) -> usize {
    let rest = &block[p..];
    for (open, close) in [("<!--", "-->"), ("<![CDATA[", "]]>")] {
        if rest.starts_with(open) {
            return match rest[open.len()..].find(close) {
                Some(j) => p + open.len() + j + close.len(),
                None => block.len(),
            };
        }
    }
    // `<!DOCTYPE ...>` / `<?xml ... ?>` 之类：吃掉到第一个 `>`
    match rest.find('>') {
        Some(j) => p + j + 1,
        None => block.len(),
    }
}

/// 抽块里所有元素：文本进 `tag`，`url` / `length` 属性进 `@url` / `@length`。
pub(super) fn collect_tags(block: &str, d: &mut Map<String, Value>) {
    collect_tags_at(block, d, 0);
}

/// 递归深度上限。RSS 最多套两三层，给到 8 是防畸形输入把栈打穿。
pub(super) const MAX_DEPTH: u32 = 8;

pub(super) fn collect_tags_at(block: &str, d: &mut Map<String, Value>, depth: u32) {
    let mut i = 0usize;
    while i < block.len() {
        let Some(lt) = block[i..].find('<') else {
            break;
        };
        let p = i + lt;
        let rest = &block[p + 1..];
        // 注释 / CDATA / DOCTYPE：整块跳过（里面的 `<` 不是标签）
        if rest.starts_with('!') {
            i = skip_decl(block, p);
            continue;
        }
        // 闭合标签 / 处理指令：跳过这个 `<`
        if rest.starts_with('/') || rest.starts_with('?') {
            i = p + 1;
            continue;
        }
        let Some(gt_rel) = rest.find('>') else { break };
        let head = &rest[..gt_rel];
        let after = p + 1 + gt_rel + 1;
        // 标签名（到空白或 `/` 为止）
        let name_end = head
            .find(|c: char| c.is_whitespace() || c == '/')
            .unwrap_or(head.len());
        let raw_name = &head[..name_end];
        if raw_name.is_empty() {
            i = after;
            continue;
        }
        let local = raw_name.rsplit(':').next().unwrap_or(raw_name).to_string();

        // ⚠ 属性**无条件**解析，不能放在"找不到闭合标签"的兜底分支里。
        // dmhy 的真实写法是 `<enclosure url="magnet:…" length="1" … ></enclosure>`
        // —— 有闭合标签、内容是空。以前一找到闭合标签就走文本分支然后 continue，
        // 属性永远轮不到解析，dmhy 于是稳定返回 0 条且不报错。
        // 属性里只要 url / length（RSS 的 enclosure）。
        for (k, v) in parse_attrs(head) {
            let lk = k.rsplit(':').next().unwrap_or(&k).to_ascii_lowercase();
            if lk == "url" || lk == "length" {
                d.entry(format!("@{lk}"))
                    .or_insert_with(|| json!(unescape(&v)));
            }
        }

        // 自闭合（`/>`）→ 没有文本，属性已取完
        if head.trim_end().ends_with('/') {
            i = after;
            continue;
        }
        // 有闭合标签就取文本；没有（老式 `<x … >` 不闭合）就当空元素，
        // 属性上面已经拿到了 —— 这正是 dmhy 那种写法能活下来的原因。
        let close_at = find_ci(&block[after..], &format!("</{raw_name}"))
            .or_else(|| find_ci(&block[after..], &format!("</{local}")));
        match close_at {
            Some(ca) => {
                let raw = &block[after..after + ca];
                let (text, child_at) = split_text_children(raw);
                let text = text.trim();
                if !text.is_empty() {
                    d.entry(local).or_insert_with(|| json!(unescape(text)));
                }
                // ⚠ 子元素要继续往下收：mikan 的 `<torrent>` 里还套着
                // `<pubDate>` / `<contentLength>`，不递归就永远拿不到日期，
                // 界面上 mikan 那一片全是空日期。现版靠 ElementTree 的 iter()
                // 自动兜住，手写解析必须显式递归。
                if depth < MAX_DEPTH && child_at < raw.len() {
                    collect_tags_at(&raw[child_at..], d, depth + 1);
                }
                // 跳到**真正的闭合标签之后**（`</description>` 不该被当成空标签再解一次）
                i = match block[after + ca..].find('>') {
                    Some(x) => after + ca + x + 1,
                    None => block.len(),
                };
            }
            None => i = after,
        }
    }
}

/// 元素内部内容按 ElementTree 的口径拆成 `(文本, 子元素起点)`。
///
/// 规则：
/// - **CDATA 算文本**：dmhy 的 description 整段 HTML 都在 CDATA 里，
///   它必须是"文本"，不能当成子元素 —— 否则 acgnx 的 `| 1.1GB |` 就没了；
/// - **遇到真子元素就停**：`<torrent><link>…</link><pubDate>…</pubDate></torrent>`
///   的文本部分是空，子元素要交给调用方递归。
pub(super) fn split_text_children(raw: &str) -> (String, usize) {
    let mut text = String::new();
    let mut i = 0usize;
    while i < raw.len() {
        let rest = &raw[i..];
        if let Some(body) = rest.strip_prefix("<![CDATA[") {
            match body.find("]]>") {
                Some(j) => {
                    text.push_str(&body[..j]);
                    i += "<![CDATA[".len() + j + 3;
                }
                None => {
                    text.push_str(body);
                    i = raw.len();
                }
            }
            continue;
        }
        if rest.starts_with('<') {
            break;
        }
        match rest.find('<') {
            Some(j) => {
                text.push_str(&rest[..j]);
                i += j;
            }
            None => {
                text.push_str(rest);
                i = raw.len();
            }
        }
    }
    (text, i)
}

/// 标签属性 → `(名, 值)`。双引号、单引号、无引号三种都认。
pub(super) fn parse_attrs(head: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let chars: Vec<char> = head.chars().collect();
    let mut i = 0usize;
    // 跳过标签名本身
    while i < chars.len() && !chars[i].is_whitespace() {
        i += 1;
    }
    while i < chars.len() {
        // 跳到属性名开头
        while i < chars.len() && (chars[i].is_whitespace() || chars[i] == '/') {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let name_start = i;
        while i < chars.len() && !chars[i].is_whitespace() && chars[i] != '=' {
            i += 1;
        }
        let name: String = chars[name_start..i].iter().collect();
        // 找 `=`
        while i < chars.len() && chars[i] != '=' {
            // 属性之间没 `=` 就说明这个"名"其实是标志位，跳过
            if chars[i].is_whitespace() {
                break;
            }
            i += 1;
        }
        if i >= chars.len() || chars[i] != '=' {
            continue;
        }
        i += 1; // 吃掉 '='
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let mut val = String::new();
        if chars[i] == '"' || chars[i] == '\'' {
            let q = chars[i];
            i += 1;
            while i < chars.len() && chars[i] != q {
                val.push(chars[i]);
                i += 1;
            }
            if i < chars.len() {
                i += 1; // 吃掉闭合引号
            }
        } else {
            // 无引号
            while i < chars.len() && !chars[i].is_whitespace() {
                val.push(chars[i]);
                i += 1;
            }
        }
        if !name.is_empty() {
            out.push((name, val));
        }
    }
    out
}

/// HTML 实体还原（RSS 里成堆出现）。
pub fn unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let Some(semi) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        if semi > 10 {
            // 不是实体，原样吐出去
            out.push('&');
            rest = &tail[1..];
            continue;
        }
        let ent = &tail[1..semi];
        let rep = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            _ => {
                // &#123; / &#x1F600;
                if let Some(num) = ent.strip_prefix('#') {
                    let code = if let Some(hex) =
                        num.strip_prefix('x').or_else(|| num.strip_prefix('X'))
                    {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        num.parse::<u32>().ok()
                    };
                    code.and_then(char::from_u32)
                } else {
                    None
                }
            }
        };
        match rep {
            Some(c) => out.push(c),
            None => out.push_str(&tail[..=semi]),
        }
        rest = &tail[semi + 1..];
    }
    out.push_str(rest);
    out
}

/// `'18.9 GiB'` / `'647.6MB'` → 字节数。认不出回 0（前端显示"—"）。
pub fn size_bytes(s: &str) -> u64 {
    let t = s.trim();
    if t.is_empty() {
        return 0;
    }
    let num_len = t
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(t.len());
    let (num, unit) = t.split_at(num_len);
    let Ok(v) = num.trim().parse::<f64>() else {
        return 0;
    };
    let mult: f64 = match unit.trim().to_uppercase().as_str() {
        "B" | "" => 1.0,
        "KB" | "KIB" => 1024.0,
        "MB" | "MIB" => 1024.0 * 1024.0,
        "GB" | "GIB" => 1024.0 * 1024.0 * 1024.0,
        "TB" | "TIB" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => 1.0,
    };
    (v * mult) as u64
}

/// 磁力 → 40 位十六进制 infoHash。
///
/// ⚠ **动漫花园的 btih 是 base32**（32 个大写字母）。qB 要 hex，
/// 直接拿 base32 当 hash 会加种失败，而且看起来像"源里没这条资源"，很难查。
pub fn btih_hex(mag: &str) -> String {
    let lower = mag.to_lowercase();
    let Some(i) = lower.find("btih:") else {
        return String::new();
    };
    let rest = &mag[i + 5..];
    // hex 形态：40 位十六进制
    let hex: String = rest.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
    if hex.len() == 40 {
        return hex.to_lowercase();
    }
    // base32 形态：32 个 [A-Z2-7]
    let b32: String = rest
        .chars()
        .take_while(|c| c.is_ascii_uppercase() || ('2'..='7').contains(c))
        .collect();
    if b32.len() == 32 {
        if let Some(raw) = base32_decode(&b32) {
            if raw.len() == 20 {
                return raw.iter().map(|b| format!("{b:02x}")).collect();
            }
        }
    }
    String::new()
}

/// RFC 4648 base32（无填充）。返回 20 字节原始 infoHash。
pub(super) fn base32_decode(s: &str) -> Option<Vec<u8>> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut bits = 0u32;
    let mut nbits = 0u32;
    let mut out = Vec::new();
    for ch in s.bytes() {
        let v = ALPHABET.iter().position(|x| *x == ch)? as u32;
        bits = (bits << 5) | v;
        nbits += 5;
        while nbits >= 8 {
            nbits -= 8;
            out.push(((bits >> nbits) & 0xFF) as u8);
        }
    }
    Some(out)
}

/// 标题开头的 `【XX字幕组】` / `[XX]` → 组名（只取第一个括号）。
pub fn group_of(title: &str) -> String {
    let t = title.trim_start();
    let mut it = t.chars();
    let Some(first) = it.next() else {
        return String::new();
    };
    let close = match first {
        '【' => '】',
        '[' => ']',
        _ => return String::new(),
    };
    let rest: String = it.collect();
    match rest.find(close) {
        Some(i) => rest[..i].trim().to_string(),
        None => String::new(),
    }
}

pub(super) fn magnet_of(ih: &str, title: &str) -> String {
    if ih.is_empty() {
        return String::new();
    }
    let mut out = format!("magnet:?xt=urn:btih:{ih}&dn={}", pct(title));
    // 带上公共 tracker：源站给的磁力很多是"裸的"（只有一个 btih），
    // 复制到别的客户端也能直接连上；本机引擎另有会话级 tracker 兜底。
    for t in crate::btdl::TRACKERS {
        out.push_str("&tr=");
        out.push_str(&pct_url(t));
    }
    out
}

/// 把 magnet 里的 btih 就地换成 hex（base32 → hex），**dn / tr 全保留**。
///
/// 为什么要换：动漫花园的 btih 是 32 位 base32，qB 加种只认 40 位 hex。
/// 不换的话，磁力在别的源里能用、在 dmhy 这条上就加种失败，
/// 看起来像"这个源没资源"，很难查。
pub(super) fn magnet_hex_btih(mag: &str) -> String {
    let hex = btih_hex(mag);
    if hex.is_empty() {
        return mag.to_string();
    }
    let Some(i) = find_ci(mag, "btih:") else {
        return mag.to_string();
    };
    let start = i + "btih:".len();
    // base32 和 hex 都是 ASCII 字母数字，按字节吃就行
    let n = mag[start..]
        .bytes()
        .take_while(u8::is_ascii_alphanumeric)
        .count();
    format!("{}{}{}", &mag[..start], hex, &mag[start + n..])
}

pub(super) fn pct(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

