//! 本地数据备份 / 恢复 / 体检。
//!
//! 和现版 `dataguard.py` 同一套口径：
//! - 只管**账本和配置**（config / index / progress / meta），可重建的缓存不进包；
//! - 备份是 `data/backups/mh-data-<时间>.zip`，最多留 10 份；
//! - 恢复前先给"当前状态"再打一份包 —— 恢复本身也是会覆盖数据的动作。
//!
//! 为什么要做：`atomic.rs` 只保证"写坏不吞"，但用户手滑删了/改坏了 JSON，
//! 或者想退回到前天那本账，只有打包备份能救。

use std::fs::File;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::atomic;

/// 体检 / 恢复要管的文件：`(名字, 是否必需)`。
pub const MANAGED: &[(&str, bool)] = &[
    ("config.json", true),
    ("index.json", false),
    ("progress.json", false),
    ("meta.json", false),
];
/// 备份目录（在 data 下）。
pub const BACKUP_DIR: &str = "backups";
const BACKUP_PREFIX: &str = "mh-data-";
const BACKUP_KEEP: usize = 10;
const MANIFEST: &str = "_backup_manifest.json";
/// 这些顶层目录/文件是可重建的缓存，不进备份。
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
/// `online/cache` 也是缓存（图片），按前缀跳过。
const SKIP_PREFIX: &[&str] = &["online/cache"];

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

/// 每类文件的最低结构要求（`{"books":{}}` 这种空壳也算合法）。
fn shape_ok(name: &str, v: &Value) -> bool {
    match name {
        "index.json" => v.get("books").map(Value::is_object).unwrap_or(false),
        "progress.json" => v.get("progress").map(Value::is_object).unwrap_or(false),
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

/// 备份文件列表（新的在前）。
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
            out.push(p);
        }
    }
}

/// `POST /api/data/backup` —— 打一份 zip，顺手把超过 10 份的旧包删掉。
pub fn make_backup(data: &Path, note: &str) -> Result<Value, String> {
    if !data.is_dir() {
        return Err("数据目录不存在".into());
    }
    let dir = data.join(BACKUP_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("建备份目录失败：{e}"))?;
    // 同一秒可能打两份（比如"恢复前的安全备份"紧跟着手动备份）：
    // 文件名撞了会**覆盖前一份**，所以撞了就加序号。
    let ts = stamp();
    let mut name = format!("{BACKUP_PREFIX}{ts}.zip");
    let mut n = 2;
    while dir.join(&name).exists() {
        name = format!("{BACKUP_PREFIX}{ts}-{n}.zip");
        n += 1;
    }
    let path = dir.join(&name);

    let files = collect(data);
    let mut zf = zip::ZipWriter::new(
        File::create(&path).map_err(|e| format!("建备份文件失败：{e}"))?,
    );
    let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let mut manifest = Vec::new();
    let mut total = 0u64;
    for p in &files {
        let rel = p
            .strip_prefix(data)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let blob = match std::fs::read(p) {
            Ok(b) => b,
            Err(_) => continue, // 单个文件读不出来不该让整包失败
        };
        total += blob.len() as u64;
        zf.start_file(rel.clone(), opts)
            .map_err(|e| format!("写备份失败（{rel}）：{e}"))?;
        zf.write_all(&blob)
            .map_err(|e| format!("写备份失败（{rel}）：{e}"))?;
        manifest.push(json!({"name": rel, "bytes": blob.len()}));
    }
    let meta = json!({
        "at": stamp(), "note": note, "files": manifest.len(), "bytes": total,
        "app": env!("CARGO_PKG_VERSION"),
    });
    zf.start_file(MANIFEST, opts)
        .map_err(|e| format!("写清单失败：{e}"))?;
    zf.write_all(meta.to_string().as_bytes())
        .map_err(|e| format!("写清单失败：{e}"))?;
    zf.finish().map_err(|e| format!("收尾失败：{e}"))?;

    prune(&dir);
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    Ok(json!({"name": name, "bytes": bytes, "files": manifest.len(), "at": file_stamp(&path)}))
}

/// 只留最新 10 份。
fn prune(dir: &Path) {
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
    if names.len() <= BACKUP_KEEP {
        return;
    }
    names.sort();
    let drop_n = names.len() - BACKUP_KEEP;
    for n in names.into_iter().take(drop_n) {
        let _ = std::fs::remove_file(dir.join(n));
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

/// `POST /api/data/restore {name, apply, confirm}`。
///
/// `apply=false` 只回确认信息；`apply=true` 才动文件，而且会**先给当前状态打一份包**
/// —— 恢复本身也是覆盖，别让"救回来"变成"再丢一次"。
pub fn restore_backup(data: &Path, name: &str) -> Result<Value, String> {
    if !safe_name(name) {
        return Err("备份文件名不合法".into());
    }
    let path = data.join(BACKUP_DIR).join(name);
    if !path.is_file() {
        return Err(format!("找不到备份：{name}"));
    }
    let file = File::open(&path).map_err(|e| format!("打不开备份：{e}"))?;
    let mut zf = zip::ZipArchive::new(file).map_err(|e| format!("不是有效的 zip：{e}"))?;

    // 先整体读进内存再写盘：读到一半坏了就别把盘上的好文件覆盖掉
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
    if payload.is_empty() {
        return Err("备份里没有文件".into());
    }
    // 恢复前校验：JSON 必须能解析且结构对，别把坏包灌进去
    for (nm, buf) in &payload {
        let base = nm.rsplit('/').next().unwrap_or(nm);
        if nm.ends_with(".json") && MANAGED.iter().any(|(m, _)| *m == base) {
            let v: Value = serde_json::from_slice(buf)
                .map_err(|e| format!("备份里的 {nm} 解析不了：{e}"))?;
            if !shape_ok(base, &v) {
                return Err(format!("备份里的 {nm} 结构不对，拒绝恢复"));
            }
        }
    }

    let safety = make_backup(data, "pre-restore")?;
    for (nm, buf) in &payload {
        let dest = data.join(nm);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
        }
        // 走 atomic：tmp+fsync+rename，写一半断电也不会把文件截断
        atomic::atomic_bytes(&dest, buf).map_err(|e| format!("写入失败（{nm}）：{e}"))?;
    }
    Ok(json!({
        "ok": true,
        "files": payload.len(),
        "backup": name,
        "safety": safety["name"].clone(),
        "restartRequired": true,
        "message": "已恢复；建议关闭并重新打开软件",
    }))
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
}
