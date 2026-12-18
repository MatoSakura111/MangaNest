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
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string(doc).unwrap_or_else(|_| "{}".into());
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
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

pub(crate) fn stats_of(state: &AppState, srcid: &str, key: &str) -> (u64, u64) {
    disk_read(stats_cell(), "onsrc_stats.json", state, |doc| {
        let row = doc
            .get(format!("{srcid}|{key}"))
            .or_else(|| doc.get(key))
            .cloned()
            .unwrap_or_else(|| json!({}));
        (
            row.get("ok").and_then(Value::as_u64).unwrap_or(0),
            row.get("bad").and_then(Value::as_u64).unwrap_or(0),
        )
    })
}

pub(crate) fn stats_add(state: &AppState, srcid: &str, key: &str, ok: bool) {
    let key = key.trim();
    if key.is_empty() {
        return;
    }
    disk_with(stats_cell(), "onsrc_stats.json", state, |doc| {
        let full = format!("{srcid}|{key}");
        let mut good = doc[&full].get("ok").and_then(Value::as_u64).unwrap_or(0);
        let mut bad = doc[&full].get("bad").and_then(Value::as_u64).unwrap_or(0);
        if ok {
            good += 1;
        } else {
            bad += 1;
        }
        doc[&full] = json!({"ok": good, "bad": bad, "at": now_secs() as i64});
    });
}