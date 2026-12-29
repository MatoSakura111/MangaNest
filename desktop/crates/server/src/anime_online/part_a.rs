use super::*;

/// 写这些账本要串行（都是"读整份 → 改 → 写回"）。
pub(super) static LOCK: Mutex<()> = Mutex::new(());

pub(super) fn lock() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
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

/// 读 `anime_online.json` 的 `{items: {...}}`。
pub(super) fn online_all(data_dir: &Path) -> Map<String, Value> {
    read_online_doc(data_dir).0
}

pub(super) fn write_items(path: &Path, key: &str, items: &Map<String, Value>) -> Result<(), String> {
    let doc = json!({ key: Value::Object(items.clone()) });
    mh_core::atomic::atomic_json(path, &doc, Some(1)).map_err(|e| format!("写不进去：{e}"))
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
        let _g = lock();
        let (mut data, mut tombstones) = read_online_doc(data_dir);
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
            data.remove(&k);
            tombstones.insert(k.clone(), json!({"deleted_at": now_ts()}));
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
            let f = mh_core::anime::safe_folder(&name);
            let folder = if f.is_empty() { name.clone() } else { f };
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
        let f = mh_core::anime::safe_folder(&name);
        let folder = if f.is_empty() { name.clone() } else { f };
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
    let _g = lock();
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

pub(super) fn hide_all(data_dir: &Path) -> Map<String, Value> {
    std::fs::read(data_dir.join(HIDE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("by").and_then(Value::as_object).cloned())
        .unwrap_or_default()
}

/// `GET /api/anime/online/hidden?sid=&name=` —— 被隐藏的集号（升序）。
pub fn online_hidden(data_dir: &Path, sid: &str, name: &str) -> Vec<u64> {
    let k = hide_key(sid, name);
    if k.is_empty() {
        return Vec::new();
    }
    let _g = lock();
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

    let _g = lock();
    let mut data = hide_all(data_dir);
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
    let _g = lock();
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
    let out = online_keep(&st.store, &st.data_dir, &b, on);
    // 新加入库的在线卡：空闲时提前把源、详情、季度备好。
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        if on {
            crate::onsrc_pick::enqueue_keep(&b);
        }
        st.sync.mark_dirty(true);
    }
    axum::Json(out).into_response()
}

