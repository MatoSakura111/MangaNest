use super::*;

/// 每个账本各自一把串行写锁：只串行化"读整份→改→写回"的写者；
/// 读者（online_state / hidden_for）不取写锁，写盘（含 fsync）不阻塞它们。
static ONLINE_WRITE: Mutex<()> = Mutex::new(());
static HIDE_WRITE: Mutex<()> = Mutex::new(());

pub(crate) fn online_write_guard() -> std::sync::MutexGuard<'static, ()> {
    ONLINE_WRITE.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn hide_write_guard() -> std::sync::MutexGuard<'static, ()> {
    HIDE_WRITE.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn now_ts() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// `2026-11-23T06:56:51` 这种本地时间串（现版 `time.strftime` 的形状）。
pub(super) fn now_label() -> String {
    // 不引 chrono：现版这个字段只用于显示和排序，秒级精度足够。
    let secs = now_ts() as i64;
    let (y, mo, d, h, mi, s) = civil_from_unix(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}")
}

/// Unix 秒 → UTC 年月日时分秒（Howard Hinnant 的 civil_from_days，无依赖）。
pub(super) fn civil_from_unix(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if m <= 2 { y + 1 } else { y };
    (
        year,
        m,
        d,
        (rem / 3600) as u32,
        ((rem % 3600) / 60) as u32,
        (rem % 60) as u32,
    )
}

pub(super) fn s_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

pub(super) const ONLINE_FILE: &str = "anime_online.json";

pub(super) const HIDE_FILE: &str = "anime_online_hide.json";

/// 读 `anime_online.json` 的 `{items: {...}, tombstones: {...}}`。
pub(crate) fn read_online_doc(data_dir: &Path) -> (Map<String, Value>, Map<String, Value>) {
    let v = std::fs::read(data_dir.join(ONLINE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .unwrap_or_else(|| json!({}));
    let items = v
        .get("items")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let tombstones = v
        .get("tombstones")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    (items, tombstones)
}

/// 三态严格读：读/解析失败（`io` 或 `corrupt`）时把 `Issue` 一并返回，
/// 调用方据此**拒绝写回**，绝不把坏文件当空表覆盖；损坏由 `atomic` 隔离并保留字节。
pub(crate) fn read_online_doc_strict(
    data_dir: &Path,
) -> (Map<String, Value>, Map<String, Value>, Option<mh_core::atomic::Issue>) {
    let (v, issue) = mh_core::atomic::read_json(
        &data_dir.join(ONLINE_FILE),
        json!({}),
        |x| x.is_object(),
    );
    let items = v
        .get("items")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let tombstones = v
        .get("tombstones")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    (items, tombstones, issue)
}

pub(crate) fn write_online_doc(
    data_dir: &Path,
    items: &Map<String, Value>,
    tombstones: &Map<String, Value>,
) -> Result<(), String> {
    let mut doc = Map::new();
    doc.insert("items".into(), Value::Object(items.clone()));
    if !tombstones.is_empty() {
        doc.insert("tombstones".into(), Value::Object(tombstones.clone()));
    }
    mh_core::atomic::atomic_json(&data_dir.join(ONLINE_FILE), &Value::Object(doc), Some(1))
        .map_err(|e| format!("写不进去：{e}"))
}

/// 删除在线登记条目时构造 tombstone：顶层只有 `deleted_at` 与原记录体 `rec`。
/// 不在顶层平铺 rec 内的 `ts` 等字段，避免 `ts_of` 把 tombstone 误判成较新活条目。
pub(crate) fn tombstone_with_rec(old: Option<&Value>) -> Value {
    let mut t = Map::new();
    t.insert("deleted_at".into(), json!(now_ts()));
    if let Some(rec) = old.filter(|v| v.is_object()) {
        t.insert("rec".into(), rec.clone());
    }
    Value::Object(t)
}

/// 统一移除在线登记 key 并在 tombstone 保留原记录体（调用方须已持有 `online_write_guard`
/// 且 strict read 成功）。返回是否确实删除了 items 条目。
pub(crate) fn remove_online_item_locked(
    data: &mut Map<String, Value>,
    tombstones: &mut Map<String, Value>,
    key: &str,
) -> bool {
    let Some(old) = data.remove(key) else {
        return false;
    };
    tombstones.insert(key.to_string(), tombstone_with_rec(Some(&old)));
    true
}

/// 从 tombstone 的 `rec` 恢复在线登记（items 无此键时写回并刷新 ts），并移除 tombstone。
/// 旧 tombstone 无 `rec`：只清 tombstone（保持旧行为）。调用方须已持锁且 strict read 成功。
pub(crate) fn restore_online_item_locked(
    items: &mut Map<String, Value>,
    tombstones: &mut Map<String, Value>,
    key: &str,
) -> bool {
    let Some(t) = tombstones.remove(key) else {
        return false;
    };
    if let Some(rec) = t.get("rec").and_then(Value::as_object) {
        if !items.contains_key(key) {
            let mut row = rec.clone();
            row.insert("ts".into(), json!(now_ts()));
            items.insert(key.to_string(), Value::Object(row));
        }
    }
    true
}

/// 目录/标题 → 候选在线登记 key（`online_name_for_dir` 反查 + 按目录匹配 tombstone 的
/// `rec.name` + `name_key` 兜底）。
pub(crate) fn online_keys_for(
    data_dir: &Path,
    cfg: &Map<String, Value>,
    title: &str,
    path: &str,
) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    let mut push = |s: &str| {
        let k = mh_core::anime::name_key(s);
        if !k.is_empty() && !keys.contains(&k) {
            keys.push(k);
        }
    };
    push(title);
    let seg = block_title(path);
    if !seg.is_empty() {
        push(&seg);
    }
    let p = path.trim();
    if !p.is_empty() && Path::new(p).is_absolute() {
        if let Some(n) = online_name_for_dir(data_dir, cfg, p) {
            push(&n);
        }
        let key_dir = norm_case(p);
        let root = mh_core::anime::anime_root(cfg, data_dir);
        if !root.is_empty() {
            let (items, tombs) = read_online_doc(data_dir);
            let recs = items
                .values()
                .chain(tombs.values().filter_map(|t| t.get("rec")));
            for rec in recs {
                let name = s_of(rec.get("name"));
                if name.is_empty() {
                    continue;
                }
                let card_dir = Path::new(&root)
                    .join(safe_online_folder(&name))
                    .to_string_lossy()
                    .replace('/', "\\");
                if norm_case(&card_dir) == key_dir {
                    push(&name);
                }
            }
        }
    }
    keys
}

/// 统一摘除一组在线登记 key（严格读 + 写锁；有变化才写盘；损坏文件拒绝覆盖）。
pub(crate) fn detach_online_keys(data_dir: &Path, keys: &[String]) -> Result<bool, String> {
    let keys: Vec<&str> = keys
        .iter()
        .map(String::as_str)
        .filter(|k| !k.is_empty())
        .collect();
    if keys.is_empty() {
        return Ok(false);
    }
    let _g = online_write_guard();
    let (mut data, mut tombstones, issue) = read_online_doc_strict(data_dir);
    if let Some(i) = issue {
        return Err(format!(
            "在线登记读取失败（{}），已保留原文件未覆盖",
            i.status
        ));
    }
    let mut changed = false;
    for k in keys {
        if remove_online_item_locked(&mut data, &mut tombstones, k) {
            changed = true;
        }
    }
    if changed {
        write_online_doc(data_dir, &data, &tombstones)?;
    }
    Ok(changed)
}

/// 从 tombstone 的 rec 恢复一组在线登记 key（严格读 + 写锁）。
/// 只处理带 `rec` 的 tombstone；旧无 rec tombstone 保持不动。
pub(crate) fn restore_online_keys(data_dir: &Path, keys: &[String]) -> Result<bool, String> {
    let keys: Vec<&str> = keys
        .iter()
        .map(String::as_str)
        .filter(|k| !k.is_empty())
        .collect();
    if keys.is_empty() {
        return Ok(false);
    }
    let _g = online_write_guard();
    let (mut items, mut tombstones, issue) = read_online_doc_strict(data_dir);
    if let Some(i) = issue {
        return Err(format!(
            "在线登记读取失败（{}），已保留原文件未覆盖",
            i.status
        ));
    }
    let mut changed = false;
    for k in keys {
        let has_rec = tombstones
            .get(k)
            .and_then(|t| t.get("rec"))
            .map(Value::is_object)
            .unwrap_or(false);
        if !has_rec {
            continue;
        }
        if restore_online_item_locked(&mut items, &mut tombstones, k) {
            changed = true;
        }
    }
    if changed {
        write_online_doc(data_dir, &items, &tombstones)?;
    }
    Ok(changed)
}

/// 读 `anime_online.json` 的 `{items: {...}}`。
pub(super) fn online_all(data_dir: &Path) -> Map<String, Value> {
    read_online_doc(data_dir).0
}

pub(super) fn write_items(path: &Path, key: &str, items: &Map<String, Value>) -> Result<(), String> {
    let doc = json!({ key: Value::Object(items.clone()) });
    mh_core::atomic::atomic_json(path, &doc, Some(1)).map_err(|e| format!("写不进去：{e}"))
}

/// SEC-11：在线卡目录名的防御性净化。`safe_folder` 非空时行为不变；
/// 仅当其返回空（纯标点/不可用字符）时不再回落到原始 `name`，而是净化成
/// 单级安全目录名（剥非法字符/控制符/首尾点空格、避开 Windows 保留名）。
fn safe_online_folder(name: &str) -> String {
    let mut f: String = mh_core::anime::safe_folder(name)
        .chars()
        .map(|c| if c.is_control() { '_' } else { c })
        .collect();
    if f.is_empty() {
        f = name
            .chars()
            .map(|c| match c {
                '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
                c if c.is_control() => '_',
                c => c,
            })
            .collect::<String>()
            .trim_matches(|c: char| c == ' ' || c == '.')
            .chars()
            .take(120)
            .collect();
        if f.is_empty() || f.chars().all(|c| c == '.') {
            f = "_".to_string();
        }
    }
    let upper = f.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("");
    let reserved = matches!(stem, "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'));
    if reserved {
        f.insert(0, '_');
    }
    f
}

/// `POST /api/anime/online/keep` —— 登记 / 取消「只在线上看」的番。
///
/// **只写 `anime_online.json`，一个字节都不落到动画库目录里**（
/// "要是只是在线看就是没有本地文件纯纯一张卡"）。下载了才由 qB 建目录，
/// 两张卡在 `list_payload` 里按 `name_key` 自动并成一张。
pub fn online_keep(
    store: &mh_core::store::Store,
    data_dir: &Path,
    rec: &Map<String, Value>,
    on: bool,
) -> Value {
    let name = s_of(rec.get("name"));
    if name.is_empty() {
        return json!({"ok": false, "error": "没有番名"});
    }
    let k = mh_core::anime::name_key(&name);
    if k.is_empty() {
        return json!({"ok": false, "error": "番名不合法"});
    }
    let count;
    {
        let _g = online_write_guard();
        let (mut data, mut tombstones, issue) = read_online_doc_strict(data_dir);
        if let Some(i) = issue {
            // 读失败/损坏：绝不当空表覆盖（坏文件已由 atomic 隔离保留字节）。
            return json!({
                "ok": false,
                "error": format!("在线登记读取失败（{}），已保留原文件未覆盖", i.status)
            });
        }
        if on {
            let mut row = data
                .get(&k)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            row.insert("name".into(), json!(name));
            // 这几个字段"有就存，空就保留旧值" —— 换线路时 sid 会变，不该把 cover / 简介冲掉
            for f in ["sid", "cover", "year", "kind", "status", "source", "desc"] {
                let v = s_of(rec.get(f));
                if !v.is_empty() {
                    row.insert(f.into(), json!(v));
                }
            }
            if let Some(eps) = rec.get("eps").and_then(Value::as_u64) {
                if eps > 0 {
                    row.insert("eps".into(), json!(eps));
                }
            }
            row.entry("at").or_insert(json!(now_label()));
            row.insert("ts".into(), json!(now_ts()));
            data.insert(k.clone(), Value::Object(row));
            tombstones.remove(&k);
        } else {
            if !remove_online_item_locked(&mut data, &mut tombstones, &k) {
                // 旧行为：原本就没有登记也留一个空 tombstone，防远端旧条目复活。
                tombstones.insert(k.clone(), tombstone_with_rec(None));
            }
        }
        count = data.len();
        if let Err(e) = write_online_doc(data_dir, &data, &tombstones) {
            return json!({"ok": false, "error": e});
        }
    }
    // ---- 与统一回收站 Store 联动（根治「恢复在线卡但 animeBlocked 没清、回收站还在」）----
    // 卡片目录：优先用 rec 显式给的 dir/path；恢复(on=true)时若没有，则按「主目录/safe_folder(番名)」
    // 与 online_cards 同一算法补算。移除(on=false)只用显式 dir，避免把 purge（只传 name）误记进回收站。
    let cfg_now = store.config();
    let mut dir = s_of(rec.get("dir"));
    if dir.is_empty() {
        dir = s_of(rec.get("path"));
    }
    if on && dir.is_empty() {
        let root = mh_core::anime::anime_root(&cfg_now, data_dir);
        if !root.is_empty() {
            let folder = safe_online_folder(&name);
            dir = Path::new(&root)
                .join(&folder)
                .to_string_lossy()
                .replace('/', "\\");
        }
    }
    if !dir.is_empty() {
        if on {
            // 恢复在线卡：从 Store 移除回收站记录，并把残留的 animeBlocked 屏蔽一并清掉，
            // 否则 trashed_paths 仍把它当回收站条目、卡片永远藏不住。
            crate::recycle_store::remove_trashed_by_path(data_dir, &dir);
            let in_blocked = cfg_now
                .get("animeBlocked")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .any(|x| norm_block_path(&s_of(Some(x))) == norm_block_path(&dir))
                })
                .unwrap_or(false);
            if in_blocked && (is_online_virtual(&dir) || Path::new(&dir).is_absolute()) {
                // anime_block(on=false) 会一并清 animeBlocked 与 Store（幂等）。
                let _ = anime_block(store, data_dir, &dir, false);
            }
        } else {
            // 移除/不保留在线卡：记入回收站（不强制写 animeBlocked，Store 记录已能被 trashed_paths 读到）。
            crate::recycle_store::record_trashed(
                data_dir,
                &cfg_now,
                "online",
                &name,
                &dir,
                "online_keep",
            );
        }
    }
    json!({"ok": true, "kept": on, "count": count, "name": name})
}

/// 某张在线卡的目录 → 它在 `anime_online.json` 里的登记番名。
///
/// 在线卡没有本地目录记录：卡片目录 = 动画主目录 / safe_folder(番名)，和
/// `anime_service::online_cards` 同一算法。删卡（purge）时靠它认出要摘哪条登记。
pub fn online_name_for_dir(data_dir: &Path, cfg: &Map<String, Value>, dir: &str) -> Option<String> {
    let key = norm_case(dir);
    let root = mh_core::anime::anime_root(cfg, data_dir);
    if root.is_empty() {
        return None;
    }
    let (items, _) = read_online_doc(data_dir);
    for (_k, rec) in items {
        let name = s_of(rec.get("name"));
        if name.is_empty() {
            continue;
        }
        let folder = safe_online_folder(&name);
        let card_dir = Path::new(&root)
            .join(&folder)
            .to_string_lossy()
            .replace('/', "\\");
        if norm_case(&card_dir) == key {
            return Some(name);
        }
    }
    None
}

/// `POST /api/anime/online/state` —— 这一部有没有登记（开关的初始状态）。
pub fn online_state(data_dir: &Path, name: &str) -> Value {
    let k = mh_core::anime::name_key(name);
    let data = online_all(data_dir);
    let rec = data.get(&k).cloned().unwrap_or_else(|| json!({}));
    json!({"ok": true, "kept": !rec.as_object().map(|o| o.is_empty()).unwrap_or(true), "rec": rec})
}

/// 归一键：**有 sid 就按 sid**（换线路/换标题都能认出同一部），没 sid 才退回番名。
pub(super) fn hide_key(sid: &str, name: &str) -> String {
    let s = sid.trim();
    if !s.is_empty() {
        return format!("sid:{s}");
    }
    let k = mh_core::anime::name_key(name);
    if k.is_empty() {
        String::new()
    } else {
        format!("name:{k}")
    }
}

/// 三态严格读隐藏账本：读/解析失败（`io` 或 `corrupt`）时把 `Issue` 一并返回，
/// 调用方据此**拒绝写回**，绝不把坏文件当空表覆盖；损坏由 `atomic` 隔离并保留字节。
pub(super) fn hide_all_strict(
    data_dir: &Path,
) -> (Map<String, Value>, Option<mh_core::atomic::Issue>) {
    let (v, issue) = mh_core::atomic::read_json(
        &data_dir.join(HIDE_FILE),
        json!({}),
        |x| x.is_object(),
    );
    let by = v
        .get("by")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    (by, issue)
}

pub(super) fn hide_all(data_dir: &Path) -> Map<String, Value> {
    // 只读路径：读失败/损坏返回空表（不写回，损坏由 atomic 隔离保留字节）。
    hide_all_strict(data_dir).0
}

/// `GET /api/anime/online/hidden?sid=&name=` —— 被隐藏的集号（升序）。
pub fn online_hidden(data_dir: &Path, sid: &str, name: &str) -> Vec<u64> {
    let k = hide_key(sid, name);
    if k.is_empty() {
        return Vec::new();
    }
    let out = hide_all(data_dir)
        .get(&k)
        .and_then(Value::as_object)
        .map(|m| {
            m.keys()
                .filter_map(|x| x.trim().parse::<u64>().ok())
                .collect::<Vec<u64>>()
        })
        .unwrap_or_default();
    let mut v = out;
    v.sort_unstable();
    v
}

/// `POST /api/anime/online/hide` —— 隐藏 / 恢复在线集。
///
/// 在线集没有本地文件可丢回收站，所以"删除"= **从在线列表隐藏**：
/// 只动 `anime_online_hide.json`，不碰源站、不碰动画库、**不写 `anime_online.json`**
/// （写进去会让已经取消登记的番凭空长出一张卡）。
pub fn online_hide(data_dir: &Path, sid: &str, name: &str, eps: &[Value], on: bool) -> Value {
    let k = hide_key(sid, name);
    if k.is_empty() {
        return json!({"ok": false, "error": "没有番名或 sid"});
    }
    let nums: Vec<u64> = eps
        .iter()
        .filter_map(|x| match x {
            Value::Number(n) => n.as_u64(),
            Value::String(t) => t.trim().parse::<u64>().ok(),
            _ => None,
        })
        .filter(|n| *n > 0)
        .collect();
    if nums.is_empty() {
        return json!({"ok": true, "eps": online_hidden(data_dir, sid, name)});
    }

    let _g = hide_write_guard();
    let (mut data, issue) = hide_all_strict(data_dir);
    if let Some(i) = issue {
        // 读失败/损坏：绝不当空表覆盖（坏文件已由 atomic 隔离并保留字节）。
        return json!({
            "ok": false,
            "error": format!("隐藏账本读取失败（{}），已保留原文件未覆盖", i.status)
        });
    }
    let mut row: Map<String, Value> = data
        .get(&k)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if on {
        for n in &nums {
            row.insert(n.to_string(), json!(now_ts()));
        }
    } else {
        for n in &nums {
            row.remove(&n.to_string());
        }
    }
    // 一条不剩就把这个键也去掉，别留空壳
    if row.is_empty() {
        data.remove(&k);
    } else {
        data.insert(k.clone(), Value::Object(row));
    }
    if let Err(e) = write_items(&data_dir.join(HIDE_FILE), "by", &data) {
        return json!({"ok": false, "error": e});
    }
    let now = {
        let mut v: Vec<u64> = data
            .get(&k)
            .and_then(Value::as_object)
            .map(|m| {
                m.keys()
                    .filter_map(|x| x.trim().parse::<u64>().ok())
                    .collect()
            })
            .unwrap_or_default();
        v.sort_unstable();
        v
    };
    json!({"ok": true, "eps": now, "hidden": on})
}

/// `POST /api/anime/block {"dir","on"}` —— 「这不是动画」。
///
/// 判定一定会有漏网的（现版原话：`062024` 一集 8.3MB、`movies` 五集 1.5MB），
/// 与其等规则改不如给用户一颗按钮。目录记进 `config.animeBlocked`，
/// 之后扫的时候整棵不进、列表里也当场滤掉（见 `anime_service::blocked_all`）。
pub fn anime_block(
    store: &mh_core::store::Store,
    data_dir: &Path,
    dir: &str,
    on: bool,
) -> Result<Value, String> {
    let d = dir.trim();
    // `online:` 前缀是在线源/在线卡的虚拟标识（本来就不落盘）。保持原有支持：
    // 不做绝对路径 + 磁盘存在校验，直接进入屏蔽表；真实本地目录仍走下面的严格校验。
    let virtual_online = is_online_virtual(d);
    if d.is_empty() || (!virtual_online && !Path::new(d).is_absolute()) {
        return Err("需要一个绝对路径目录".to_string());
    }
    let cfg = store.config();
    // 只在「加屏蔽」时校验落点合法性：拒绝把不存在 / 库外的路径（外部审计脚本、
    // 手滑、旧残留）写进持久化配置；「取消屏蔽」永远放行，避免死路径删不掉。
    if on && !virtual_online {
        validate_block_target(&cfg, data_dir, d)?;
    }
    let mut cur: Vec<String> = cfg
        .get("animeBlocked")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    // 统一走 norm_block_path：斜杠 / 大小写 / 尾斜杠写法不同也算同一目录，
    // 既不会重复添加，也能被「取消屏蔽」正确移除。
    let key = norm_block_path(d);
    let have = cur.iter().any(|x| norm_block_path(x) == key);
    if on && !have {
        cur.push(d.to_string());
    } else if !on && have {
        cur.retain(|x| norm_block_path(x) != key);
    }
    let mut patch = Map::new();
    patch.insert("animeBlocked".into(), json!(cur));
    let after = store.save_config(&patch);
    // 与统一回收站 Store 双向联动：写入屏蔽 → 记入回收站；取消屏蔽 → 从回收站移除。
    // R1 的三个 recycle_store 函数只读写 recycle_state.json、不回调 anime_block，无循环递归。
    if on {
        let kind = if is_online_virtual(d) { "online" } else { "anime" };
        let title = block_title(d);
        crate::recycle_store::record_trashed(data_dir, &after, kind, &title, d, "block");
    } else {
        crate::recycle_store::remove_trashed_by_path(data_dir, d);
        // 显式取消屏蔽后路径彻底恢复：同步摘掉 dismiss 记录，卡片可重新进回收站。
        crate::recycle_store::remove_dismissed_path(store, d);
    }
    // 在线入库登记联动：屏蔽 = 卡片从动画库删除，立即摘掉同名在线登记并写带 rec 的
    // tombstone（online_state 立即 kept:false）；取消屏蔽 = tombstone 有 rec 且 items
    // 无此键时写回 item 并删 tombstone，恢复入库状态。
    let online_keys = online_keys_for(data_dir, &after, &block_title(d), d);
    if on {
        if let Err(e) = detach_online_keys(data_dir, &online_keys) {
            tracing::warn!(dir = %d, error = %e, "屏蔽联动摘除在线登记失败");
        }
    } else if let Err(e) = restore_online_keys(data_dir, &online_keys) {
        tracing::warn!(dir = %d, error = %e, "取消屏蔽联动恢复在线登记失败");
    }
    Ok(json!({"ok": true, "blocked": cur, "count": cur.len()}))
}

/// 「这不是动画」记入回收站时的标题：取目录末段名字（`online:` 虚拟标识取整串）。
fn block_title(dir: &str) -> String {
    let norm = dir.trim().replace('\\', "/");
    let seg = norm.trim_end_matches('/').rsplit('/').next().unwrap_or("").trim();
    if seg.is_empty() {
        dir.trim().to_string()
    } else {
        seg.to_string()
    }
}

/// 归一成可以比大小的形状：绝对化 + 小写（Windows 路径大小写不敏感）。
pub(super) fn norm_case(p: &str) -> String {
    std::path::absolute(p)
        .map(|b| b.to_string_lossy().replace('/', "\\").to_lowercase())
        .unwrap_or_else(|_| p.replace('/', "\\").to_lowercase())
}

/// 给列表组装用：`(键, 隐藏集号集合)`。空表示没有隐藏。
pub fn hidden_for(data_dir: &Path, sid: &str, name: &str) -> BTreeMap<u64, ()> {
    online_hidden_unlocked(data_dir, sid, name)
}

pub(super) fn online_hidden_unlocked(data_dir: &Path, sid: &str, name: &str) -> BTreeMap<u64, ()> {
    let k = hide_key(sid, name);
    if k.is_empty() {
        return BTreeMap::new();
    }
    hide_all(data_dir)
        .get(&k)
        .and_then(Value::as_object)
        .map(|m| {
            m.keys()
                .filter_map(|x| x.trim().parse::<u64>().ok())
                .map(|n| (n, ()))
                .collect()
        })
        .unwrap_or_default()
}

/// 看一眼这个动画服务里的屏蔽目录（给 `list` 复用，避免重复解析 config）。
pub fn blocked_from_cfg(cfg: &Map<String, Value>, data_dir: &Path) -> Vec<String> {
    anime_service::blocked_all(cfg, data_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-animelog-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 登记 → 查状态 → 取消，并且**落盘文件形状是 `{items:{...}}`**。
    #[test]
    fn online_keep_roundtrip() {
        let d = tmp("keep");
        let store = mh_core::store::Store::new(&d);
        let mut rec = Map::new();
        rec.insert("name".into(), json!("葬送的芙莉莲"));
        rec.insert("sid".into(), json!("age-123"));
        rec.insert("cover".into(), json!("https://x/c.jpg"));
        rec.insert("eps".into(), json!(28));

        let r = online_keep(&store, &d, &rec, true);
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["kept"], true);
        assert_eq!(r["count"], 1);

        let st = online_state(&d, "葬送的芙莉莲");
        assert_eq!(st["kept"], true);
        assert_eq!(st["rec"]["sid"], "age-123");
        assert_eq!(st["rec"]["eps"], 28);

        // 落盘形状必须是 {items: {...}}（现版就是这个键名）
        let raw: Value =
            serde_json::from_slice(&std::fs::read(d.join("anime_online.json")).unwrap()).unwrap();
        assert!(raw["items"].is_object(), "必须是 items 键：{raw}");

        // 取消登记 → 一条不剩，但文件还在（空 items）
        let r = online_keep(&store, &d, &rec, false);
        assert_eq!(r["ok"], true);
        assert_eq!(r["kept"], false);
        assert_eq!(r["count"], 0);
        assert_eq!(online_state(&d, "葬送的芙莉莲")["kept"], false);
        let (_, tombs) = read_online_doc(&d);
        let k = mh_core::anime::name_key("葬送的芙莉莲");
        assert_eq!(tombs[&k]["rec"]["sid"], "age-123", "tombstone 应保留原记录体");
        assert_eq!(tombs[&k]["rec"]["eps"], 28);
        assert!(tombs[&k].get("ts").is_none(), "顶层不得平铺 rec 的 ts");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// SEC-11：在线标题 → 目录名始终是单级安全组件（路径穿越/非法字符/保留名兜底）。
    #[test]
    fn online_folder_sanitizes_traversal_and_reserved_names() {
        let bad = ["../../evil", "C:\\x", "a:b*c?", "CON", "..", "...", "a\u{0001}b"];
        for name in bad {
            let f = safe_online_folder(name);
            assert!(!f.is_empty(), "空目录名：{name}");
            assert!(f != "." && f != "..", "不得为相对目录：{name} -> {f}");
            assert!(!f.contains('/') && !f.contains('\\'), "不得含路径分隔符：{name} -> {f}");
            assert!(
                !f.chars().any(|c| c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|')),
                "非法字符：{name} -> {f}"
            );
            assert!(!f.starts_with('.') && !f.ends_with('.'), "首尾点：{name} -> {f}");
            let up = f.to_ascii_uppercase();
            let stem = up.split('.').next().unwrap_or("");
            assert!(!matches!(stem, "CON" | "PRN" | "AUX" | "NUL"), "Windows 保留名：{name} -> {f}");
            let mut comps = Path::new(&f).components();
            assert!(matches!(comps.next(), Some(std::path::Component::Normal(_))), "{name} -> {f}");
            assert!(comps.next().is_none(), "必须是单级组件：{name} -> {f}");
        }
        // canonicalize 防御：生成目录始终落在动画根目录内
        let d = tmp("folder-sanitize");
        let root = d.join("anime");
        std::fs::create_dir_all(&root).unwrap();
        let root_c = root.canonicalize().unwrap();
        for name in ["../../evil", "C:\\x", "a:b*c?", "CON"] {
            let child = root.join(safe_online_folder(name));
            std::fs::create_dir_all(&child).unwrap();
            let child_c = child.canonicalize().unwrap();
            assert!(child_c.starts_with(&root_c), "{name} 逃出根目录：{child_c:?}");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 没番名要如实拒绝；空 sid 不会把已有 cover 冲掉。
    #[test]
    fn online_keep_validates_and_merges() {
        let d = tmp("keep2");
        let store = mh_core::store::Store::new(&d);
        let empty = online_keep(&store, &d, &Map::new(), true);
        assert_eq!(empty["ok"], false);
        assert!(empty["error"].as_str().unwrap_or("").contains("番名"));

        let mut a = Map::new();
        a.insert("name".into(), json!("某番"));
        a.insert("sid".into(), json!("s1"));
        a.insert("cover".into(), json!("https://x/a.jpg"));
        online_keep(&store, &d, &a, true);

        // 第二次只给 name + 新 sid（换线路），cover 应保留
        let mut b = Map::new();
        b.insert("name".into(), json!("某番"));
        b.insert("sid".into(), json!("s2"));
        online_keep(&store, &d, &b, true);
        let st = online_state(&d, "某番");
        assert_eq!(st["rec"]["sid"], "s2", "新 sid 要覆盖");
        assert_eq!(st["rec"]["cover"], "https://x/a.jpg", "空字段不该冲掉旧值");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 隐藏按 sid 归一：换标题但 sid 相同 → 还是同一部的隐藏记录。
    #[test]
    fn online_hide_keys_by_sid() {
        let d = tmp("hide");
        let r = online_hide(&d, "sid-9", "旧标题", &[json!(3), json!(5)], true);
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["eps"], json!([3, 5]));
        assert_eq!(online_hidden(&d, "sid-9", "完全不同的名字"), vec![3, 5]);

        // 恢复一集
        let r = online_hide(&d, "sid-9", "旧标题", &[json!(3)], false);
        assert_eq!(r["eps"], json!([5]));
        // 全恢复 → 记录消失
        let r = online_hide(&d, "sid-9", "旧标题", &[json!(5)], false);
        assert_eq!(r["eps"], json!([]));
        let raw: Value =
            serde_json::from_slice(&std::fs::read(d.join("anime_online_hide.json")).unwrap())
                .unwrap();
        assert!(
            raw["by"].as_object().map(|o| o.is_empty()).unwrap_or(true),
            "全恢复后不该留空壳：{raw}"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 没 sid 时退回番名，且**不许**写进 anime_online.json（否则凭空长出一张卡）。
    #[test]
    fn online_hide_falls_back_to_name_and_does_not_create_card() {
        let d = tmp("hide2");
        let r = online_hide(&d, "", "某番", &[json!(1)], true);
        assert_eq!(r["ok"], true);
        assert_eq!(online_hidden(&d, "", "某番"), vec![1]);
        assert!(
            !d.join("anime_online.json").exists(),
            "隐藏不能创建在线卡片文件"
        );
        // 两者都空 → 拒绝
        assert_eq!(online_hide(&d, "", "", &[json!(1)], true)["ok"], false);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// WB2 阻断项：隐藏账本损坏时写路径绝不当空表覆盖，返回失败并隔离保留字节。
    #[test]
    fn online_hide_corrupt_ledger_not_overwritten() {
        let d = tmp("hide-corrupt");
        // 预置若干 hide 记录（正常写入 → 合法账本）
        assert_eq!(online_hide(&d, "sid-a", "甲", &[json!(1), json!(2)], true)["ok"], true);
        assert_eq!(online_hide(&d, "sid-b", "乙", &[json!(7)], true)["ok"], true);
        // 破坏账本：写入非法 JSON（原始字节要作为隔离证据保留）
        let bad = b"{\"by\": {\"sid:a\": {1: 123}} <broken".to_vec();
        std::fs::write(d.join(HIDE_FILE), &bad).unwrap();

        // 写路径必须返回失败，绝不覆盖
        let r = online_hide(&d, "sid-a", "甲", &[json!(9)], true);
        assert_eq!(r["ok"], false, "损坏账本写路径必须失败：{r}");
        assert!(
            r["error"].as_str().unwrap_or("").contains("读取失败"),
            "{r}"
        );
        // 原 hide 账本不能被空表/单条覆盖重建（隔离后应不存在，而非被空表覆写）
        assert!(
            !d.join(HIDE_FILE).exists(),
            "损坏文件应被隔离，而非被空表覆盖重建"
        );
        // 生成 .corrupt-* 隔离件且字节与原损坏内容一致
        let mut quarantined: Option<Vec<u8>> = None;
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if name.contains(".corrupt-") {
                quarantined = Some(std::fs::read(&p).unwrap());
            }
        }
        let q = quarantined.expect("应生成 .corrupt-* 隔离件");
        assert_eq!(q, bad, "隔离件字节必须与原损坏内容一致");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 屏蔽目录：只收「库根内真实存在的目录」；不存在/库外一律拒写；能按规范化取消。
    #[test]
    fn block_validates_and_dedupes() {
        let d = tmp("block");
        let store = mh_core::store::Store::new(&d);
        // 库根（animeRoot）指向临时目录下的 lib，测试用真实目录。
        let lib = d.join("lib");
        std::fs::create_dir_all(lib.join("Bad")).unwrap();
        let mut patch = Map::new();
        patch.insert("animeRoot".into(), json!(lib.to_string_lossy()));
        store.save_config(&patch);

        // 相对路径 / 空 → 拒
        assert!(anime_block(&store, &d, "relative/dir", true).is_err());
        assert!(anime_block(&store, &d, "", true).is_err());

        // 磁盘上不存在的路径 → 拒（污染防线）
        let ghost = lib.join("NotThere");
        assert!(anime_block(&store, &d, &ghost.to_string_lossy(), true).is_err());
        // 存在但在库根之外 → 拒
        let outside = d.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        assert!(anime_block(&store, &d, &outside.to_string_lossy(), true).is_err());
        // 上述被拒的写入都不许落库
        assert!(
            store
                .config()
                .get("animeBlocked")
                .and_then(Value::as_array)
                .map(|a| a.is_empty())
                .unwrap_or(true),
            "被拒的写入不许写进 config"
        );

        // 库根内真实存在的目录 → 收
        let dir = lib.join("Bad");
        let r = anime_block(&store, &d, &dir.to_string_lossy(), true).unwrap();
        assert_eq!(r["count"], 1);

        // 同一目录换个写法（大写盘符 + 正斜杠 + 尾斜杠）不该算两条，且能取消
        let same = format!("{}/", dir.to_string_lossy().replace('\\', "/")).to_uppercase();
        let r = anime_block(&store, &d, &same, true).unwrap();
        assert_eq!(r["count"], 1, "写法不同是同一目录：{r}");
        let r = anime_block(&store, &d, &same, false).unwrap();
        assert_eq!(r["count"], 0, "不同写法也必须能取消屏蔽：{r}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// block(on=true) 摘掉同名在线登记并写带 rec 的 tombstone；取消屏蔽恢复 item 与元数据。
    #[test]
    fn block_detaches_online_registration_and_unblock_restores() {
        let d = tmp("block-online");
        let store = mh_core::store::Store::new(&d);
        let root = d.join("Anime");
        std::fs::create_dir_all(root.join("某番")).unwrap();
        let mut patch = Map::new();
        patch.insert("animeRoot".into(), json!(root.to_string_lossy()));
        store.save_config(&patch);

        let mut rec = Map::new();
        rec.insert("name".into(), json!("某番"));
        rec.insert("sid".into(), json!("sid-1"));
        rec.insert("cover".into(), json!("https://x/c.jpg"));
        rec.insert("eps".into(), json!(12));
        assert_eq!(online_keep(&store, &d, &rec, true)["kept"], true);
        assert_eq!(online_state(&d, "某番")["kept"], true);

        let card_dir = root.join("某番").to_string_lossy().to_string();
        anime_block(&store, &d, &card_dir, true).unwrap();
        assert_eq!(online_state(&d, "某番")["kept"], false, "block 后应不在库");
        let k = mh_core::anime::name_key("某番");
        let (items, tombs) = read_online_doc(&d);
        assert!(!items.contains_key(&k));
        assert!(tombs[&k]["deleted_at"].as_f64().unwrap_or(0.0) > 0.0);
        assert_eq!(tombs[&k]["rec"]["sid"], "sid-1", "tombstone 应保留原记录体");
        assert!(tombs[&k].get("ts").is_none(), "顶层不得平铺 rec 的 ts");

        anime_block(&store, &d, &card_dir, false).unwrap();
        let st = online_state(&d, "某番");
        assert_eq!(st["kept"], true, "取消屏蔽应恢复在线登记：{st}");
        assert_eq!(st["rec"]["sid"], "sid-1");
        assert_eq!(st["rec"]["cover"], "https://x/c.jpg");
        assert_eq!(st["rec"]["eps"], 12);
        let (_, tombs2) = read_online_doc(&d);
        assert!(!tombs2.contains_key(&k), "恢复后应删 tombstone");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 时间戳函数不该 panic，且年份合理。
    #[test]
    fn civil_time_is_sane() {
        let (y, mo, da, _h, _mi, _s) = civil_from_unix(1_700_000_000);
        assert_eq!(
            (y, mo, da),
            (2023, 11, 14),
            "与 `date -u -d @1700000000` 对齐"
        );
        let label = now_label();
        assert!(label.len() > 10 && label.contains('T'), "{label}");
    }

    /// 回收站重做 R2：online_keep(on:true) 恢复在线卡时，同时清掉 animeBlocked 与 Store 回收站记录。
    #[test]
    fn online_keep_restore_clears_blocked_and_store() {
        let d = tmp("keep-restore");
        let store = mh_core::store::Store::new(&d);
        let root = d.join("Anime");
        std::fs::create_dir_all(root.join("某番")).unwrap();
        let mut patch = Map::new();
        patch.insert("animeRoot".into(), json!(root.to_string_lossy()));
        store.save_config(&patch);
        let card_dir = root.join("某番").to_string_lossy().replace('/', "\\");
        let key = crate::anime_online::norm_block_path(&card_dir);

        // block 一份：会同时写入 animeBlocked 和回收站 Store（R2 双向联动）
        anime_block(&store, &d, &card_dir, true).unwrap();
        let blocked_now = |c: &Map<String, Value>| {
            c.get("animeBlocked")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter().any(|x| {
                        crate::anime_online::norm_block_path(&s_of(Some(x))) == key
                    })
                })
                .unwrap_or(false)
        };
        let trashed_now = |c: &Map<String, Value>| {
            crate::recycle_store::trashed_paths(&d, c)
                .iter()
                .any(|p| crate::anime_online::norm_block_path(p) == key)
        };
        assert!(blocked_now(&store.config()), "block 后应在 animeBlocked");
        assert!(trashed_now(&store.config()), "block 后应进回收站");

        // 通过 online_keep(on:true) 恢复该在线卡（带 dir）→ 两边都要清
        let mut rec = Map::new();
        rec.insert("name".into(), json!("某番"));
        rec.insert("dir".into(), json!(card_dir));
        let r = online_keep(&store, &d, &rec, true);
        assert_eq!(r["ok"], true, "{r}");
        assert!(!blocked_now(&store.config()), "恢复后 animeBlocked 应清空该目录");
        assert!(!trashed_now(&store.config()), "恢复后回收站记录应删除");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// DS-03：坏文件绝不当空表覆盖；隔离件保留原字节；3 卡可从完好副本恢复。
    #[test]
    fn online_keep_on_corrupt_doc_does_not_wipe() {
        let d = tmp("corrupt-doc");
        let store = mh_core::store::Store::new(&d);
        let mut items = Map::new();
        for i in 1..=3 {
            items.insert(format!("k{i}"), json!({"name": format!("番{i}")}));
        }
        write_online_doc(&d, &items, &Map::new()).unwrap();
        let good_bytes = std::fs::read(d.join(ONLINE_FILE)).unwrap();
        let bad = b"{ this is not valid json".to_vec();
        std::fs::write(d.join(ONLINE_FILE), &bad).unwrap();

        let mut rec = Map::new();
        rec.insert("name".into(), json!("新番"));
        let r = online_keep(&store, &d, &rec, true);
        assert_eq!(r["ok"], false, "坏文件应拒绝写回：{r}");
        assert!(!d.join(ONLINE_FILE).exists(), "不得用空表覆盖写回");

        let cpath = std::fs::read_dir(&d)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .find(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().contains(".corrupt-"))
                    .unwrap_or(false)
            })
            .expect("损坏文件应被隔离成 .corrupt-*");
        assert_eq!(std::fs::read(&cpath).unwrap(), bad, "隔离件应保留原字节");

        // 用完好副本恢复 → 3 张卡还在，证明未被空表冲掉
        std::fs::write(d.join(ONLINE_FILE), &good_bytes).unwrap();
        let (items2, _) = read_online_doc(&d);
        assert_eq!(items2.len(), 3, "3 张卡应可恢复");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// DS-07：20 并发隐藏 + 循环 hidden_for，无死锁、无丢更新。
    #[test]
    fn online_hide_concurrent_no_deadlock_no_loss() {
        use std::sync::{mpsc, Barrier};
        use std::time::Duration;
        let d = tmp("hide-concurrent");
        let n = 20usize;
        let barrier = std::sync::Arc::new(Barrier::new(n + 1));
        let (tx, rx) = mpsc::channel();
        let mut handles = Vec::new();
        for i in 0..n {
            let d = d.clone();
            let b = barrier.clone();
            let tx = tx.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                online_hide(&d, &format!("sid-{i}"), &format!("名{i}"), &[json!(1)], true);
                let _ = tx.send(());
            }));
        }
        let dr = d.clone();
        let br = barrier.clone();
        let txr = tx.clone();
        let reader = std::thread::spawn(move || {
            br.wait();
            for _ in 0..200 {
                let _ = hidden_for(&dr, "sid-0", "名0");
            }
            let _ = txr.send(());
        });
        drop(tx);
        for _ in 0..(n + 1) {
            rx.recv_timeout(Duration::from_secs(10))
                .expect("并发隐藏/读取不应死锁");
        }
        for h in handles {
            h.join().unwrap();
        }
        reader.join().unwrap();
        let data = hide_all(&d);
        assert_eq!(data.len(), n, "20 条隐藏应全部保留：{}", data.len());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// DS-07：写者持有写锁（模拟 fsync 进行中）时，online_state / hidden_for 仍能快速返回，
    /// 证明读路径不取写锁、fs 不在全局锁内（用锁持有确定性证明，不靠 sleep 竞态）。
    #[test]
    fn online_reads_not_blocked_by_write_lock() {
        use std::sync::mpsc;
        use std::time::Duration;
        let d = tmp("reads-fast");
        let store = mh_core::store::Store::new(&d);
        let mut rec = Map::new();
        rec.insert("name".into(), json!("番A"));
        rec.insert("sid".into(), json!("sA"));
        online_keep(&store, &d, &rec, true);
        online_hide(&d, "sA", "番A", &[json!(2)], true);

        // 模拟两个写者分别卡在 fsync 中：持有两把写锁
        let _og = online_write_guard();
        let _hg = hide_write_guard();
        let d2 = d.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let st = online_state(&d2, "番A");
            let hf = hidden_for(&d2, "sA", "番A");
            let _ = tx.send((st, hf));
        });
        let (st, hf) = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("读不应被写锁阻塞");
        assert_eq!(st["kept"], true, "{st}");
        assert!(hf.contains_key(&2), "隐藏集应可读");
        let _ = std::fs::remove_dir_all(&d);
    }
}

pub(super) fn parse_object(body: &Bytes) -> Result<Map<String, Value>, Response> {
    if body.is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(m)) => Ok(m),
        _ => Err((
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"ok": false, "error": "请求体必须是 JSON 对象"})),
        )
            .into_response()),
    }
}

pub(super) fn q1(q: &std::collections::HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

/// `POST /api/anime/online/keep`
pub async fn post_online_keep(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    // `on` 缺省当 true（前端只在取消时才带 false）
    let on = b.get("on").and_then(Value::as_bool).unwrap_or(true);
    // 在线登记要读盘 + fsync 写回：放阻塞线程池，别卡 async worker。
    let store = Arc::clone(&st.store);
    let data_dir = st.data_dir.clone();
    let rec = b.clone();
    let out = match tokio::task::spawn_blocking(move || online_keep(&store, &data_dir, &rec, on)).await
    {
        Ok(v) => v,
        Err(e) => {
            return axum::Json(json!({"ok": false, "error": format!("内部错误：{e}")}))
                .into_response()
        }
    };
    // 新加入库的在线卡：空闲时提前把源、详情、季度备好。
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        if on {
            crate::onsrc_pick::enqueue_keep(&b);
        }
        st.sync.mark_dirty(true);
    }
    axum::Json(out).into_response()
}

