use super::*;

/// 允许跨电脑同步的便携配置键；本机路径/盘符/密钥绝对不进此表。
pub const SNAPSHOT_CONFIG_KEYS: &[&str] = &[
    "look",
    "startTab",
    "readingPref",
    "archiveMode",
    "libView",
    "thumbSize",
    "windowShell",
    "pdBarAlpha",
    "pdBarTone",
    "animeQuarters",
    "animeOnsrcSource",
    "animeOnsrcOrder",
    "animeOnsrcDisabled",
    "animeOnsrcEnabled",
    "animeOnsrcSources",
    "animeOnsrcSubscription",
    "animeOnsrcBaseGirigiri",
    "animeOnsrcBaseAki",
    "animeOnsrcBaseAnime7",
    "animeOnsrcBaseMx",
    "animeOnsrcBase",
    "animeBlocked",
    "hiddenBooks",
    "libSets",
    "channelRules",
    "webdavMounts",
];

pub(super) const MAX_SNAPSHOT_BYTES: usize = 1_900_000;

#[derive(Debug, Default)]
pub struct ApplyReport {
    pub config_keys: usize,
    pub progress_count: usize,
    pub anime_count: usize,
    pub book_count: usize,
    pub changed_domains: Vec<&'static str>,
}

pub(super) fn read_json_opt(path: &Path) -> Option<Value> {
    let raw = std::fs::read(path).ok()?;
    serde_json::from_slice(&raw).ok()
}

pub(crate) fn ts_of(v: &Value) -> f64 {
    if v.is_number() || v.is_string() {
        return mh_core::clock::parse_time_ms(v);
    }
    if let Some(o) = v.as_object() {
        return live_ts_of(v).max(
            o.get("deletedAt")
                .map(mh_core::clock::parse_time_ms)
                .unwrap_or(0.0),
        );
    }
    0.0
}

/// 条目活时间（不含 `deletedAt`）：取 ts/updatedAt/deleted_at/at 的最大值。
pub(super) fn live_ts_of(v: &Value) -> f64 {
    let Some(o) = v.as_object() else { return 0.0 };
    let mut best = 0.0f64;
    for k in ["ts", "updatedAt", "deleted_at", "at"] {
        if let Some(val) = o.get(k) {
            let t = mh_core::clock::parse_time_ms(val);
            if t > best {
                best = t;
            }
        }
    }
    best
}

/// 软删除墓碑 `{deletedAt}`：`deletedAt >= max(updatedAt, ts, at)` 时判死。
pub(super) fn is_soft_deleted(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    let Some(del) = o.get("deletedAt") else { return false };
    let d = mh_core::clock::parse_time_ms(del);
    d > 0.0 && d >= live_ts_of(v)
}

/// 时间值归一写规范 UTC `...mmmZ`（旧本地墙钟/无毫秒 ISO 仅读兼容）。
pub(super) fn norm_time_val(v: &Value) -> Value {
    if let Some(txt) = v.as_str() {
        let ms = mh_core::clock::parse_time_ms(&json!(txt));
        if ms > 0.0 {
            return json!(mh_core::clock::iso_utc_ms(ms.round() as u64));
        }
    }
    v.clone()
}

pub(super) fn norm_entry_at(v: &Value) -> Value {
    let Some(o) = v.as_object() else { return v.clone() };
    let Some(at) = o.get("at") else { return v.clone() };
    if !at.is_string() {
        return v.clone();
    }
    let mut m = o.clone();
    m.insert("at".into(), norm_time_val(at));
    Value::Object(m)
}

/// 与键插入顺序无关的规范化序列化：用作同时间戳时的确定性平局裁决。
pub(super) fn canon_val(v: &Value) -> String {
    fn write(v: &Value, out: &mut String) {
        match v {
            Value::Object(m) => {
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort();
                out.push('{');
                for (i, k) in keys.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    out.push_str(&serde_json::to_string(k).unwrap_or_default());
                    out.push(':');
                    write(&m[*k], out);
                }
                out.push('}');
            }
            Value::Array(a) => {
                out.push('[');
                for (i, x) in a.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    write(x, out);
                }
                out.push(']');
            }
            Value::Number(n) => {
                let f = n.as_f64().unwrap_or(0.0);
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    out.push_str(&format!("{}", f as i64));
                } else {
                    out.push_str(&serde_json::to_string(n).unwrap_or_default());
                }
            }
            other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
        }
    }
    let mut s = String::new();
    write(v, &mut s);
    s
}

pub(super) fn time_later(a: &Value, b: &Value) -> bool {
    let ta = ts_of(a);
    let tb = ts_of(b);
    if ta != tb {
        return ta > tb;
    }
    canon_val(a) > canon_val(b)
}

pub(super) fn is_ep_done(pos: f64, dur: f64, done: bool) -> bool {
    // 统一 PL-12 完播阈值：短片同样可判完，pi 0/负值/非有限时长不误判。
    crate::anime_service::is_ep_done(pos, dur, done)
}

/// 生成相对路径键（剥掉盘符与根目录前缀），便于跨盘符匹配同一本漫画。
pub(super) fn book_rel_key(path: &str, roots: &[String], cloud_id: &str, title: &str) -> String {
    if !cloud_id.trim().is_empty() {
        return format!("cloud:{}", cloud_id.trim());
    }
    let np = norm_path(path);
    for r in roots {
        let nr = norm_path(r);
        if nr.is_empty() {
            continue;
        }
        let prefix = if nr.ends_with('/') {
            nr
        } else {
            format!("{nr}/")
        };
        if let Some(rest) = np.strip_prefix(&prefix) {
            if !rest.is_empty() {
                return format!("rel:{rest}");
            }
        }
    }
    let t = title.trim().to_lowercase();
    if !t.is_empty() {
        format!("title:{t}")
    } else {
        String::new()
    }
}

pub(super) fn manga_rel_lookup(state: &AppState, cfg: &Map<String, Value>) -> HashMap<String, (String, String)> {
    let mut map = HashMap::new();
    let roots = mh_core::library::scan_roots(cfg);
    for r in &roots {
        if let Some(snap) = state.library.cached(Path::new(r)) {
            for b in snap.books.iter() {
                let bid = b.id.to_string();
                let rel = book_rel_key(&b.path, &roots, "", &b.title);
                if !rel.is_empty() {
                    map.insert(bid, (rel, b.title.clone()));
                }
            }
        }
    }
    for rec in state.index.all() {
        let path = s(rec.get("path"));
        if path.is_empty() {
            continue;
        }
        let bid = book_id_str(&path);
        let title = s(rec.get("title"));
        let cid = s(rec.get("cloudId"));
        let rel = book_rel_key(&path, &roots, &cid, &title);
        if !rel.is_empty() {
            map.entry(bid).or_insert((rel, title));
        }
    }
    map
}

pub(super) fn extract_bgm_id(text: &str) -> String {
    let lower = text.to_lowercase();
    if let Some(pos) = lower.find("[bgm-") {
        let rest = &lower[pos + 5..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            return digits;
        }
    }
    String::new()
}

pub(super) fn anime_meta_lookup(
    state: &AppState,
    cfg: &Map<String, Value>,
) -> HashMap<String, Value> {
    let idx = anime::load_index(&state.data_dir.join("anime_index.json"));
    let root = anime::anime_root(cfg, &state.data_dir);
    let root_norm = norm_path(&root);
    let mut out = HashMap::new();
    for f in &idx.files {
        let np = norm_path(&f.path);
        let fname = Path::new(&f.path)
            .file_name()
            .map(|x| x.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let (s_no, e_no) = anime::episode_of(&f.name);
        let sk = anime::name_key(&f.series);
        let bgm = extract_bgm_id(&f.path);
        let rel = if !root_norm.is_empty() {
            let pfx = format!("{root_norm}/");
            np.strip_prefix(&pfx).unwrap_or("").to_string()
        } else {
            String::new()
        };
        out.insert(
            np,
            json!({
                "seriesKey": sk,
                "bgmId": bgm,
                "s": s_no,
                "e": e_no,
                "fname": fname,
                "rel": rel,
            }),
        );
    }
    out
}

pub(super) fn seal_webdav_mounts(val: &Value, secret: Option<&str>) -> Value {
    let Some(sec) = secret.map(str::trim).filter(|x| !x.is_empty()) else {
        return val.clone();
    };
    let Some(arr) = val.as_array() else {
        return val.clone();
    };
    let out: Vec<Value> = arr
        .iter()
        .map(|item| {
            let Some(mut obj) = item.as_object().cloned() else {
                return item.clone();
            };
            let pw = s(obj.get("password"));
            if !pw.is_empty() && !is_sealed(&pw) {
                obj.insert("password".into(), json!(seal_with_secret(&pw, sec)));
            }
            Value::Object(obj)
        })
        .collect();
    Value::Array(out)
}

pub(super) fn unseal_webdav_mounts(val: &Value, secret: Option<&str>) -> Value {
    let Some(arr) = val.as_array() else {
        return val.clone();
    };
    let out: Vec<Value> = arr
        .iter()
        .map(|item| {
            let Some(mut obj) = item.as_object().cloned() else {
                return item.clone();
            };
            let pw = s(obj.get("password"));
            if is_sync_sealed(&pw) {
                let plain = match secret.map(str::trim).filter(|x| !x.is_empty()) {
                    Some(sec) => unseal_with_secret(&pw, sec).unwrap_or_default(),
                    None => String::new(),
                };
                obj.insert("password".into(), json!(plain));
            }
            Value::Object(obj)
        })
        .collect();
    Value::Array(out)
}

pub(super) fn build_portable_config(cfg: &Map<String, Value>, seal_secret: Option<&str>) -> Map<String, Value> {
    let mut portable = Map::new();
    for k in SNAPSHOT_CONFIG_KEYS {
        if let Some(v) = cfg.get(*k) {
            if *k == "webdavMounts" {
                portable.insert((*k).to_string(), seal_webdav_mounts(v, seal_secret));
            } else {
                portable.insert((*k).to_string(), v.clone());
            }
        }
    }
    portable
}

pub(super) fn build_online_section(state: &AppState, seal_secret: Option<&str>) -> Value {
    let all = state.online.kv_snapshot();
    let favs = all.get(FAV_KEY).cloned().unwrap_or_else(|| json!({}));
    let fav_deleted = all.get(FAV_DELETED_KEY).cloned().unwrap_or_else(|| json!({}));
    let mut kv = Map::new();
    for (k, v) in all {
        if k == FAV_KEY || k == FAV_DELETED_KEY {
            continue;
        }
        if let Some(sec) = seal_secret.map(str::trim).filter(|x| !x.is_empty()) {
            if let Ok(raw) = serde_json::to_string(&v) {
                kv.insert(k, json!({"__sealed": seal_with_secret(&raw, sec)}));
                continue;
            }
        }
        kv.insert(k, v);
    }
    let sources = state.online.list();
    let repos = sources.get("repos").cloned().unwrap_or_else(|| json!([]));
    let installed: Vec<Value> = sources
        .get("sources")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.get("key").and_then(Value::as_str).map(|k| json!(k)))
                .collect()
        })
        .unwrap_or_default();
    json!({
        "favs": favs,
        "favDeleted": fav_deleted,
        "kv": kv,
        "repos": repos,
        "installed": installed,
    })
}

pub(super) fn build_book_index(state: &AppState, roots: &[String], include_s3_pages: bool) -> Map<String, Value> {
    let mut out = Map::new();
    let stores = state.store.stores();
    let s3_keys: HashSet<String> = stores
        .into_iter()
        .filter(|r| s(r.get("provider")) == "s3")
        .map(|r| s(r.get("key")))
        .collect();
    for rec in state.index.all() {
        let path = s(rec.get("path"));
        if path.is_empty() {
            continue;
        }
        let cid = s(rec.get("cloudId"));
        let store = s(rec.get("store"));
        let title = s(rec.get("title"));
        let pages = rec.get("pages").cloned().unwrap_or_else(|| json!([]));
        let file_id = s(rec.get("fileId"));
        let has_cloud_refs = !file_id.is_empty()
            || pages.as_array().map(|a| !a.is_empty()).unwrap_or(false)
            || rec
                .get("pageFiles")
                .and_then(Value::as_object)
                .map(|m| !m.is_empty())
                .unwrap_or(false);
        if !has_cloud_refs {
            continue;
        }
        let bid = if !cid.is_empty() {
            cid.clone()
        } else {
            book_id_str(&path)
        };
        let rel = book_rel_key(&path, roots, &cid, &title);
        let mut entry = Map::new();
        entry.insert("path".into(), json!(if path.starts_with("cloud:/") { path } else { format!("cloud:/{}/{bid}", if store.is_empty() { "main" } else { &store }) }));
        entry.insert("title".into(), json!(title));
        entry.insert("store".into(), json!(store));
        entry.insert("cloudId".into(), json!(bid));
        for k in ["kind", "mode", "totalCount", "size", "fileId", "pages"] {
            if let Some(v) = rec.get(k) {
                entry.insert(k.into(), v.clone());
            }
        }
        if !rel.is_empty() {
            entry.insert("relKey".into(), json!(rel));
        }
        if include_s3_pages || !s3_keys.contains(&s(rec.get("store"))) {
            if let Some(pf) = rec.get("pageFiles") {
                entry.insert("pageFiles".into(), pf.clone());
            }
        }
        out.insert(bid, Value::Object(entry));
    }
    out
}

/// 生成统一便携快照；`seal_secret` 为 `Some` 时对凭据做可跨机解密的对称加密。
pub fn build_snapshot(state: &AppState, seal_secret: Option<&str>) -> Value {
    let cfg = state.store.config();
    let roots = mh_core::library::scan_roots(&cfg);
    let portable_cfg = build_portable_config(&cfg, seal_secret);
    let mut progress = state.store.progress();
    let rel_map = manga_rel_lookup(state, &cfg);
    if let Some(pm) = progress.get_mut("progress").and_then(Value::as_object_mut) {
        for (bid, val) in pm.iter_mut() {
            if let (Some(obj), Some((rel, title))) = (val.as_object_mut(), rel_map.get(bid)) {
                obj.insert("relKey".into(), json!(rel));
                if !title.is_empty() {
                    obj.insert("title".into(), json!(title));
                }
            }
        }
    }

    let mut anime = read_json_opt(&state.data_dir.join("anime.json")).unwrap_or_else(|| json!({}));
    let anime_meta = anime_meta_lookup(state, &cfg);
    if let Some(watch) = anime.get_mut("watch").and_then(Value::as_object_mut) {
        for (p, val) in watch.iter_mut() {
            if let (Some(obj), Some(meta)) = (val.as_object_mut(), anime_meta.get(&norm_path(p))) {
                obj.insert("portable".into(), meta.clone());
            }
        }
    }

    let (ao_items, ao_tombs) = anime_online::read_online_doc(&state.data_dir);
    let anime_online = json!({
        "items": ao_items,
        "tombstones": ao_tombs,
    });
    let online = build_online_section(state, seal_secret);
    let book_meta = read_json_opt(&state.data_dir.join("meta.json")).unwrap_or_else(|| json!({}));
    let now_ms = (now_secs_f64() * 1000.0) as u64;

    let mut doc = json!({
        "version": 2,
        "schemaVersion": 2,
        "app": "manganest",
        "rev": state.sync.snapshot_state().last_applied_rev,
        "exportedAt": now_ms,
        "updatedAt": now_ms,
        "config": portable_cfg,
        "progress": progress,
        "anime": anime,
        "animeOnline": anime_online,
        "online": online,
        "bookMeta": book_meta,
        "bookIndex": build_book_index(state, &roots, true),
    });

    if serde_json::to_vec(&doc).map(|v| v.len()).unwrap_or(0) > MAX_SNAPSHOT_BYTES {
        if let Some(o) = doc.as_object_mut() {
            o.insert("bookIndex".into(), Value::Object(build_book_index(state, &roots, false)));
        }
    }
    doc
}

/// 语义内容摘要（忽略时间戳与版本号，键按字典序规范化后再哈希），
/// 避免键插入顺序不同或时间戳刷新导致假变更、重复写入云端。
pub fn semantic_hash(snap: &Value) -> String {
    sha256_hex(semantic_canon(snap).as_bytes())
}

/// 语义规范化字符串：跨语言（Rust canon_val / JS canonVal）逐字一致，用于对拍与属性测试。
pub fn semantic_canon(snap: &Value) -> String {
    let mut clean = snap.clone();
    if let Some(o) = clean.as_object_mut() {
        for k in ["ok", "exportedAt", "updatedAt", "rev", "tgCoverPack"] {
            o.remove(k);
        }
    }
    canon_val(&clean)
}

pub(super) fn merge_keyed_obj_by_ts(local: &Map<String, Value>, remote: &Map<String, Value>) -> Map<String, Value> {
    let mut out = local.clone();
    for (k, rv) in remote {
        match out.get(k) {
            // time_later 已用 canon_val 做严格全序平局裁决：lv >= rv 才保留 lv，交换顺序结果一致。
            Some(lv) if !time_later(rv, lv) => {}
            _ => {
                out.insert(k.clone(), rv.clone());
            }
        }
    }
    for v in out.values_mut() {
        *v = norm_entry_at(v);
    }
    out
}

/// 两个对象合并的对称纯函数：canon 较大者为底，另一行补齐底里缺失的字段；
/// password 若底为空则从另一行非空值补回。交换输入结果完全一致。
pub(super) fn merge_obj_symmetric(a: &Map<String, Value>, b: &Map<String, Value>) -> Map<String, Value> {
    let va = Value::Object(a.clone());
    let vb = Value::Object(b.clone());
    let (base, other) = if canon_val(&va) >= canon_val(&vb) { (a, b) } else { (b, a) };
    let mut m = base.clone();
    for (k, v) in other {
        if !m.contains_key(k) || m.get(k).is_none_or(Value::is_null) {
            m.insert(k.clone(), v.clone());
        }
    }
    if s(m.get("password")).is_empty() && !s(other.get("password")).is_empty() {
        m.insert("password".into(), other.get("password").cloned().unwrap_or(Value::Null));
    }
    m
}

/// 有效时间戳：条目自身 ts/at 优先，缺失时回退父快照时间；比较用 (时间, canon) 全序。
pub(super) fn pick_pref_val(lv: &Value, rv: &Value, l_parent_ts: f64, r_parent_ts: f64) -> Value {
    let lt_raw = ts_of(lv);
    let rt_raw = ts_of(rv);
    let lt = if lt_raw > 0.0 { lt_raw } else { l_parent_ts };
    let rt = if rt_raw > 0.0 { rt_raw } else { r_parent_ts };
    if rt != lt {
        if rt > lt { rv.clone() } else { lv.clone() }
    } else if canon_val(rv) > canon_val(lv) {
        rv.clone()
    } else {
        lv.clone()
    }
}

pub(super) fn merge_with_tombstones(
    l_items: &Map<String, Value>,
    l_tombs: &Map<String, Value>,
    r_items: &Map<String, Value>,
    r_tombs: &Map<String, Value>,
) -> (Map<String, Value>, Map<String, Value>) {
    let mut all_keys: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    all_keys.extend(l_items.keys().cloned());
    all_keys.extend(l_tombs.keys().cloned());
    all_keys.extend(r_items.keys().cloned());
    all_keys.extend(r_tombs.keys().cloned());

    let mut out_items = Map::new();
    let mut out_tombs = Map::new();
    for k in all_keys {
        let best_item = match (l_items.get(&k), r_items.get(&k)) {
            (Some(a), Some(b)) => Some(if time_later(b, a) { b.clone() } else { a.clone() }),
            (Some(a), None) => Some(a.clone()),
            (None, Some(b)) => Some(b.clone()),
            (None, None) => None,
        };
        let best_tomb = match (l_tombs.get(&k), r_tombs.get(&k)) {
            (Some(a), Some(b)) => Some(if time_later(b, a) { b.clone() } else { a.clone() }),
            (Some(a), None) => Some(a.clone()),
            (None, Some(b)) => Some(b.clone()),
            (None, None) => None,
        };
        match (best_item, best_tomb) {
            (Some(it), Some(tb)) => {
                if ts_of(&tb) >= ts_of(&it) {
                    out_tombs.insert(k, tb);
                } else {
                    out_items.insert(k, it);
                }
            }
            (Some(it), None) => {
                out_items.insert(k, it);
            }
            (None, Some(tb)) => {
                out_tombs.insert(k, tb);
            }
            (None, None) => {}
        }
    }
    // 墓碑不按 500 条硬截断：老删除被裁会导致远端旧条目复活，全部保留随快照传播。
    (out_items, out_tombs)
}

