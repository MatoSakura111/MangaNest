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

/// 阅读位置只留最近 N 本（出厂值；实际走 `config.progressLimit`）。
pub const PROGRESS_KEEP_DEF: usize = 10;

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

