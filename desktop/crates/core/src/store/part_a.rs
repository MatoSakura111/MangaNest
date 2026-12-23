use super::*;

/// 前端 `core.js` 的 FIELDS + 设置页收集的三个键。
/// **缺任何一个，设置页回填就是空白**，用户会以为"设置丢了"。
pub const DEFAULT_KEYS: &[(&str, Value)] = &[
    ("mangaRoot", Value::Null),      // 字符串，下面单独填
    ("downloadRoot", Value::Null),
    ("tgChannelId", Value::Null),
    ("telegraphToken", Value::Null),
    ("tgBotToken", Value::Null),
    ("workersBase", Value::Null),
    ("stores", Value::Null),
    ("channelRules", Value::Null),
    ("defaultStore", Value::Null),
    ("httpProxy", Value::Null),
    ("relayBase", Value::Null),
    ("maxImagesPerPage", Value::Null),
    ("pageBudgetBytes", Value::Null),
    ("batchGapSec", Value::Null),
    ("uploadConcurrency", Value::Null),
    ("minSendIntervalSec", Value::Null),
    ("verifyConcurrency", Value::Null),
    ("archiveMode", Value::Null),
    ("readingPref", Value::Null),
    ("startTab", Value::Null),
    ("hiddenBooks", Value::Null),
    ("libSets", Value::Null),
    ("bg", Value::Null),
];

/// 一条 Telegram 库的字段 / 一条 S3 库的字段。
pub const TG_FIELDS: &[&str] = &["chatId", "botToken", "workersBase"];

pub const S3_FIELDS: &[&str] = &[
    "endpoint", "region", "bucket", "accessKey", "secretKey", "publicBase", "prefix",
    "cfToken", "cfAccount",
];

/// 只打码、且"留空 = 不改动"的字段（其余字段留空 = 真的清掉）。
pub const SECRET_FIELDS: &[&str] = &["botToken", "secretKey", "accessKey", "cfToken"];

/// **落盘要加密**的顶层键。注意与 `SECRET_FIELDS` 不是同一份：
/// 上面那四个是"库那一行里的字段名"，这里是配置自己的键。
pub const SEAL_TOP: &[&str] = &["tgBotToken", "telegraphToken"];

/// 密钥只回打码值。界面拿它当"已保存"的凭据，**原样送回来**表示"不改动"。
pub fn mask_secret(v: &str) -> String {
    let v = v.trim();
    if v.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = v.chars().collect();
    if chars.len() <= 12 {
        let tail: String = chars[chars.len().saturating_sub(4)..].iter().collect();
        format!("…{tail}")
    } else {
        let head: String = chars[..6].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}…{tail}")
    }
}

/// 前端把打码值原样送回来时，用这个认出来。
pub fn is_masked(v: &str) -> bool {
    v.contains('…')
}

/// `/api/config` 返回给客户端的安全视图：密钥只出打码值（键集合与原版完全一致，不加额外键）。
/// 覆盖范围与 `sealed_for_disk` 落盘加密清单完全一致（顶层 `SEAL_TOP`、`stores` 的
/// `SECRET_FIELDS`、`webdavMounts` 的 `password`）。
pub fn mask_config_for_client(cfg: &Map<String, Value>) -> Map<String, Value> {
    let mut doc = cfg.clone();
    for k in SEAL_TOP {
        let plain = s(doc.get(*k));
        doc.insert((*k).into(), json!(mask_secret(&plain)));
    }
    if let Some(Value::Array(rows)) = doc.get("stores").cloned() {
        let masked: Vec<Value> = rows
            .into_iter()
            .map(|row| {
                let mut m = match row { Value::Object(m) => m, other => return other };
                for f in SECRET_FIELDS {
                    let plain = s(m.get(*f));
                    m.insert((*f).into(), json!(mask_secret(&plain)));
                }
                Value::Object(m)
            })
            .collect();
        doc.insert("stores".into(), Value::Array(masked));
    }
    if let Some(Value::Array(mounts)) = doc.get("webdavMounts").cloned() {
        let masked: Vec<Value> = mounts
            .into_iter()
            .map(|row| {
                let mut m = match row { Value::Object(m) => m, other => return other };
                let plain = s(m.get("password"));
                m.insert("password".into(), json!(mask_secret(&plain)));
                Value::Object(m)
            })
            .collect();
        doc.insert("webdavMounts".into(), Value::Array(masked));
    }
    doc
}

/// `/api/config` POST 合并前把打码值/留空还原为 `current` 里的真密钥。
/// 契约与 `/api/channels` 一致：打码（含 `…`）或空串 = 不改动；非空新值 = 覆盖。
/// 返回的是交给 `save_config` 的合并 patch（保留原值时不往 patch 塞冗余键）。
pub fn restore_config_secrets(patch: &Map<String, Value>, current: &Map<String, Value>) -> Map<String, Value> {
    let mut out = patch.clone();
    for k in SEAL_TOP {
        if out.contains_key(*k) {
            let v = s(out.get(*k));
            if v.is_empty() || is_masked(&v) {
                out.remove(*k);
            } else {
                out.insert((*k).into(), json!(v));
            }
        }
    }
    if let Some(Value::Array(in_rows)) = out.get("stores").cloned() {
        let cur_rows = current.get("stores").and_then(Value::as_array).cloned().unwrap_or_default();
        let rows: Vec<Value> = in_rows
            .into_iter()
            .enumerate()
            .map(|(i, row)| {
                let mut m = match row { Value::Object(m) => m, other => return other };
                let key = s(m.get("key"));
                let old = cur_rows
                    .iter()
                    .find(|r| !key.is_empty() && s(r.get("key")) == key)
                    .or_else(|| cur_rows.get(i));
                if let Some(old) = old {
                    for f in SECRET_FIELDS {
                        let v = s(m.get(*f));
                        if v.is_empty() || is_masked(&v) {
                            m.insert((*f).into(), old.get(*f).cloned().unwrap_or(Value::Null));
                        }
                    }
                }
                Value::Object(m)
            })
            .collect();
        out.insert("stores".into(), Value::Array(rows));
    }
    if let Some(Value::Array(in_mounts)) = out.get("webdavMounts").cloned() {
        let cur_mounts = current.get("webdavMounts").and_then(Value::as_array).cloned().unwrap_or_default();
        let mounts: Vec<Value> = in_mounts
            .into_iter()
            .enumerate()
            .map(|(i, row)| {
                let mut m = match row { Value::Object(m) => m, other => return other };
                let id = s(m.get("id"));
                let url = s(m.get("url"));
                let old = cur_mounts
                    .iter()
                    .find(|r| !id.is_empty() && s(r.get("id")) == id)
                    .or_else(|| cur_mounts.iter().find(|r| !url.is_empty() && s(r.get("url")) == url))
                    .or_else(|| cur_mounts.get(i));
                let v = s(m.get("password"));
                if v.is_empty() || is_masked(&v) {
                    if let Some(old) = old {
                        m.insert("password".into(), old.get("password").cloned().unwrap_or(json!("")));
                    }
                }
                Value::Object(m)
            })
            .collect();
        out.insert("webdavMounts".into(), Value::Array(mounts));
    }
    out
}

pub fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string().trim().to_string(),
    }
}

/// 最小/出厂窗口尺寸（逻辑像素）。
pub const MIN_W: u32 = 1163;

pub const MIN_H: u32 = 766;

pub const DEF_W: u32 = 1683;

pub const DEF_H: u32 = 888;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WinGeom {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub maxed: bool,
    pub full: bool,
    pub scale: f64,
}

pub fn win_geom2_from(cfg: &Map<String, Value>) -> Option<WinGeom> {
    let g = cfg.get("winGeom2")?.as_object()?;
    if g.get("v").and_then(Value::as_i64).unwrap_or(0) < 2 {
        return None;
    }
    let num_i = |k: &str| g.get(k).and_then(Value::as_i64);
    let num_f = |k: &str| g.get(k).and_then(Value::as_f64);
    let (x, y) = (num_i("x").unwrap_or(0), num_i("y").unwrap_or(0));
    let w = num_i("w")?;
    let h = num_i("h")?;
    if w <= 0 || h <= 0 {
        return None;
    }
    Some(WinGeom {
        x: x as i32,
        y: y as i32,
        w: w as u32,
        h: h as u32,
        maxed: g.get("max").and_then(Value::as_bool).unwrap_or(false),
        full: g.get("full").and_then(Value::as_bool).unwrap_or(false),
        scale: num_f("scale").filter(|v| *v > 0.1).unwrap_or(1.0),
    })
}

pub fn start_size_from(cfg: &Map<String, Value>) -> (u32, u32) {
    match win_geom2_from(cfg) {
        Some(g) => (g.w.max(MIN_W), g.h.max(MIN_H)),
        None => (DEF_W, DEF_H),
    }
}

/// 出厂值（与现版 `DEFAULTS` 逐键一致）。
pub fn defaults() -> Map<String, Value> {
    let mut m = Map::new();
    let mut put = |k: &str, v: Value| {
        m.insert(k.to_string(), v);
    };
    put("mangaRoot", json!(""));
    put("downloadRoot", json!(""));
    put("tgChannelId", json!(""));
    put("telegraphToken", json!(""));
    put("tgBotToken", json!(""));
    put("workersBase", json!(""));
    put("stores", json!([]));
    put("channelRules", json!({}));
    put("defaultStore", json!("main"));
    put("httpProxy", json!(""));
    put("relayBase", json!(""));
    put("maxImagesPerPage", json!(0));
    put("pageBudgetBytes", json!(0));
    put("batchGapSec", json!(1));
    put("uploadConcurrency", json!(3));
    put("minSendIntervalSec", json!(1));
    put("verifyConcurrency", json!(2));
    put("archiveMode", json!("split"));
    put("readingPref", json!("local"));
    put("startTab", json!("lib"));
    put("hiddenBooks", json!([]));
    put("libSets", json!([]));
    put("bg", json!(""));
    m
}

/// 把配置里的 `stores` 规整成列表（纯读，不写回）。
///
/// 兼容 只有 `tgChannelId/tgBotToken/workersBase` 一套的老配置：
/// 合成一条 `main`，所以老用户升级后打开设置页看到的就是自己原来的频道。
pub fn normalize_stores(cfg: &Map<String, Value>) -> Vec<Map<String, Value>> {
    let mut out = Vec::new();
    if let Some(Value::Array(rows)) = cfg.get("stores") {
        for (i, e) in rows.iter().enumerate() {
            let Some(e) = e.as_object() else { continue };
            let provider = {
                let p = s(e.get("provider"));
                if p.is_empty() { "telegram".to_string() } else { p }
            };
            let key = {
                let k = s(e.get("key"));
                if k.is_empty() { format!("st{}", i + 1) } else { k }
            };
            let mut row = Map::new();
            row.insert("key".into(), json!(key));
            let label = {
                let l = s(e.get("label"));
                if l.is_empty() { key.clone() } else { l }
            };
            row.insert("label".into(), json!(label));
            row.insert(
                "provider".into(),
                json!(if provider == "s3" { "s3" } else { "telegram" }),
            );
            row.insert(
                "kind".into(),
                json!(if s(e.get("kind")) == "files" { "files" } else { "pages" }),
            );
            if provider == "s3" {
                for f in S3_FIELDS {
                    row.insert((*f).into(), json!(s(e.get(*f))));
                }
                if s(row.get("region")).is_empty() {
                    row.insert("region".into(), json!("auto"));
                }
                if s(row.get("prefix")).is_empty() {
                    row.insert("prefix".into(), json!("mh"));
                }
                let quota = e
                    .get("quotaGB")
                    .and_then(Value::as_f64)
                    .or_else(|| s(e.get("quotaGB")).parse::<f64>().ok())
                    .unwrap_or(0.0);
                row.insert("quotaGB".into(), json!(quota));
            } else {
                for f in TG_FIELDS {
                    row.insert((*f).into(), json!(s(e.get(*f))));
                }
            }
            out.push(row);
        }
    }

    if out.is_empty() {
        let chat = s(cfg.get("tgChannelId"));
        let tok = s(cfg.get("tgBotToken"));
        let wb = s(cfg.get("workersBase"));
        if !chat.is_empty() || !tok.is_empty() || !wb.is_empty() {
            let mut row = Map::new();
            row.insert("key".into(), json!("main"));
            row.insert("label".into(), json!("Telegram"));
            row.insert("provider".into(), json!("telegram"));
            row.insert("kind".into(), json!("pages"));
            row.insert("chatId".into(), json!(chat));
            row.insert("botToken".into(), json!(tok));
            row.insert("workersBase".into(), json!(wb));
            out.push(row);
        }
    }
    out
}

#[derive(Default)]
pub(super) struct Inner {
    pub(super) cfg: Option<Arc<Map<String, Value>>>,
    pub(super) pg: Option<Arc<Value>>,
    pub(super) issues: HashMap<String, Issue>,
}

pub struct Store {
    pub(super) data_dir: PathBuf,
    pub(super) inner: RwLock<Inner>,
    pub(super) write_lock: Mutex<()>,
    pub(super) restored_pending_restart: std::sync::atomic::AtomicBool,
}

