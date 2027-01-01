//! 本地数据备份 / 恢复 / 体检。
//!
//! 和现版 `dataguard.py` 同一套口径：
//! - 只管**账本和配置**（config / index / progress / meta / anime / anime_online / ...），
//!   可重建的缓存不进包；
//! - 备份是 `data/backups/mh-data-<时间>[-note].zip`，常规包最多留 10 份，
//!   `pre-restore` / `before-snapshot` 安全包单独预留、不被常规滚动挤掉；
//! - 恢复前先给"当前状态"再打一份包 —— 恢复本身也是会覆盖数据的动作。
//!
//! 为什么要做：`atomic.rs` 只保证"写坏不吞"，但用户手滑删了/改坏了 JSON，
//! 或者想退回到前天那本账，只有打包备份能救。

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::atomic;

/// 体检 / 恢复要管的账本：`(名字, 是否必需)`。
///
/// DS-15：不再只有 config/index/progress/meta —— `anime.json` / `anime_online.json`
/// / `anime_online_hide.json` / `anime_scores.json` / `recycle_state.json`
/// / `onsrc_pick.json` / `sync_state.json` 都要纳入体检与恢复校验。
/// **不存在的账本不算坏**（`required=false` 时缺失只标记 exists=false，不产生 issue）。
pub const MANAGED: &[(&str, bool)] = &[
    ("config.json", true),
    ("index.json", false),
    ("progress.json", false),
    ("meta.json", false),
    ("anime.json", false),
    ("anime_online.json", false),
    ("anime_online_hide.json", false),
    ("anime_scores.json", false),
    ("recycle_state.json", false),
    ("onsrc_pick.json", false),
    ("sync_state.json", false),
];
/// 备份目录（在 data 下）。
pub const BACKUP_DIR: &str = "backups";
const BACKUP_PREFIX: &str = "mh-data-";
const BACKUP_KEEP: usize = 10;
/// 安全包（`pre-restore` / `before-snapshot`）额外预留的槽位，不与常规包同池硬挤。
const SAFE_KEEP: usize = 5;
const MANIFEST: &str = "_backup_manifest.json";

/// 自动备份：启动首延迟后开始，之后每 6h 一次；账本 mtime 变化 ≥10min 防抖再补一次。
const AUTO_INTERVAL_SECS: u64 = 6 * 3600;
const AUTO_MTIME_DEBOUNCE_SECS: u64 = 10 * 60;

/// 这些顶层目录/文件是可重建的缓存或运行时暂存，不进备份。
const SKIP_TOP: &[&str] = &[
    "logs",
    "tmp",
    "tgcache",
    "thumbs",
    "readcache",
    "imgcache",
    "anime_covers",
    "cache",
    BACKUP_DIR,
    "btengine",
    "split_open",
];
/// `online/cache` 是缓存（图片）；`.restore-staging-*` / `.sync-staging-*` 是恢复/快照
/// 事务的运行时暂存目录，都不该被扫进备份。
const SKIP_PREFIX: &[&str] = &["online/cache", ".restore-staging", ".sync-staging"];

fn stamp() -> String {
    // 只用于文件名：`%Y%m%d-%H%M%S` 的等价物（不引 chrono，按 UTC 秒算）
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (y, mo, d, h, mi, s) = civil(secs as i64);
    format!("{y:04}{mo:02}{d:02}-{h:02}{mi:02}{s:02}")
}

/// 秒 → (年, 月, 日, 时, 分, 秒)，UTC。
fn civil(secs: i64) -> (i64, i64, i64, i64, i64, i64) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = crate::clock::civil_from_days(days);
    (y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

fn file_stamp(path: &Path) -> String {
    let Ok(md) = std::fs::metadata(path) else {
        return String::new();
    };
    let secs = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let (y, mo, d, h, mi, s) = civil(secs);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}")
}

fn mtime_secs(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn is_ledger(base: &str) -> bool {
    MANAGED.iter().any(|(m, _)| *m == base)
}

/// 一个 JSON 文件"能不能正常读"。返回 `(issues, row)`。
fn inspect(data: &Path, name: &str, required: bool) -> (Vec<String>, Value) {
    let p = data.join(name);
    let mut issues = Vec::new();
    if !p.is_file() {
        if required {
            issues.push(format!("{name} 缺失"));
        }
        return (
            issues,
            json!({"name": name, "required": required, "exists": false,
                   "valid": false, "bytes": 0, "at": ""}),
        );
    }
    let bytes = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
    let valid = match std::fs::read(&p) {
        Ok(raw) => serde_json::from_slice::<Value>(&raw)
            .map(|v| shape_ok(name, &v))
            .unwrap_or(false),
        Err(_) => false,
    };
    if !valid {
        issues.push(format!("{name} 无法解析"));
    }
    (
        issues,
        json!({"name": name, "required": required, "exists": true,
               "valid": valid, "bytes": bytes, "at": file_stamp(&p)}),
    )
}

/// 每类账本的最低结构要求（`{"books":{}}` 这种空壳也算合法）。
fn shape_ok(name: &str, v: &Value) -> bool {
    match name {
        "index.json" => v.get("books").map(Value::is_object).unwrap_or(false),
        "progress.json" => v.get("progress").map(Value::is_object).unwrap_or(false),
        "anime_online.json" => {
            v.is_object() && v.get("items").map(Value::is_object).unwrap_or(true)
        }
        "anime.json" => {
            v.is_object()
                && [
                    "watch",
                    "seen",
                    "onlineWatch",
                    "seriesDone",
                    "resumeHidden",
                    "resumePinned",
                ]
                .iter()
                .all(|k| {
                    v.get(*k)
                        .map(|x| x.is_object() || x.is_array())
                        .unwrap_or(true)
                })
        }
        _ => v.is_object(),
    }
}

/// `GET /api/data/health` 的主体。
pub fn health(data: &Path) -> Value {
    let mut rows = Vec::new();
    let mut issues = Vec::new();
    for (name, required) in MANAGED {
        let (mut i, row) = inspect(data, name, *required);
        issues.append(&mut i);
        rows.push(row);
    }
    let backups = list_backups(data);
    json!({
        "ok": issues.is_empty(),
        "dataDir": data.to_string_lossy(),
        // 体检时间 = **现在**（以前误用了 config.json 的 mtime，用户会以为"上次检查是昨天"）
        "checkedAt": crate::clock::ymd_hms(),
        "files": rows,
        "issues": issues,
        "backups": backups,
        "backupCount": backups.len(),
    })
}

/// 读一个备份 zip 内的 `_backup_manifest.json`（读不到/坏包返回 None）。
fn read_backup_manifest(path: &Path) -> Option<Value> {
    let f = File::open(path).ok()?;
    let mut zf = zip::ZipArchive::new(f).ok()?;
    let mut mf = zf.by_name(MANIFEST).ok()?;
    let mut s = String::new();
    mf.read_to_string(&mut s).ok()?;
    serde_json::from_str::<Value>(&s).ok()
}

/// 该备份是否为 degraded（坏账本/读失败/必需缺失）包：读 zip 内 manifest 的 `degraded` 字段。
fn is_degraded_zip(path: &Path) -> bool {
    read_backup_manifest(path)
        .and_then(|m| m.get("degraded").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// 备份文件列表（新的在前）。`degraded` 标记坏账本包，供 list/恢复接口提示。
pub fn list_backups(data: &Path) -> Vec<Value> {
    let dir = data.join(BACKUP_DIR);
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out: Vec<Value> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with(BACKUP_PREFIX) || !name.ends_with(".zip") {
                return None;
            }
            let md = e.metadata().ok()?;
            Some(json!({
                "name": name,
                "bytes": md.len(),
                "at": file_stamp(&e.path()),
                "degraded": is_degraded_zip(&e.path()),
            }))
        })
        .collect();
    out.sort_by(|a, b| {
        b["name"]
            .as_str()
            .unwrap_or("")
            .cmp(a["name"].as_str().unwrap_or(""))
    });
    out
}

/// 收集要进包的文件（相对路径），跳过缓存。
fn collect(data: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    walk(data, data, &mut out);
    out
}

fn walk(data: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut ents: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    ents.sort();
    for p in ents {
        let rel = match p.strip_prefix(data) {
            Ok(r) => r.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if dir == data {
            let top = rel.to_lowercase();
            if SKIP_TOP.iter().any(|s| s.eq_ignore_ascii_case(&top)) {
                continue;
            }
        }
        if SKIP_PREFIX.iter().any(|s| rel.to_lowercase().starts_with(s)) {
            continue;
        }
        if p.is_dir() {
            walk(data, &p, out);
        } else if p.is_file() {
            // 排除 `<file>.prev` 临时兼容副本：恢复/回滚留下的回滚副本不该打进备份包。
            let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if fname.ends_with(".prev") {
                continue;
            }
            out.push(p);
        }
    }
}

fn base_of(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

/// 对账本做解析 + 结构校验。返回 Err(原因) 时该账本不得入包。
fn validate_ledger(base: &str, blob: &[u8]) -> Result<(), String> {
    let v: Value = serde_json::from_slice(blob).map_err(|e| format!("解析失败：{e}"))?;
    if !shape_ok(base, &v) {
        return Err("结构不符".into());
    }
    Ok(())
}

fn ledger_count(base: &str, blob: &[u8]) -> u64 {
    let Ok(v) = serde_json::from_slice::<Value>(blob) else {
        return 0;
    };
    let key = match base {
        "index.json" => "books",
        "progress.json" => "progress",
        "anime_online.json" => "items",
        _ => "",
    };
    if key.is_empty() {
        v.as_object().map(|o| o.len() as u64).unwrap_or(0)
    } else {
        v.get(key)
            .and_then(Value::as_object)
            .map(|o| o.len() as u64)
            .unwrap_or(0)
    }
}

/// 读上一份最新备份 manifest 里各账本的条数（用于"条数骤降 >50%"基线比对）。
fn previous_counts(dir: &Path) -> HashMap<String, u64> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let n = e.file_name().to_string_lossy().to_string();
                    (n.starts_with(BACKUP_PREFIX) && n.ends_with(".zip")).then_some(n)
                })
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    let Some(latest) = names.last() else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    let Ok(f) = File::open(dir.join(latest)) else {
        return out;
    };
    let Ok(mut zf) = zip::ZipArchive::new(f) else {
        return out;
    };
    let Ok(mut mf) = zf.by_name(MANIFEST) else {
        return out;
    };
    let mut s = String::new();
    if mf.read_to_string(&mut s).is_err() {
        return out;
    }
    let Ok(meta) = serde_json::from_str::<Value>(&s) else {
        return out;
    };
    if let Some(files) = meta.get("files").and_then(Value::as_array) {
        for f in files {
            if let (Some(nm), Some(k)) = (
                f.get("name").and_then(Value::as_str),
                f.get("keys").and_then(Value::as_u64),
            ) {
                out.insert(base_of(nm).to_string(), k);
            }
        }
    }
    out
}

/// 备份文件名追加 note 后缀，供 prune 便宜地区分安全包（不读 zip）。
fn note_suffix(note: &str) -> &'static str {
    if note.contains("pre-restore") {
        "-pre-restore"
    } else if note.contains("before-snapshot") {
        "-before-snapshot"
    } else if note.starts_with("auto") {
        "-auto"
    } else {
        ""
    }
}

/// `POST /api/data/backup` —— 打一份 zip，顺手把超过上限的旧包删掉。
///
/// DS-15/16：入包前对每个账本做解析 + 结构 + 条数骤降校验；读不出来/坏形状写进
/// manifest `errors[]` 并标 `degraded`，**坏账本不入包**（不静默混入、不挤出好包）。
pub fn make_backup(data: &Path, note: &str) -> Result<Value, String> {
    make_backup_inner(data, note, None)
}

/// `make_backup` 的可注入故障实现（`fail_at` 在写第 N 个文件前返回错误，测试用）。
///
/// 先写同目录临时文件 `<最终名>.tmp`：`finish()` + 落盘成功后才原子 rename 到最终
/// `.zip`；任何错误路径都删掉临时文件并返回 Err。这样中途失败/崩溃不会在备份目录
/// 留下会被 `prune` 误当好包轮换的半截 `.zip`（`.tmp` 结尾也不被 `list_backups` /
/// `prune` 认，它们只匹配 `mh-data-*.zip`）。成功路径的文件名 / manifest / 返回 JSON 不变。
fn make_backup_inner(data: &Path, note: &str, fail_at: Option<usize>) -> Result<Value, String> {
    if !data.is_dir() {
        return Err("数据目录不存在".into());
    }
    let dir = data.join(BACKUP_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("建备份目录失败：{e}"))?;
    let prev = previous_counts(&dir);
    let (name, path, tmp) = next_backup_path(&dir, note);
    let files = collect(data);
    match write_backup_archive(data, note, &tmp, &path, &prev, &files, fail_at) {
        Ok((manifest, degraded, errors)) => {
            prune(&dir);
            let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            Ok(json!({
                "name": name, "bytes": bytes, "files": manifest.len(), "at": file_stamp(&path),
                "degraded": degraded, "errors": errors,
            }))
        }
        Err(e) => {
            // 任何失败路径都清掉临时文件，绝不留半截 zip 或残 tmp。
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// 选出不撞名的最终备份路径，并给出同目录临时文件路径。
///
/// 同一秒可能打两份（比如"恢复前的安全备份"紧跟着手动备份）：文件名撞了会**覆盖
/// 前一份**，所以撞了就加序号。
fn next_backup_path(dir: &Path, note: &str) -> (String, PathBuf, PathBuf) {
    let ts = stamp();
    let suffix = note_suffix(note);
    let mut name = format!("{BACKUP_PREFIX}{ts}{suffix}.zip");
    let mut n = 2;
    while dir.join(&name).exists() {
        name = format!("{BACKUP_PREFIX}{ts}{suffix}-{n}.zip");
        n += 1;
    }
    let path = dir.join(&name);
    let tmp = dir.join(format!("{name}.tmp"));
    (name, path, tmp)
}

/// 把账本写进临时文件 `tmp`，`finish()` + 落盘成功后原子 rename 到 `path`。
/// 返回 `(manifest, degraded, errors)`；任何错误原样返回 Err（临时文件由调用方清理）。
fn write_backup_archive(
    data: &Path,
    note: &str,
    tmp: &Path,
    path: &Path,
    prev: &HashMap<String, u64>,
    files: &[PathBuf],
    fail_at: Option<usize>,
) -> Result<(Vec<Value>, bool, Vec<Value>), String> {
    let mut zf = zip::ZipWriter::new(
        File::create(tmp).map_err(|e| format!("建备份文件失败：{e}"))?,
    );
    let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let mut manifest = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let mut total = 0u64;
    let mut degraded = false;
    // DS-15/16：必需账本（当前仅 core 的 config.json）缺失即 degraded。可选账本缺失不算坏
    // （用户真实 data 里 meta.json 本就可能缺、首次运行部分账本尚未生成，别一刀切判 degraded）。
    for (ledger, required) in MANAGED {
        if *required && !data.join(*ledger).is_file() {
            errors.push(json!({"name": *ledger, "reason": "必需账本缺失"}));
            degraded = true;
        }
    }
    let mut step = 0usize;
    for p in files {
        // 测试故障注入：在写第 `fail_at` 个文件前返回 Err（此时 tmp 里已有半截内容）。
        if fail_at == Some(step) {
            return Err("注入备份写入失败".to_string());
        }
        step += 1;
        let rel = p
            .strip_prefix(data)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let base = base_of(&rel).to_string();
        let blob = match std::fs::read(p) {
            Ok(b) => b,
            Err(e) => {
                // 读失败不再静默 continue：记入 manifest errors[] 并标 degraded。
                errors.push(json!({"name": rel, "reason": format!("读取失败：{e}")}));
                degraded = true;
                continue;
            }
        };
        let mut keys: Option<u64> = None;
        if is_ledger(&base) {
            if let Err(reason) = validate_ledger(&base, &blob) {
                // 坏账本不得入包（否则会毒化备份池、挤掉好包）。
                errors.push(json!({"name": rel, "reason": reason}));
                degraded = true;
                continue;
            }
            let count = ledger_count(&base, &blob);
            if let Some(pc) = prev.get(&base) {
                if *pc > 0 && count.saturating_mul(2) < *pc {
                    degraded = true;
                    errors.push(json!({
                        "name": rel,
                        "reason": format!("条数骤降 {count} < 上一份 {pc} 的 50%"),
                    }));
                }
            }
            keys = Some(count);
        }
        total += blob.len() as u64;
        zf.start_file(rel.clone(), opts)
            .map_err(|e| format!("写备份失败（{rel}）：{e}"))?;
        zf.write_all(&blob)
            .map_err(|e| format!("写备份失败（{rel}）：{e}"))?;
        let mut row = json!({"name": rel, "bytes": blob.len()});
        if let Some(k) = keys {
            row["keys"] = json!(k);
            row["ledger"] = json!(true);
        }
        manifest.push(row);
    }
    let meta = json!({
        "at": stamp(), "note": note, "files": manifest.len(), "bytes": total,
        "app": env!("CARGO_PKG_VERSION"), "degraded": degraded, "errors": errors,
    });
    zf.start_file(MANIFEST, opts)
        .map_err(|e| format!("写清单失败：{e}"))?;
    zf.write_all(meta.to_string().as_bytes())
        .map_err(|e| format!("写清单失败：{e}"))?;
    let file = zf.finish().map_err(|e| format!("收尾失败：{e}"))?;
    file.sync_all().map_err(|e| format!("备份落盘失败：{e}"))?;
    drop(file);
    // 落盘完成 → 原子改名（统一走 atomic.rs），此后才是正式备份文件。
    atomic::atomic_rename(tmp, path).map_err(|e| format!("备份落盘失败：{e}"))?;
    Ok((manifest, degraded, errors))
}

/// 只留最新若干份，**按池分别管理**（DS-16）：
/// - 常规（healthy）包留 `BACKUP_KEEP`；
/// - `pre-restore`/`before-snapshot` 安全包单独留 `SAFE_KEEP`；
/// - degraded（坏账本/必需缺失）包单独留 `DEGRADED_KEEP`，**不挤占常规名额、也不触发常规 prune**。
fn prune(dir: &Path) {
    const DEGRADED_KEEP: usize = 10;
    let mut safe: Vec<String> = Vec::new();
    let mut degraded: Vec<String> = Vec::new();
    let mut normal: Vec<String> = Vec::new();
    for n in std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let n = e.file_name().to_string_lossy().to_string();
                    (n.starts_with(BACKUP_PREFIX) && n.ends_with(".zip")).then_some(n)
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
    {
        if n.contains("-pre-restore") || n.contains("-before-snapshot") {
            safe.push(n);
        } else if is_degraded_zip(&dir.join(&n)) {
            degraded.push(n);
        } else {
            normal.push(n);
        }
    }
    prune_pool(dir, &mut normal, BACKUP_KEEP, "清理旧备份失败");
    prune_pool(dir, &mut degraded, DEGRADED_KEEP, "清理旧 degraded 备份失败");
    prune_pool(dir, &mut safe, SAFE_KEEP, "清理旧安全备份失败");
}

/// 按名字排序后只保留最新 `keep` 份（最旧的先删）。
fn prune_pool(dir: &Path, names: &mut Vec<String>, keep: usize, warn_msg: &str) {
    if names.len() <= keep {
        return;
    }
    names.sort();
    let drop_n = names.len() - keep;
    for n in names.iter().take(drop_n) {
        if let Err(e) = std::fs::remove_file(dir.join(n)) {
            tracing::warn!(error = %e, "{}", warn_msg);
        }
    }
}

/// 备份名只允许 `mh-data-*.zip`，且不许带路径分隔符（防目录穿越）。
fn safe_name(name: &str) -> bool {
    name.starts_with(BACKUP_PREFIX)
        && name.ends_with(".zip")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
}

/// 导入 `restore` 前检查条目名：不许绝对路径、不许 `..`。
fn safe_entry(name: &str) -> bool {
    let p = Path::new(name);
    p.components().all(|c| matches!(c, Component::Normal(_)))
}

fn prev_path(dest: &Path) -> PathBuf {
    let mut s = dest.as_os_str().to_os_string();
    s.push(".prev");
    PathBuf::from(s)
}

fn remove_dir_quiet(p: &Path) {
    if p.exists() {
        if let Err(e) = std::fs::remove_dir_all(p) {
            tracing::warn!(error = %e, path = %p.display(), "清理暂存目录失败");
        }
    }
}

// ------------------------- 恢复门（DS-17 写者冻结的最小可用实现） -------------------------
// 按 data_dir 维度的恢复互斥（生产只会有一个 data_dir；测试用各自临时目录并行不打架）。

fn restore_busy() -> &'static Mutex<std::collections::HashSet<std::path::PathBuf>> {
    static B: std::sync::OnceLock<Mutex<std::collections::HashSet<std::path::PathBuf>>> =
        std::sync::OnceLock::new();
    B.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

/// 该 data_dir 是否正处于恢复中：用于恢复窗口内拒绝并发恢复 / 提示前端。
pub fn is_restore_in_progress(data_dir: &Path) -> bool {
    restore_busy()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(data_dir)
}

/// 拿到的守卫 drop 时自动清除该 data_dir 的"恢复进行中"标记。
pub struct RestoreGuard {
    key: std::path::PathBuf,
}

impl Drop for RestoreGuard {
    fn drop(&mut self) {
        let mut s = restore_busy().lock().unwrap_or_else(|e| e.into_inner());
        s.remove(&self.key);
    }
}

/// 尝试进入该 data_dir 的恢复临界区；已在恢复中时返回 `None`（拒绝并发恢复）。
pub fn begin_restore(data_dir: &Path) -> Option<RestoreGuard> {
    let mut s = restore_busy().lock().unwrap_or_else(|e| e.into_inner());
    let key = data_dir.to_path_buf();
    if s.contains(&key) {
        return None;
    }
    s.insert(key.clone());
    Some(RestoreGuard { key })
}

// ------------------------- 恢复（DS-17 事务） -------------------------

/// `POST /api/data/restore {name, apply, confirm}`。
///
/// 严格顺序：①全量解包到 `data/.restore-staging-<id>/new`；②在 staging 校验**全部账本**
/// 可解析/shape；③打 `pre-restore` 安全包；④按清单 atomic 写入，写前把原内容存进
/// `staging/prev`，任一失败逆序还原（事务）；⑤成功后由上层 `mark_restored` 置只读。
pub fn restore_backup(data: &Path, name: &str) -> Result<Value, String> {
    restore_backup_inner(data, name, None)
}

/// 带故障注入的事务实现（测试用 `fail_at` 在提交第 N 个文件前模拟失败）。
fn restore_backup_inner(
    data: &Path,
    name: &str,
    fail_at: Option<usize>,
) -> Result<Value, String> {
    let _session = begin_restore(data).ok_or_else(|| "已有恢复在进行中".to_string())?;
    if !safe_name(name) {
        return Err("备份文件名不合法".into());
    }
    let path = data.join(BACKUP_DIR).join(name);
    if !path.is_file() {
        return Err(format!("找不到备份：{name}"));
    }
    let degraded = is_degraded_zip(&path);
    let payload = read_zip_payload(&path)?;
    if payload.is_empty() {
        return Err("备份里没有文件".into());
    }
    // ① 全量解包到 staging（不碰正式目录）
    let id = format!("{}-{}", stamp(), std::process::id());
    let staging = data.join(format!(".restore-staging-{id}"));
    let snew = staging.join("new");
    let sprev = staging.join("prev");
    if let Err(e) = std::fs::create_dir_all(&snew) {
        remove_dir_quiet(&staging);
        return Err(format!("建暂存目录失败：{e}"));
    }
    if let Err(e) = extract_payload(&payload, &snew) {
        remove_dir_quiet(&staging);
        return Err(e);
    }
    // ② 在 staging 校验所有 JSON 账本（扩后的 MANAGED 都要过 shape）
    if let Err(e) = validate_payload(&payload, &snew) {
        remove_dir_quiet(&staging);
        return Err(e);
    }
    // ③ 预存回滚快照（确认落盘成功后才开始提交）
    let safety = match make_backup(data, "pre-restore") {
        Ok(v) => v,
        Err(e) => {
            remove_dir_quiet(&staging);
            return Err(format!("恢复前安全备份失败，已中止：{e}"));
        }
    };
    // ④ 事务提交：写前把原内容存到 staging/prev，任一失败逆序还原
    if let Err(e) = commit_payload(data, &payload, &snew, &sprev, fail_at) {
        remove_dir_quiet(&staging);
        return Err(e);
    }
    remove_dir_quiet(&staging);
    Ok(json!({
        "ok": true,
        "files": payload.len(),
        "backup": name,
        "safety": safety["name"].clone(),
        "degraded": degraded,
        "restartRequired": true,
        "message": "已恢复；建议关闭并重新打开软件",
    }))
}

/// 读整包到内存（跳过目录与 manifest，校验路径安全）。
fn read_zip_payload(path: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let file = File::open(path).map_err(|e| format!("打不开备份：{e}"))?;
    let mut zf = zip::ZipArchive::new(file).map_err(|e| format!("不是有效的 zip：{e}"))?;
    let mut payload: Vec<(String, Vec<u8>)> = Vec::new();
    for i in 0..zf.len() {
        let mut f = zf.by_index(i).map_err(|e| format!("读备份失败：{e}"))?;
        let nm = f.name().to_string();
        if f.is_dir() || nm == MANIFEST {
            continue;
        }
        if !safe_entry(&nm) {
            return Err(format!("备份里有可疑路径，拒绝恢复：{nm}"));
        }
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)
            .map_err(|e| format!("读备份失败（{nm}）：{e}"))?;
        payload.push((nm, buf));
    }
    Ok(payload)
}

/// 把 payload 全部写到 staging/new。
fn extract_payload(payload: &[(String, Vec<u8>)], snew: &Path) -> Result<(), String> {
    for (nm, buf) in payload {
        let sp = snew.join(nm);
        if let Some(parent) = sp.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("建暂存子目录失败：{e}"))?;
        }
        std::fs::write(&sp, buf).map_err(|e| format!("解包暂存失败（{nm}）：{e}"))?;
    }
    Ok(())
}

/// 在 staging 上校验所有 JSON 账本可解析 + 结构对。
fn validate_payload(payload: &[(String, Vec<u8>)], snew: &Path) -> Result<(), String> {
    for (nm, _) in payload {
        if !nm.ends_with(".json") {
            continue;
        }
        let base = base_of(nm);
        if !is_ledger(base) {
            continue;
        }
        let raw = std::fs::read(snew.join(nm)).map_err(|e| format!("读取暂存失败（{nm}）：{e}"))?;
        let v: Value =
            serde_json::from_slice(&raw).map_err(|e| format!("备份里的 {nm} 解析不了：{e}"))?;
        if !shape_ok(base, &v) {
            return Err(format!("备份里的 {nm} 结构不对，拒绝恢复"));
        }
    }
    Ok(())
}

/// 事务提交：写前把原内容存到 staging/prev，任一失败逆序还原。
fn commit_payload(
    data: &Path,
    payload: &[(String, Vec<u8>)],
    snew: &Path,
    sprev: &Path,
    fail_at: Option<usize>,
) -> Result<(), String> {
    let mut done: Vec<String> = Vec::new();
    for (i, (nm, _)) in payload.iter().enumerate() {
        match commit_one(data, nm, snew, sprev, i, fail_at) {
            Ok(()) => done.push(nm.clone()),
            Err(e) => {
                rollback_restore(snew, sprev, &done, data);
                return Err(e);
            }
        }
    }
    Ok(())
}

/// 提交单个文件：记回滚副本 → atomic 写 → 兼容 `.prev`。
fn commit_one(
    data: &Path,
    nm: &str,
    snew: &Path,
    sprev: &Path,
    i: usize,
    fail_at: Option<usize>,
) -> Result<(), String> {
    if fail_at == Some(i) {
        return Err(format!("恢复失败（注入提交点）：{nm}"));
    }
    let dest = data.join(nm);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
    }
    if dest.is_file() {
        let pp = sprev.join(nm);
        if let Some(parent) = pp.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("建回滚目录失败：{e}"))?;
        }
        std::fs::copy(&dest, &pp).map_err(|e| format!("保存回滚副本失败（{nm}）：{e}"))?;
    }
    let blob = std::fs::read(snew.join(nm)).map_err(|e| format!("读取暂存失败（{nm}）：{e}"))?;
    atomic::atomic_bytes(&dest, &blob).map_err(|e| format!("写入失败（{nm}）：{e}"))?;
    if sprev.join(nm).is_file() {
        if let Ok(b) = std::fs::read(sprev.join(nm)) {
            if let Err(e) = atomic::atomic_bytes(&prev_path(&dest), &b) {
                tracing::warn!(error = %e, "写 .prev 副本失败（不影响恢复）");
            }
        }
    }
    Ok(())
}

/// 逆序还原本次已写入的文件（`.prev` 存在则写回，否则删除新建）。
fn rollback_restore(snew: &Path, sprev: &Path, done: &[String], data: &Path) {
    for nm in done.iter().rev() {
        let dest = data.join(nm);
        let pp = sprev.join(nm);
        if pp.is_file() {
            match std::fs::read(&pp) {
                Ok(bytes) => {
                    if let Err(e) = atomic::atomic_bytes(&dest, &bytes) {
                        tracing::error!(error = %e, "回滚写入失败（账本可能与预期不一致）");
                    }
                }
                Err(e) => tracing::error!(error = %e, "读回滚副本失败"),
            }
        } else if let Err(e) = std::fs::remove_file(&dest) {
            tracing::error!(error = %e, "回滚删除新建文件失败");
        }
    }
    let _ = snew; // 保留参数：便于后续扩展从 staging/new 恢复
}

// ------------------------- 隔离文件列出 / 恢复（DS-16） -------------------------

/// 递归列出 `data` 下所有 `.corrupt-*` 隔离文件（文件名/字节/时间/是否可解析）。
pub fn list_corrupt_files(data_dir: &Path) -> Vec<Value> {
    fn rec(dir: &Path, out: &mut Vec<Value>) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                rec(&p, out);
            } else if let Some(nm) = p.file_name().and_then(|s| s.to_str()) {
                if nm.contains(".corrupt-") {
                    let bytes = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    let parseable = std::fs::read(&p)
                        .ok()
                        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                        .is_some();
                    out.push(json!({
                        "path": p.to_string_lossy(),
                        "name": nm,
                        "bytes": bytes,
                        "at": file_stamp(&p),
                        "parseable": parseable,
                    }));
                }
            }
        }
    }
    let mut out = Vec::new();
    rec(data_dir, &mut out);
    out.sort_by(|a, b| {
        b["path"]
            .as_str()
            .unwrap_or("")
            .cmp(a["path"].as_str().unwrap_or(""))
    });
    out
}

/// 恢复一个隔离文件：**先解析校验 JSON 健康**，通过后才写临时副本到 `tmp_dir`，
/// 再原子写入 `target`（保留 `target.prev`）。解析失败绝不动目标、不写临时副本。
pub fn restore_corrupt_file(
    corrupt_path: &Path,
    target: &Path,
    tmp_dir: &Path,
) -> Result<Value, String> {
    let raw = std::fs::read(corrupt_path).map_err(|e| format!("读隔离文件失败：{e}"))?;
    let _v: Value =
        serde_json::from_slice(&raw).map_err(|e| format!("隔离文件不是有效 JSON，拒绝恢复：{e}"))?;

    // 先写临时副本（只有在解析通过后才写），并回读校验
    std::fs::create_dir_all(tmp_dir).map_err(|e| format!("建临时目录失败：{e}"))?;
    let tname = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("restored.json");
    let tmp_path = tmp_dir.join(format!("{tname}.restore-copy"));
    std::fs::write(&tmp_path, &raw).map_err(|e| format!("写临时副本失败：{e}"))?;
    let check = std::fs::read(&tmp_path)
        .map_err(|e| format!("回读临时副本失败：{e}"))
        .and_then(|b| {
            serde_json::from_slice::<Value>(&b)
                .map(|_| ())
                .map_err(|e| format!("临时副本校验失败：{e}"))
        });
    check?;

    // 原子写入目标，先留 .prev
    let pp = prev_path(target);
    if target.is_file() {
        if let Ok(prev) = std::fs::read(target) {
            atomic::atomic_bytes(&pp, &prev).map_err(|e| format!("写 .prev 失败：{e}"))?;
        }
    }
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("建目标目录失败：{e}"))?;
        }
    }
    atomic::atomic_bytes(target, &raw).map_err(|e| format!("写目标失败：{e}"))?;
    Ok(json!({
        "ok": true,
        "target": target.to_string_lossy(),
        "tmp": tmp_path.to_string_lossy(),
        "prev": pp.to_string_lossy(),
        "bytes": raw.len(),
    }))
}

// ------------------------- 自动备份触发（DS-15） -------------------------

fn latest_ledger_mtime(data: &Path) -> u64 {
    let mut m = 0u64;
    for (name, _) in MANAGED {
        let t = mtime_secs(&data.join(name));
        if t > m {
            m = t;
        }
    }
    m
}

/// 自动备份状态机（内存结构，便于注入时钟单测；启动接线由 lib.rs/main 承担）。
///
/// 调 `should_backup(now, data_dir)`：命中则返回原因（`"interval"` / `"mtime"`），
/// 调用方据此 `make_backup(data, "auto")`。首调用仅初始化（启动首延迟，不立刻备份）。
#[derive(Default)]
pub struct AutoBackup {
    started: bool,
    last_backup_at: u64,
    last_seen_mtime: u64,
}

impl AutoBackup {
    pub fn new() -> Self {
        Self::default()
    }

    /// 注入 `now`（秒）判断是否该备份；返回 `Some(原因)` 表示触发。
    pub fn should_backup(&mut self, now: u64, data_dir: &Path) -> Option<String> {
        let mtime = latest_ledger_mtime(data_dir);
        if !self.started {
            self.started = true;
            self.last_backup_at = now;
            self.last_seen_mtime = mtime;
            return None; // 启动首延迟：刚起来不立刻备份
        }
        if now.saturating_sub(self.last_backup_at) >= AUTO_INTERVAL_SECS {
            self.last_backup_at = now;
            self.last_seen_mtime = mtime;
            return Some("interval".into());
        }
        if mtime > self.last_seen_mtime
            && now.saturating_sub(self.last_backup_at) >= AUTO_MTIME_DEBOUNCE_SECS
        {
            self.last_backup_at = now;
            self.last_seen_mtime = mtime;
            return Some("mtime".into());
        }
        None
    }
}

/// 一次自动备份 tick：命中则打一份 `auto` 包。启动接线（lib.rs/main 每秒~每分钟调一次）
/// 不在本包白名单内，需后续在 `lib.rs`/`main` 里 spawn 一个循环调用本函数。
pub fn auto_backup_tick(now: u64, data_dir: &Path, st: &mut AutoBackup) -> Option<Result<Value, String>> {
    let reason = st.should_backup(now, data_dir)?;
    Some(make_backup(data_dir, &format!("auto:{reason}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-dg-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn seed(dir: &Path) {
        std::fs::write(dir.join("config.json"), br#"{"mangaRoot":"D:/lib"}"#).unwrap();
        std::fs::write(dir.join("index.json"), br#"{"books":{}}"#).unwrap();
        std::fs::write(dir.join("progress.json"), br#"{"progress":{}}"#).unwrap();
        std::fs::create_dir_all(dir.join("cache").join("thumbs")).unwrap();
        std::fs::write(dir.join("cache").join("thumbs").join("a.img"), b"x").unwrap();
    }

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let mut zf = zip::ZipWriter::new(File::create(path).unwrap());
        let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (nm, blob) in entries {
            zf.start_file(*nm, opts).unwrap();
            zf.write_all(blob).unwrap();
        }
        zf.finish().unwrap();
    }

    #[test]
    fn health_flags_missing_required_and_broken_json() {
        let dir = tmp("health");
        seed(&dir);
        let h = health(&dir);
        assert_eq!(h["ok"], true, "{h}");

        std::fs::write(dir.join("progress.json"), b"{not json").unwrap();
        let h = health(&dir);
        assert_eq!(h["ok"], false);
        assert!(h["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x.as_str().unwrap().contains("progress.json")));

        std::fs::remove_file(dir.join("config.json")).unwrap();
        let h = health(&dir);
        assert!(h["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x.as_str().unwrap().contains("config.json 缺失")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_skips_caches_and_restores_files() {
        let dir = tmp("roundtrip");
        seed(&dir);
        let made = make_backup(&dir, "test").unwrap();
        let name = made["name"].as_str().unwrap().to_string();
        assert!(name.starts_with("mh-data-"), "{made}");

        // 缓存不进包
        let zf = zip::ZipArchive::new(
            File::open(dir.join(BACKUP_DIR).join(&name)).unwrap(),
        )
        .unwrap();
        let names: Vec<String> = zf.file_names().map(str::to_string).collect();
        assert!(names.iter().any(|n| n == "config.json"), "{names:?}");
        assert!(!names.iter().any(|n| n.starts_with("cache/")), "{names:?}");

        // 改坏再恢复
        std::fs::write(dir.join("config.json"), br#"{"mangaRoot":"D:/wrong"}"#).unwrap();
        let res = restore_backup(&dir, &name).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let got = std::fs::read_to_string(dir.join("config.json")).unwrap();
        assert!(got.contains("D:/lib"), "{got}");

        // 恢复前必须留一份"当前状态"的包
        let all = list_backups(&dir);
        assert!(all.len() >= 2, "恢复前应当有一份 safety 备份：{all:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_refuses_bad_names() {
        let dir = tmp("badname");
        seed(&dir);
        for bad in ["../evil.zip", "mh-data-x/../y.zip", "other.zip"] {
            assert!(restore_backup(&dir, bad).is_err(), "{bad} 不该被接受");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- DS-15 ----------

    #[test]
    fn managed_covers_all_ledgers() {
        for key in [
            "anime.json",
            "anime_online.json",
            "anime_scores.json",
            "recycle_state.json",
            "onsrc_pick.json",
            "sync_state.json",
            "meta.json",
            "index.json",
            "progress.json",
            "config.json",
        ] {
            assert!(
                MANAGED.iter().any(|(m, _)| *m == key),
                "MANAGED 必须覆盖 {key}：{MANAGED:?}"
            );
        }
        // anime.json 合法形状通过、坏形状拒绝
        assert!(shape_ok("anime.json", &json!({"watch":{},"seen":{},"onlineWatch":{}})));
        assert!(!shape_ok("anime.json", &json!({"watch": 5})));
        assert!(shape_ok("anime_online.json", &json!({"items":{}, "tombstones":{}})));
        assert!(shape_ok("index.json", &json!({"books":{}})));
        assert!(shape_ok("progress.json", &json!({"progress":{}})));
        // 其余账本：空对象合法、非对象非法
        for key in ["anime_scores.json", "recycle_state.json", "onsrc_pick.json", "sync_state.json", "meta.json"] {
            assert!(shape_ok(key, &json!({})), "{key} 空对象应合法");
            assert!(!shape_ok(key, &json!([])), "{key} 非对象应拒绝");
        }
    }

    #[test]
    fn collect_includes_anime_json() {
        let dir = tmp("collect-anime");
        seed(&dir);
        std::fs::write(dir.join("anime.json"), br#"{"watch":{},"seen":{}}"#).unwrap();
        let files = collect(&dir);
        assert!(
            files.iter().any(|p| p.file_name().and_then(|s| s.to_str()) == Some("anime.json")),
            "collect 必须包含 anime.json：{files:?}"
        );
        // 也确认 make_backup 的 zip 清单含 anime.json
        let made = make_backup(&dir, "t").unwrap();
        let nm = made["name"].as_str().unwrap();
        let zf = zip::ZipArchive::new(File::open(dir.join(BACKUP_DIR).join(nm)).unwrap()).unwrap();
        let names: Vec<String> = zf.file_names().map(str::to_string).collect();
        assert!(names.iter().any(|n| n == "anime.json"), "{names:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn auto_backup_trigger_on_mtime_change() {
        use std::time::{Duration, SystemTime};
        // 只放一个账本，避免其它账本的实时 mtime 干扰基线
        let dir = tmp("autobak");
        let cfg = dir.join("config.json");
        std::fs::write(&cfg, br#"{"mangaRoot":"D:/lib"}"#).unwrap();
        // 把 config.json 的 mtime 固定到很早
        let set_mtime = |secs_ago: u64| {
            let old = SystemTime::now() - Duration::from_secs(secs_ago);
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&cfg) {
                let _ = f.set_times(std::fs::FileTimes::new().set_modified(old));
            }
        };
        set_mtime(100_000); // mtime 很小
        let mut st = AutoBackup::new();
        // 首调用只初始化，不触发（启动首延迟）
        assert!(st.should_backup(1_000, &dir).is_none());
        // 改变 mtime（写文件 → mtime≈now），但距离上次 < 防抖 600s → 不触发
        std::fs::write(&cfg, br#"{"mangaRoot":"D:/lib2"}"#).unwrap();
        assert!(st.should_backup(1_500, &dir).is_none(), "防抖窗口内不该触发");
        // 过了防抖窗口且 mtime 变化 → 触发一次
        let hit = st.should_backup(1_700, &dir);
        assert_eq!(hit.as_deref(), Some("mtime"), "mtime 变化应触发：{hit:?}");
        // 无新变化 + 未到 6h → 不触发
        assert!(st.should_backup(2_000, &dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- DS-16 ----------

    #[test]
    fn prune_protects_pre_restore() {
        let dir = tmp("prune-safe");
        seed(&dir);
        // 先造 1 份 pre-restore，再造 12 份常规包
        make_backup(&dir, "pre-restore").unwrap();
        for _ in 0..12 {
            make_backup(&dir, "manual").unwrap();
        }
        let names: Vec<String> = list_backups(&dir)
            .iter()
            .map(|v| v["name"].as_str().unwrap_or("").to_string())
            .collect();
        assert!(
            names.iter().any(|n| n.contains("-pre-restore")),
            "pre-restore 安全包不能被常规滚动挤掉：{names:?}"
        );
        // 常规包不超过 BACKUP_KEEP
        let normal = names.iter().filter(|n| !n.contains("-pre-restore")).count();
        assert!(normal <= BACKUP_KEEP, "常规包应 <= {BACKUP_KEEP}：{normal}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_marks_degraded_on_empty_corrupt_ledger() {
        let dir = tmp("degraded");
        seed(&dir);
        // 先打一份健康包
        let good = make_backup(&dir, "manual").unwrap();
        assert_eq!(good["degraded"], false, "健康包不该 degraded：{good}");
        // 写坏 anime.json
        std::fs::write(dir.join("anime.json"), b"{not json").unwrap();
        let made = make_backup(&dir, "manual").unwrap();
        assert_eq!(made["degraded"], true, "坏账本必须标 degraded：{made}");
        assert!(
            made["errors"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["name"].as_str().unwrap_or("").contains("anime.json")),
            "manifest errors 必须含 anime.json：{made}"
        );
        // 坏账本不入包
        let nm = made["name"].as_str().unwrap();
        let zf = zip::ZipArchive::new(File::open(dir.join(BACKUP_DIR).join(nm)).unwrap()).unwrap();
        let names: Vec<String> = zf.file_names().map(str::to_string).collect();
        assert!(!names.iter().any(|n| n == "anime.json"), "坏 anime.json 不得入包：{names:?}");
        // 旧好包仍在
        assert!(dir.join(BACKUP_DIR).join(good["name"].as_str().unwrap()).is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_corrupt_finds_quarantined_file() {
        let dir = tmp("corrupt-list");
        std::fs::write(dir.join("config.json.corrupt-123"), br#"{"a":1}"#).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("anime.json.corrupt-9"), br#"{"b":2}"#).unwrap();
        let found = list_corrupt_files(&dir);
        assert_eq!(found.len(), 2, "{found:?}");
        assert!(found.iter().any(|v| v["name"].as_str().unwrap() == "config.json.corrupt-123"));
        assert!(found.iter().all(|v| v["parseable"] == true));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_corrupt_writes_to_tmp_only_after_parse() {
        let dir = tmp("corrupt-restore");
        let tmpdir = dir.join("restore-tmp");
        let target = dir.join("config.json");
        std::fs::write(&target, br#"{"mangaRoot":"OLD"}"#).unwrap();
        // 坏 JSON：拒绝，目标不变、不写 tmp
        let bad = dir.join("config.json.corrupt-1");
        std::fs::write(&bad, b"{broken").unwrap();
        assert!(restore_corrupt_file(&bad, &target, &tmpdir).is_err());
        assert!(std::fs::read_to_string(&target).unwrap().contains("OLD"));
        assert!(!tmpdir.exists(), "解析失败不得写临时副本");
        // 好 JSON：写 tmp + 目标 + .prev
        let good = dir.join("config.json.corrupt-2");
        std::fs::write(&good, br#"{"mangaRoot":"NEW"}"#).unwrap();
        let r = restore_corrupt_file(&good, &target, &tmpdir).unwrap();
        assert_eq!(r["ok"], true, "{r}");
        assert!(std::fs::read_to_string(&target).unwrap().contains("NEW"));
        assert!(tmpdir.join("config.json.restore-copy").is_file(), "解析通过后应写临时副本");
        assert!(prev_path(&target).is_file(), "应保留 .prev");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- DS-17 ----------

    #[test]
    fn restore_validates_all_ledgers_in_staging() {
        let dir = tmp("restore-badledger");
        seed(&dir);
        let before = std::fs::read_to_string(dir.join("config.json")).unwrap();
        // 备份里放坏 anime.json：staging 阶段必须拒绝，正式目录零变化
        std::fs::create_dir_all(dir.join(BACKUP_DIR)).unwrap();
        write_zip(
            &dir.join(BACKUP_DIR).join("mh-data-bad.zip"),
            &[
                ("config.json", br#"{"mangaRoot":"D:/new"}"#),
                ("anime.json", b"{not json"),
            ],
        );
        let r = restore_backup(&dir, "mh-data-bad.zip");
        assert!(r.is_err(), "坏账本包必须拒绝：{r:?}");
        assert_eq!(std::fs::read_to_string(dir.join("config.json")).unwrap(), before, "正式目录零变化");
        // 无 staging 残留
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".restore-staging"))
            .collect();
        assert!(leftovers.is_empty(), "不得残留 staging：{leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_failure_rolls_back_to_pre_restore() {
        let dir = tmp("restore-rollback");
        seed(&dir);
        let before = std::fs::read_to_string(dir.join("config.json")).unwrap();
        std::fs::create_dir_all(dir.join(BACKUP_DIR)).unwrap();
        // 5 个合法账本；在提交第 4 个（idx=3）前注入失败
        write_zip(
            &dir.join(BACKUP_DIR).join("mh-data-rb.zip"),
            &[
                ("config.json", br#"{"mangaRoot":"D:/new"}"#),
                ("index.json", br#"{"books":{"a":{}}}"#),
                ("progress.json", br#"{"progress":{"p":{}}}"#),
                ("meta.json", br#"{"m":{}}"#),
                ("anime.json", br#"{"watch":{},"seen":{}}"#),
            ],
        );
        let r = restore_backup_inner(&dir, "mh-data-rb.zip", Some(3));
        assert!(r.is_err(), "注入失败应返回 Err：{r:?}");
        // 前 3 个已写入的必须还原为恢复前内容
        assert_eq!(std::fs::read_to_string(dir.join("config.json")).unwrap(), before);
        assert_eq!(std::fs::read_to_string(dir.join("index.json")).unwrap(), r#"{"books":{}}"#);
        // 第 4 个未被写入（仍是 seed 没造的 meta.json → 不存在）
        assert!(!dir.join("meta.json").exists(), "失败点文件不应被写");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_blocks_concurrent_progress_write() {
        // 恢复门互斥：同一 data_dir 的第二个恢复必须被拒（并发进度写由上层
        // `store.with_write_lock` 包裹 restore 串行化，这里验证门本身）。
        let dir = tmp("gate");
        assert!(!is_restore_in_progress(&dir));
        let g = begin_restore(&dir).expect("首个恢复应拿到门");
        assert!(is_restore_in_progress(&dir), "恢复进行中标志应置位");
        assert!(begin_restore(&dir).is_none(), "并发的第二个恢复必须被拒绝");
        drop(g);
        assert!(!is_restore_in_progress(&dir), "守卫释放后标志应清除");
        assert!(begin_restore(&dir).is_some(), "释放后可再次进入");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- 阻断3：degraded 包不挤占健康包 + 缺必需账本标 degraded + 排除 .prev ----------

    #[test]
    fn prune_keeps_healthy_when_degraded_present() {
        let dir = tmp("prune-degraded");
        seed(&dir);
        // 5 份健康包（此时 anime.json 尚不存在；非必需 → 不算 degraded）
        for _ in 0..5 {
            make_backup(&dir, "manual").unwrap();
        }
        // 写坏 anime.json，之后生成的包都 degraded
        std::fs::write(dir.join("anime.json"), b"{not json").unwrap();
        for _ in 0..15 {
            let made = make_backup(&dir, "manual").unwrap();
            assert_eq!(made["degraded"], true, "坏 anime.json 必须标 degraded：{made}");
        }
        let all = list_backups(&dir);
        let healthy: Vec<&Value> = all
            .iter()
            .filter(|v| v["degraded"].as_bool() == Some(false))
            .collect();
        let degraded_count = all
            .iter()
            .filter(|v| v["degraded"].as_bool() == Some(true))
            .count();
        assert_eq!(healthy.len(), 5, "5 份健康好包必须全部保留、不被 degraded 挤掉：{all:?}");
        for v in &healthy {
            let nm = v["name"].as_str().unwrap();
            assert!(dir.join(BACKUP_DIR).join(nm).is_file(), "健康包 {nm} 应仍在");
        }
        assert!(degraded_count <= 10, "degraded 包单独池 ≤ DEGRADED_KEEP：{degraded_count}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_marks_degraded_when_config_missing() {
        let dir = tmp("noconfig");
        // 只有 progress.json，缺必需 config.json
        std::fs::write(dir.join("progress.json"), br#"{"progress":{}}"#).unwrap();
        let made = make_backup(&dir, "manual").unwrap();
        assert_eq!(made["degraded"], true, "缺必需 config.json 必须标 degraded：{made}");
        assert!(
            made["errors"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["name"].as_str().unwrap_or("").contains("config.json")),
            "manifest errors 必须含 config.json：{made}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_excludes_prev_files() {
        let dir = tmp("prev-skip");
        seed(&dir);
        std::fs::write(dir.join("config.json.prev"), br#"{"mangaRoot":"D:/old"}"#).unwrap();
        let made = make_backup(&dir, "manual").unwrap();
        let nm = made["name"].as_str().unwrap();
        let zf = zip::ZipArchive::new(File::open(dir.join(BACKUP_DIR).join(nm)).unwrap()).unwrap();
        let names: Vec<String> = zf.file_names().map(str::to_string).collect();
        assert!(names.iter().any(|n| n == "config.json"), "正常账本应入包：{names:?}");
        assert!(
            !names.iter().any(|n| n.ends_with(".prev")),
            ".prev 临时回滚副本不得入包：{names:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- 备份半截 zip：先写 .tmp 再原子 rename ----------

    fn backup_dir_entries(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir.join(BACKUP_DIR))
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn backup_success_renames_tmp_to_zip_without_leftover() {
        let dir = tmp("bak-tmp-ok");
        seed(&dir);
        let made = make_backup(&dir, "manual").unwrap();
        let nm = made["name"].as_str().unwrap().to_string();
        // 最终 .zip 存在且是有效 zip（manifest 可读）。
        let final_path = dir.join(BACKUP_DIR).join(&nm);
        assert!(final_path.is_file(), "成功应落最终 .zip：{nm}");
        assert!(read_backup_manifest(&final_path).is_some(), "成功包应是有效 zip");
        // 无残留 .tmp。
        let entries = backup_dir_entries(&dir);
        assert!(
            entries.iter().all(|n| !n.ends_with(".tmp")),
            "成功后不应残留 .tmp：{entries:?}"
        );
        // list_backups 只认 .zip，且能看到这份。
        assert!(list_backups(&dir).iter().any(|v| v["name"] == json!(nm)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_failure_leaves_no_half_zip_or_tmp() {
        let dir = tmp("bak-tmp-fail");
        seed(&dir);
        // 注入：写第 2 个文件前失败（此时 tmp 里已有半截数据）。
        let res = make_backup_inner(&dir, "manual", Some(1));
        assert!(res.is_err(), "注入失败应返回 Err：{res:?}");
        let entries = backup_dir_entries(&dir);
        assert!(
            entries.iter().all(|n| !n.ends_with(".zip")),
            "失败不得留半截 .zip：{entries:?}"
        );
        assert!(
            entries.iter().all(|n| !n.ends_with(".tmp")),
            "失败不得残留 .tmp：{entries:?}"
        );
        // 半截 zip 不会被 prune/list 当正常备份。
        assert!(list_backups(&dir).is_empty(), "失败不得产生可被识别的备份：{:?}", list_backups(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
