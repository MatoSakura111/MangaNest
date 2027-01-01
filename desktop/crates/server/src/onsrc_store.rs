//! 在线源的内存缓存与落盘小文件。
//!
//! 只保存"上次搜到什么 / 哪条线路通不通 / 体检结论"，不含业务判断。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::onsrc_http::lock;
use crate::state::AppState;

fn mem() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static M: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn cache_get(key: &str, ttl: Duration) -> Option<Value> {
    let g = lock(mem());
    let (at, v) = g.get(key)?;
    if at.elapsed() < ttl {
        Some(v.clone())
    } else {
        None
    }
}

pub(crate) fn cache_put(key: &str, v: &Value) {
    let mut g = lock(mem());
    g.insert(key.to_string(), (Instant::now(), v.clone()));
    if g.len() > 300 {
        let mut keys: Vec<(String, Instant)> = g.iter().map(|(k, v)| (k.clone(), v.0)).collect();
        keys.sort_by_key(|(_, at)| *at);
        for (k, _) in keys.into_iter().take(80) {
            g.remove(&k);
        }
    }
}

pub(crate) struct DiskJson {
    path: PathBuf,
    doc: Value,
}

impl DiskJson {
    fn empty() -> Self {
        Self {
            path: PathBuf::new(),
            doc: json!({}),
        }
    }
}

fn read_json(path: &PathBuf) -> Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

fn write_json(path: &PathBuf, doc: &Value) {
    if let Err(e) = mh_core::atomic::atomic_json(path, doc, None) {
        tracing::error!(path = %path.display(), error = %e, "在线源缓存落盘失败");
    }
}

pub(crate) fn disk_with<T>(
    cell: &'static OnceLock<Mutex<DiskJson>>,
    name: &str,
    state: &AppState,
    f: impl FnOnce(&mut Value) -> T,
) -> T {
    let path = state.data_dir.join(name);
    let m = cell.get_or_init(|| Mutex::new(DiskJson::empty()));
    let mut g = lock(m);
    if g.path != path {
        g.doc = read_json(&path);
        g.path = path.clone();
    }
    let out = f(&mut g.doc);
    write_json(&path, &g.doc);
    out
}

/// 只读版本：`disk_with` 总会在闭包后写回，查成绩时不需要制造写盘。
pub(crate) fn disk_read<T>(
    cell: &'static OnceLock<Mutex<DiskJson>>,
    name: &str,
    state: &AppState,
    f: impl FnOnce(&Value) -> T,
) -> T {
    let path = state.data_dir.join(name);
    let m = cell.get_or_init(|| Mutex::new(DiskJson::empty()));
    let mut g = lock(m);
    if g.path != path {
        g.doc = read_json(&path);
        g.path = path.clone();
    }
    f(&g.doc)
}

fn map_cell() -> &'static OnceLock<Mutex<DiskJson>> {
    static C: OnceLock<Mutex<DiskJson>> = OnceLock::new();
    &C
}

fn stats_cell() -> &'static OnceLock<Mutex<DiskJson>> {
    static C: OnceLock<Mutex<DiskJson>> = OnceLock::new();
    &C
}

pub(crate) fn probe_cell() -> &'static OnceLock<Mutex<DiskJson>> {
    static C: OnceLock<Mutex<DiskJson>> = OnceLock::new();
    &C
}

fn map_sub(state: &AppState, srcid: &str) -> Value {
    disk_read(map_cell(), "anime_onsrc_map.json", state, |doc| {
        if let Some(sources) = doc.get("sources") {
            return sources.get(srcid).cloned().unwrap_or(Value::Null);
        }
        if srcid == "age" {
            return json!({
                "names": doc.get("names").cloned().unwrap_or_else(|| json!({})),
                "details": doc.get("details").cloned().unwrap_or_else(|| json!({})),
            });
        }
        Value::Null
    })
}

pub(crate) fn map_set(state: &AppState, srcid: &str, kind: &str, key: &str, val: Value) {
    disk_with(map_cell(), "anime_onsrc_map.json", state, |doc| {
        if doc.get("sources").is_none() {
            let legacy = json!({
                "names": doc.get("names").cloned().unwrap_or_else(|| json!({})),
                "details": doc.get("details").cloned().unwrap_or_else(|| json!({})),
            });
            *doc = json!({ "sources": { "age": legacy } });
        }
        if doc["sources"].get(srcid).is_none() {
            doc["sources"][srcid] = json!({"names": {}, "details": {}});
        }
        doc["sources"][srcid][kind][key] = val;
    });
}

pub(crate) fn map_hit(
    state: &AppState,
    srcid: &str,
    kind: &str,
    key: &str,
    ttl: Duration,
) -> Option<Value> {
    let sub = map_sub(state, srcid);
    let row = sub.get(kind)?.get(key)?;
    let at = row.get("at").and_then(Value::as_f64).unwrap_or(0.0);
    if now_secs() - at > ttl.as_secs_f64() {
        return None;
    }
    Some(row.clone())
}

pub(crate) use mh_core::clock::now_secs_f64 as now_secs;

/// 线路历史成绩的半衰期（秒）：每周权重减半，旧战绩不再永久主导排序。
pub(crate) const STATS_HALF_LIFE_SECS: f64 = 7.0 * 86400.0;

fn decay_factor(dt_secs: f64) -> f64 {
    if dt_secs <= 0.0 {
        1.0
    } else {
        0.5f64.powf(dt_secs / STATS_HALF_LIFE_SECS)
    }
}

fn stats_row_fields(row: Option<&Value>) -> (f64, f64, f64) {
    match row {
        Some(r) => (
            r.get("ok").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
            r.get("bad").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
            r.get("at").and_then(Value::as_f64).unwrap_or(0.0),
        ),
        None => (0.0, 0.0, 0.0),
    }
}

fn stats_row_for<'a>(doc: &'a Value, srcid: &str, key: &str) -> Option<&'a Value> {
    doc.get(format!("{srcid}|{key}")).or_else(|| doc.get(key))
}

/// 把旧成绩按 `at` → `now` 衰减后再计入本次结果；`at <= 0` 的旧格式不衰减。
pub(crate) fn stats_bump(ok: f64, bad: f64, at: f64, success: bool, now: f64) -> (f64, f64) {
    let f = if at > 0.0 {
        decay_factor(now - at)
    } else {
        1.0
    };
    let mut good = ok.max(0.0) * f;
    let mut fail = bad.max(0.0) * f;
    if success {
        good += 1.0;
    } else {
        fail += 1.0;
    }
    (good, fail)
}

/// 衰减分：无历史或历史衰减殆尽 = 0.5；拉普拉斯平滑避免单次成败极端化，极小次数微调用于稳定同分。
pub(crate) fn stats_score_fields(ok: f64, bad: f64, at: f64, now: f64) -> f64 {
    let f = if at > 0.0 {
        decay_factor(now - at)
    } else {
        1.0
    };
    let g = ok.max(0.0) * f;
    let b = bad.max(0.0) * f;
    if g + b <= 1e-9 {
        return 0.5;
    }
    (g + 0.5) / (g + b + 1.0) + 0.0001 * g
}

/// 原始计数（兼容旧 `onsrc_stats.json` 的 ok/bad/at 结构），浮点衰减值四舍五入为整数。
pub(crate) fn stats_of(state: &AppState, srcid: &str, key: &str) -> (u64, u64) {
    disk_read(stats_cell(), "onsrc_stats.json", state, |doc| {
        let (ok, bad, _) = stats_row_fields(stats_row_for(doc, srcid, key));
        (ok.round() as u64, bad.round() as u64)
    })
}

/// 给线路排序用的衰减分（`now` 注入便于测试）。
pub(crate) fn stats_score_at(state: &AppState, srcid: &str, key: &str, now: f64) -> f64 {
    disk_read(stats_cell(), "onsrc_stats.json", state, |doc| {
        let (ok, bad, at) = stats_row_fields(stats_row_for(doc, srcid, key));
        stats_score_fields(ok, bad, at, now)
    })
}

pub(crate) fn stats_add(state: &AppState, srcid: &str, key: &str, ok: bool) {
    stats_add_at(state, srcid, key, ok, now_secs());
}

pub(crate) fn stats_add_at(state: &AppState, srcid: &str, key: &str, ok: bool, now: f64) {
    let key = key.trim();
    if key.is_empty() {
        return;
    }
    disk_with(stats_cell(), "onsrc_stats.json", state, |doc| {
        let full = format!("{srcid}|{key}");
        let (old_ok, old_bad, at) = stats_row_fields(doc.get(&full));
        let (good, fail) = stats_bump(old_ok, old_bad, at, ok, now);
        doc[&full] = json!({"ok": good, "bad": fail, "at": now});
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn tmp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let id = SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "mh-onsrc-store-{tag}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tmp_state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let dir = tmp_dir(tag);
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            Hub::real(),
        );
        (st, dir)
    }

    fn tmp_files(dir: &PathBuf) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp"))
            .collect()
    }

    fn global_store_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn mem_cache_put_get_and_ttl_expiry() {
        let key = format!("onsrc-store-unit-ttl-{}", std::process::id());
        assert!(cache_get(&key, Duration::from_secs(60)).is_none());
        cache_put(&key, &json!({"title": "测试番"}));
        assert_eq!(
            cache_get(&key, Duration::from_secs(60)),
            Some(json!({"title": "测试番"}))
        );
        assert!(cache_get(&key, Duration::ZERO).is_none());
    }

    #[test]
    fn mem_cache_evicts_oldest_when_over_limit() {
        let _g = global_store_lock();
        let prefix = format!("onsrc-evict-{}-", std::process::id());
        for i in 0..320 {
            cache_put(&format!("{prefix}{i}"), &json!(i));
            // 保证前几项和后几项的 Instant 单调可区分
            if i == 0 {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        assert!(
            cache_get(&format!("{prefix}0"), Duration::from_secs(60)).is_none(),
            "超过 300 条后最早写入的键应当被淘汰"
        );
        assert_eq!(
            cache_get(&format!("{prefix}319"), Duration::from_secs(60)),
            Some(json!(319)),
            "最新写入的键应当保留"
        );
    }

    #[test]
    fn read_json_handles_missing_corrupt_and_non_object() {
        let dir = tmp_dir("read-json");
        let missing = dir.join("missing.json");
        assert_eq!(read_json(&missing), json!({}));

        let corrupt = dir.join("corrupt.json");
        std::fs::write(&corrupt, b"{broken json").unwrap();
        assert_eq!(read_json(&corrupt), json!({}));

        let array = dir.join("array.json");
        std::fs::write(&array, b"[1, 2, 3]").unwrap();
        assert_eq!(read_json(&array), json!({}));

        let scalar = dir.join("scalar.json");
        std::fs::write(&scalar, b"\"hello\"").unwrap();
        assert_eq!(read_json(&scalar), json!({}));

        let valid = dir.join("valid.json");
        std::fs::write(&valid, r#"{"k":"中文"}"#).unwrap();
        assert_eq!(read_json(&valid), json!({"k": "中文"}));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_json_roundtrip_leaves_no_tmp_files() {
        let dir = tmp_dir("write-json");
        let path = dir.join("cache.json");
        let v1 = json!({"a": 1, "name": "第一版"});
        let v2 = json!({"a": 2, "name": "第二版"});

        write_json(&path, &v1);
        assert_eq!(read_json(&path), v1);
        assert!(tmp_files(&dir).is_empty(), "落盘后不应残留 .tmp 文件");

        write_json(&path, &v2);
        assert_eq!(read_json(&path), v2);
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["cache.json".to_string()]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_read_does_not_create_file_and_disk_with_reloads_on_dir_switch() {
        static CELL: OnceLock<Mutex<DiskJson>> = OnceLock::new();
        let (st1, dir1) = tmp_state("disk-1");
        let (st2, dir2) = tmp_state("disk-2");
        let name = "sample.json";

        // 缺失文件默认空对象，且 disk_read 不应制造写盘
        let empty = disk_read(&CELL, name, &st1, |doc| doc.clone());
        assert_eq!(empty, json!({}));
        assert!(!dir1.join(name).exists(), "disk_read 不应创建文件");

        // disk_with 原子写入且无 .tmp 残留
        disk_with(&CELL, name, &st1, |doc| {
            doc["origin"] = json!("dir1");
        });
        assert!(dir1.join(name).is_file());
        assert!(tmp_files(&dir1).is_empty());

        // 切到另一目录且该目录文件已损坏 -> 优雅回退 {}
        std::fs::write(dir2.join(name), b"not-json").unwrap();
        let after_corrupt = disk_read(&CELL, name, &st2, |doc| doc.clone());
        assert_eq!(after_corrupt, json!({}));

        // 切回 dir1 -> 重新加载之前落盘的内容
        let reloaded = disk_read(&CELL, name, &st1, |doc| doc.clone());
        assert_eq!(reloaded, json!({"origin": "dir1"}));

        let _ = std::fs::remove_dir_all(&dir1);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn map_set_migrates_legacy_and_map_hit_respects_ttl() {
        let _g = global_store_lock();
        let (st, dir) = tmp_state("map");
        let legacy = json!({
            "names": {"旧番": {"id": "123", "at": now_secs()}},
            "details": {"123": {"ep": 12, "at": now_secs()}}
        });
        std::fs::write(
            dir.join("anime_onsrc_map.json"),
            serde_json::to_vec(&legacy).unwrap(),
        )
        .unwrap();

        // 迁移前读 age 走旧结构，读其他源为 None
        assert!(map_hit(&st, "age", "names", "旧番", Duration::from_secs(60)).is_some());
        assert!(map_hit(&st, "girigiri", "names", "旧番", Duration::from_secs(60)).is_none());

        // 写入新源时触发 legacy 迁入 sources.age
        map_set(
            &st,
            "girigiri",
            "names",
            "新番",
            json!({"id": "456", "at": now_secs()}),
        );
        assert!(map_hit(&st, "age", "names", "旧番", Duration::from_secs(60)).is_some());
        assert_eq!(
            map_hit(&st, "girigiri", "names", "新番", Duration::from_secs(60))
                .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string)),
            Some("456".to_string())
        );

        // 过期条目不应命中
        map_set(
            &st,
            "girigiri",
            "names",
            "过期番",
            json!({"id": "789", "at": now_secs() - 120.0}),
        );
        assert!(map_hit(&st, "girigiri", "names", "过期番", Duration::from_secs(60)).is_none());
        assert!(tmp_files(&dir).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stats_add_counts_fallback_and_ignores_blank_key() {
        let _g = global_store_lock();
        let (st, dir) = tmp_state("stats");

        stats_add(&st, "girigiri", "   ", true);
        assert!(
            !dir.join("onsrc_stats.json").exists(),
            "空白键不应写入统计文件"
        );

        // 旧版裸键回退读取
        std::fs::write(
            dir.join("onsrc_stats.json"),
            br#"{"legacy.example":{"ok":3,"bad":1}}"#,
        )
        .unwrap();
        assert_eq!(stats_of(&st, "age", "legacy.example"), (3, 1));

        // 写入带源前缀的键后优先读前缀键
        stats_add(&st, "age", "legacy.example", true);
        stats_add(&st, "age", "legacy.example", false);
        assert_eq!(stats_of(&st, "age", "legacy.example"), (1, 1));
        assert_eq!(stats_of(&st, "mxdm", "legacy.example"), (3, 1));
        assert_eq!(stats_of(&st, "mxdm", "missing"), (0, 0));
        assert!(tmp_files(&dir).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stats_decay_pure_functions_use_injected_time() {
        let half = STATS_HALF_LIFE_SECS;
        let (ok, bad) = stats_bump(10.0, 4.0, 1000.0, false, 1000.0 + half);
        assert!((ok - 5.0).abs() < 1e-9);
        assert!((bad - 3.0).abs() < 1e-9);
        // 无时间戳的旧版数据不衰减
        assert_eq!(
            stats_bump(3.0, 1.0, 0.0, true, 2_000_000_000.0),
            (4.0, 1.0)
        );
        // 分数：无历史 0.5；近期失败低分；久远失败衰减回中性；近期成功高于中性
        let now = 2_000_000_000.0;
        assert_eq!(stats_score_fields(0.0, 0.0, 0.0, now), 0.5);
        let recent_bad = stats_score_fields(0.0, 1.0, now - 60.0, now);
        let old_bad = stats_score_fields(0.0, 1.0, now - 60.0 * 86400.0, now);
        let recent_ok = stats_score_fields(1.0, 0.0, now - 60.0, now);
        assert!(recent_bad < old_bad);
        assert!((old_bad - 0.5).abs() < 0.05);
        assert!(recent_ok > 0.5);
        // 久到完全衰减后回到中性 0.5
        assert_eq!(
            stats_score_fields(0.0, 1000.0, now - 100.0 * half, now),
            0.5
        );
    }

    #[test]
    fn stats_add_at_decays_previous_counts_and_reads_legacy_rows() {
        let _g = global_store_lock();
        let (st, dir) = tmp_state("stats-decay");
        let base = 1_700_000_000.0;
        std::fs::write(
            dir.join("onsrc_stats.json"),
            br#"{"legacy.example":{"ok":3,"bad":1}}"#,
        )
        .unwrap();
        assert_eq!(stats_of(&st, "age", "legacy.example"), (3, 1));

        stats_add_at(&st, "girigiri", "line-a", true, base);
        stats_add_at(&st, "girigiri", "line-a", false, base + STATS_HALF_LIFE_SECS);
        let doc: Value =
            serde_json::from_slice(&std::fs::read(dir.join("onsrc_stats.json")).unwrap())
                .unwrap();
        let row = &doc["girigiri|line-a"];
        assert!((row["ok"].as_f64().unwrap() - 0.5).abs() < 1e-9);
        assert!((row["bad"].as_f64().unwrap() - 1.0).abs() < 1e-9);
        assert_eq!(row["at"].as_f64(), Some(base + STATS_HALF_LIFE_SECS));

        // 衰减分随注入时间滑向中性
        let at = base + STATS_HALF_LIFE_SECS;
        let score_then = stats_score_at(&st, "girigiri", "line-a", at);
        let score_later = stats_score_at(&st, "girigiri", "line-a", at + 30.0 * STATS_HALF_LIFE_SECS);
        assert!(score_then < score_later);
        assert!((score_later - 0.5).abs() < 0.01);

        // 同一时刻连续记两次 → 原始计数 (1,1)，旧版裸键仍可回退读取
        stats_add_at(&st, "girigiri", "fresh", true, base);
        stats_add_at(&st, "girigiri", "fresh", false, base);
        assert_eq!(stats_of(&st, "girigiri", "fresh"), (1, 1));
        assert_eq!(stats_of(&st, "mxdm", "legacy.example"), (3, 1));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_cell_returns_same_static_instance() {
        assert!(std::ptr::eq(probe_cell(), probe_cell()));
    }
}