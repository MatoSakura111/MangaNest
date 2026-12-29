use super::*;

/// 一次批量最多处理多少本（再多应该分批提交，别一个请求撑爆内存）。
pub const MAX_BATCH: usize = 2000;

pub struct Meta {
    path: PathBuf,
}

pub(super) fn is_meta_doc(v: &Value) -> bool {
    v.get("books").map(Value::is_object).unwrap_or(false)
}

/// 软删除墓碑：`deletedAt` 不早于最后编辑时间时，条目视为已删除。
fn meta_entry_tombstoned(m: &Map<String, Value>) -> bool {
    let Some(del) = m.get("deletedAt") else { return false };
    let d = clock::parse_time_ms(del);
    if d <= 0.0 {
        return false;
    }
    let at = m.get("at").map(clock::parse_time_ms).unwrap_or(0.0);
    d >= at
}

impl Meta {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            path: data_dir.join("meta.json"),
        }
    }

    /// 读整份表。坏文件走 `atomic::read_json`：先隔离成 `.corrupt-*` 再交回默认值，
    /// **绝不把坏 JSON 当"没有元数据"**然后被下一次保存覆盖掉。
    pub(super) fn load(&self) -> Value {
        let (doc, issue) = atomic::read_json(&self.path, json!({"books": {}}), is_meta_doc);
        if let Some(i) = issue {
            tracing::error!(file = %i.file, status = %i.status, error = %i.error, "meta.json 有问题");
        }
        if is_meta_doc(&doc) {
            doc
        } else {
            json!({"books": {}})
        }
    }

    pub(super) fn save(&self, doc: &Value) {
        if let Err(e) = atomic::atomic_json(&self.path, doc, Some(1)) {
            tracing::error!(error = %e, "meta.json 写不进去");
        }
    }

    /// 这本书**手填**的字段（没有就是空表）。
    pub fn saved(&self, book_path: &str) -> Map<String, Value> {
        let key = norm_path(book_path);
        if key.is_empty() {
            return Map::new();
        }
        self.load()
            .get("books")
            .and_then(|b| b.get(&key))
            .and_then(Value::as_object)
            .cloned()
            .map(|m| if meta_entry_tombstoned(&m) { Map::new() } else { m })
            .unwrap_or_default()
    }

    /// 单本写入。传空串 = 清掉那一项；全清空 = 整条记录删掉（不留空对象）。
    pub fn put(&self, book_path: &str, fields: &Map<String, Value>) -> Value {
        let key = norm_path(book_path);
        if key.is_empty() {
            return json!({"ok": false, "error": "缺少路径"});
        }
        let mut clean = clean_fields(fields);
        clean.retain(|_, v| !is_empty(v));
        let mut doc = self.load();
        let Some(books) = doc.get_mut("books").and_then(Value::as_object_mut) else {
            // 结构不对时宁可报错，也别把用户的表覆盖成空壳
            return json!({"ok": false, "error": "meta.json 结构不对（books 不是对象）"});
        };
        if clean.is_empty() {
            // 全清空：整条记录删掉，不留空对象（与 put_many 的删除口径一致）。
            books.remove(&key);
        } else {
            clean.insert("at".into(), json!(clock::iso_now_utc_ms()));
            books.insert(key, Value::Object(clean.clone()));
            clean.remove("at");
        }
        self.save(&doc);
        json!({"ok": true, "saved": Value::Object(clean)})
    }

    /// 批量写：**一次加载、一次落盘**。
    ///
    /// 为什么不是循环 `put()`：每本都会把整份 meta.json 重写一遍，
    /// 500 本 = 500 次全量写盘，机械盘上能卡掉几十秒。
    ///
    /// 每项 `{path, meta}`（或 `{path, set}`）：`meta` 里**出现过的键才处理**——
    /// 非空 = 写，空串/空数组 = 清掉，没出现 = 一个字都不动。
    /// `overwrite=false` 时已有手填值会被跳过（"从文件名提取"是猜的，不许盖用户手填）。
    pub fn put_many(&self, items: &[Value], overwrite: bool) -> Value {
        let mut doc = self.load();
        let mut saved = 0usize;
        let mut skipped: Vec<Value> = Vec::new();
        let Some(books) = doc.get_mut("books").and_then(Value::as_object_mut) else {
            return json!({"ok": false, "error": "meta.json 结构不对（books 不是对象）"});
        };

        for row in items.iter().take(MAX_BATCH) {
            let raw_path = row.get("path").and_then(Value::as_str).unwrap_or("");
            let key = norm_path(raw_path);
            if key.is_empty() {
                skipped.push(json!({"path": raw_path, "why": "缺少路径", "code": "no-path"}));
                continue;
            }
            let fields = row
                .get("meta")
                .or_else(|| row.get("set"))
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let patch = clean_fields(&fields);
            let add_tags = row
                .get("addTags")
                .map(clean_tags)
                .unwrap_or_default();
            if patch.is_empty() && add_tags.is_empty() {
                skipped.push(json!({"path": raw_path, "why": "没有要改的字段", "code": "empty"}));
                continue;
            }

            let mut cur = books
                .get(&key)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let mut changed = false;
            let mut blocked: Vec<String> = Vec::new();
            for (k, v) in &patch {
                if is_empty(v) {
                    if cur.remove(k).is_some() {
                        changed = true;
                    }
                    continue;
                }
                let has_manual = cur.get(k).map(|x| !is_empty(x)).unwrap_or(false);
                if has_manual && !overwrite {
                    blocked.push(k.clone());
                    continue;
                }
                if cur.get(k) != Some(v) {
                    cur.insert(k.clone(), v.clone());
                    changed = true;
                }
            }
            if !add_tags.is_empty() {
                let mut merged: Vec<String> = cur
                    .get("tags")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                for t in add_tags {
                    if !merged.contains(&t) {
                        merged.push(t);
                        changed = true;
                    }
                }
                merged.truncate(30);
                cur.insert("tags".into(), json!(merged));
            }

            if changed {
                cur.insert("at".into(), json!(clock::iso_now_utc_ms()));
                let keep = ["author", "tags", "summary"]
                    .iter()
                    .any(|k| cur.get(*k).map(|v| !is_empty(v)).unwrap_or(false));
                if keep {
                    books.insert(key, Value::Object(cur));
                } else {
                    books.remove(&key);
                }
                saved += 1;
            } else {
                let why = if blocked.is_empty() {
                    "没有变化".to_string()
                } else {
                    format!("已手填，未覆盖：{}", blocked.join("/"))
                };
                let code = if blocked.is_empty() { "same" } else { "blocked" };
                skipped.push(json!({"path": raw_path, "why": why, "code": code}));
            }
        }

        if saved > 0 {
            self.save(&doc);
        }
        let details = skipped.iter().take(20).cloned().collect::<Vec<_>>();
        json!({
            "ok": true, "saved": saved, "skipped": skipped.len(),
            "total": items.len().min(MAX_BATCH), "details": details,
        })
    }

    /// 这批书"从文件名能猜出什么作者"（**只读**，不开压缩包）。
    pub fn name_plan(&self, paths: &[String]) -> Vec<Value> {
        let doc = self.load();
        let books = doc.get("books").and_then(Value::as_object);
        let mut rows = Vec::new();
        for raw in paths.iter().take(MAX_BATCH) {
            if raw.trim().is_empty() {
                continue;
            }
            let title = display_title(raw);
            let guess = from_name(&title);
            let key = norm_path(raw);
            let current = books
                .and_then(|b| b.get(&key))
                .and_then(|r| r.get("author"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            rows.push(json!({
                "path": raw,
                "title": guess.get("title").and_then(Value::as_str).unwrap_or(&title),
                "author": guess.get("author").and_then(Value::as_str).unwrap_or(""),
                "current": current,
                "blocked": !current.is_empty(),
            }));
        }
        rows
    }
}

/// 一本书的最终元数据：手填 > ComicInfo > 文件名。
pub fn of(meta: &Meta, book_path: &str) -> Value {
    let saved = meta.saved(book_path);
    // 分话书的 path 是 `<zip>#<子目录>`：ComicInfo 要读真 zip，书名用子目录名
    let (real, title) = match book_path.split_once('#') {
        Some((f, sub)) => (f.to_string(), sub.to_string()),
        None => (book_path.to_string(), display_title(book_path)),
    };
    let auto = read_comicinfo(&real);
    let guess = from_name(&title);

    let mut out = Map::new();
    for k in ["author", "tags", "summary"] {
        if let Some(v) = saved.get(k).filter(|v| !is_empty(v)) {
            out.insert(k.to_string(), v.clone());
        }
    }
    for k in ["author", "tags", "summary", "series", "number"] {
        if !out.contains_key(k) {
            if let Some(v) = auto.get(k).filter(|v| !is_empty(v)) {
                out.insert(k.to_string(), v.clone());
            }
        }
    }
    if !out.contains_key("author") {
        if let Some(v) = guess.get("author").filter(|v| !is_empty(v)) {
            out.insert("author".into(), v.clone());
        }
    }
    let source = if !saved.is_empty() {
        "manual"
    } else if !auto.is_empty() {
        "comicinfo"
    } else if guess.get("author").map(|v| !is_empty(v)).unwrap_or(false) {
        "filename"
    } else {
        ""
    };
    json!({"meta": Value::Object(out), "source": source, "saved": Value::Object(saved)})
}

/// 卡片/详情页显示的"书名"：`<zip>#<子目录>` 取子目录，否则取路径最后一段。
pub(super) fn display_title(book_path: &str) -> String {
    let tail = book_path.rsplit('#').next().unwrap_or(book_path);
    tail.rsplit(['\\', '/'])
        .next()
        .unwrap_or(tail)
        .to_string()
}

/// 只保留**真的传进来**的键；空值原样保留，让调用方决定"清掉"还是"别动"。
pub(super) fn clean_fields(fields: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(v) = fields.get("author") {
        out.insert("author".into(), json!(trunc(&as_text(v), 200)));
    }
    if let Some(v) = fields.get("summary") {
        out.insert("summary".into(), json!(trunc(&as_text(v), 4000)));
    }
    if let Some(v) = fields.get("tags") {
        out.insert("tags".into(), json!(clean_tags(v)));
    }
    out
}

pub(super) fn as_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

pub(super) fn trunc(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// 标签统一口径：字符串按中英文逗号/分号/空白拆，去空，最多 30 个。
pub(super) fn clean_tags(v: &Value) -> Vec<String> {
    let raw: Vec<String> = match v {
        Value::String(s) => split_tags(s),
        Value::Array(a) => a.iter().map(as_text).collect(),
        _ => Vec::new(),
    };
    raw.into_iter()
        .map(|t| trunc(t.trim(), 40))
        .filter(|t| !t.is_empty())
        .take(30)
        .collect()
}

pub(super) fn split_tags(s: &str) -> Vec<String> {
    s.split(|c: char| matches!(c, ',' | '，' | ';' | '；') || c.is_whitespace())
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
        .collect()
}

pub(super) fn is_empty(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    }
}

/// 从书名/文件名里挑作者：**只认开头的方括号**，别的一律不猜。
pub(super) fn from_name(title: &str) -> Map<String, Value> {
    static RE: Lazy<Option<Regex>> = Lazy::new(|| {
        Regex::new(r"^[\[【]([^\]】]{1,40})[\]】]\s*(.+)$").ok()
    });
    let mut out = Map::new();
    let s = title.trim();
    let Some(cap) = RE.as_ref().and_then(|re| re.captures(s)) else {
        return out;
    };
    let who = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("");
    let rest = cap.get(2).map(|m| m.as_str().trim()).unwrap_or("");
    if who.is_empty() || who.chars().all(|c| c.is_ascii_digit()) {
        return out; // 纯数字不算作者
    }
    out.insert("author".into(), json!(trunc(who, 80)));
    out.insert("source".into(), json!("filename"));
    out.insert("title".into(), json!(trunc(rest, 200)));
    out
}

/// 读 zip 里的 `ComicInfo.xml`。没有 / 读不出来就回空 —— 不猜。
pub(super) fn read_comicinfo(path: &str) -> Map<String, Value> {
    let mut out = Map::new();
    let p = Path::new(path);
    if !p.is_file() {
        return out;
    }
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext != "zip" && ext != "cbz" {
        return out; // ComicInfo 只在 zip 里（与现版 media.arch_kind == zip 同一口径）
    }
    let Ok(f) = std::fs::File::open(p) else {
        return out;
    };
    let Ok(mut zf) = zip::ZipArchive::new(f) else {
        return out;
    };
    let mut hit: Option<String> = None;
    for name in zf.file_names() {
        let base = name.rsplit('/').next().unwrap_or(name);
        if base.eq_ignore_ascii_case("comicinfo.xml") {
            hit = Some(name.to_string());
            break;
        }
    }
    let Some(name) = hit else {
        return out;
    };
    let mut raw = String::new();
    {
        use std::io::Read;
        let Ok(mut entry) = zf.by_name(&name) else {
            return out;
        };
        if entry.read_to_string(&mut raw).is_err() {
            return out; // 不是 UTF-8：宁可不认，也别把乱码当简介
        }
    }
    let tags = parse_xml_fields(&raw);
    let text = |k: &str| tags.get(k).cloned().unwrap_or_default();

    let writer = if !text("Writer").is_empty() {
        text("Writer")
    } else {
        text("Penciller")
    };
    if !writer.is_empty() {
        out.insert("author".into(), json!(trunc(&writer, 200)));
    }
    let mut tag_list: Vec<String> = Vec::new();
    for k in ["Genre", "Tags"] {
        let v = text(k);
        if !v.is_empty() {
            tag_list.extend(split_tags(&v));
        }
    }
    if !tag_list.is_empty() {
        tag_list.truncate(30);
        out.insert("tags".into(), json!(tag_list));
    }
    let summary = text("Summary");
    if !summary.is_empty() {
        out.insert("summary".into(), json!(trunc(&summary, 4000)));
    }
    let series = text("Series");
    if !series.is_empty() {
        out.insert("series".into(), json!(trunc(&series, 120)));
        let num = text("Number");
        if !num.is_empty() {
            out.insert("number".into(), json!(trunc(&num, 40)));
        }
    }
    if !out.is_empty() {
        out.insert("source".into(), json!("comicinfo"));
    }
    out
}

/// ComicInfo.xml → `{标签名: 文本}`（第一个出现的为准，内部标签剥掉、实体还原）。
///
/// 不引 XML 库：ComicInfo 是扁平结构，正则足够；真要嵌套也只能拿到内层文本，
/// 那也比引一个 XML 解析器（+ 一整条依赖链）划算。
pub(super) fn parse_xml_fields(xml: &str) -> HashMap<String, String> {
    // ⚠ 每个字段一条正则，**不能**用"任意标签名 + 任意闭合标签"的通用式：
    //   那样 `<ComicInfo><Writer>x</Writer>` 会被当成 `ComicInfo` 的内容，
    //   Writer 就再也抓不到了（Rust 的 regex 没有反向引用）。
    const FIELDS: &[&str] = &[
        "Writer", "Penciller", "Genre", "Tags", "Summary", "Series", "Number",
    ];
    static RES: Lazy<Vec<(&'static str, Option<Regex>)>> = Lazy::new(|| {
        FIELDS
            .iter()
            .map(|f| {
                (
                    *f,
                    Regex::new(&format!(r"(?is)<\s*{f}\b[^>]*>(.*?)<\s*/\s*{f}\s*>")).ok(),
                )
            })
            .collect()
    });
    let mut out = HashMap::new();
    for (name, re) in RES.iter() {
        let Some(re) = re else { continue };
        let Some(cap) = re.captures(xml) else { continue };
        let inner = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let text = strip_tags(inner);
        if !text.is_empty() {
            out.insert((*name).to_string(), text);
        }
    }
    out
}

pub(super) fn strip_tags(s: &str) -> String {
    static RE: Lazy<Option<Regex>> = Lazy::new(|| Regex::new(r"(?s)<[^>]*>").ok());
    let plain = RE
        .as_ref()
        .map(|re| re.replace_all(s, " "))
        .map(|c| c.to_string())
        .unwrap_or_else(|| s.to_string());
    unescape(&plain)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) fn unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod pkg20_tests {
    use super::*;

    #[test]
    fn bookmeta_at_is_utc_with_z() {
        let dir = std::env::temp_dir().join(format!("mh-meta-pkg20-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let meta = Meta::new(&dir);
        let mut fields = Map::new();
        fields.insert("author".into(), json!("tester"));
        let r = meta.put("D:/tmp/book.cbz", &fields);
        assert_eq!(r["ok"], json!(true), "{r}");
        let raw = std::fs::read(dir.join("meta.json")).unwrap();
        let doc: Value = serde_json::from_slice(&raw).unwrap();
        let at = doc["books"]
            .as_object()
            .and_then(|m| m.values().next())
            .and_then(|v| v.get("at"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        assert!(at.ends_with('Z'), "at={at}");
        let parsed = clock::parse_time_ms(&json!(&at));
        let now_ms = clock::now_secs() as f64 * 1000.0;
        assert!((parsed - now_ms).abs() < 2000.0, "parsed={parsed} now={now_ms}");

        let empty = Map::new();
        let del = meta.put("D:/tmp/book.cbz", &empty);
        assert_eq!(del["ok"], json!(true), "{del}");
        assert!(meta.saved("D:/tmp/book.cbz").is_empty(), "墓碑条目不得当活元数据返回");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
