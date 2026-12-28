//! 原子落盘 + 损坏隔离。
//!
//! 全仓只有这一个文件允许直接碰 `fs::rename`；状态/配置/缓存落盘统一走 `atomic_bytes`，
//! 已完成落盘的目录或文件改名走 `atomic_rename`。
//!
//! 落盘口径（不留 `*.bak` / `*.old`）：
//!
//! 1. **不做上一版备份。** 同目录 `临时文件 → flush → fsync → rename`，
//!    断电后要么是旧内容、要么是新内容，不存在半截文件。要回退用 git，
//!    不在用户 `data\` 里留副本。
//! 2. **坏文件只隔离、不删除。** 读不出来的 JSON 改名成 `*.corrupt-<秒>`
//!    留在原地当证据，然后交回默认值；不猜、不拿半截内容去写盘。
//! 3. **写失败必须留痕**（tracing），不许静默吞掉。

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;

/// 一份文件读取的问题报告（对应现版 `issue` 字典）。
#[derive(Debug, Clone)]
pub struct Issue {
    /// 哪个文件（文件名，不含目录）
    pub file: String,
    /// 目前只有 `corrupt`
    pub status: String,
    /// 给人看的原因
    pub error: String,
    /// 隔离后的文件名（改名成功才有）
    pub quarantine: String,
}

impl Issue {
    fn new(path: &Path, status: &str, error: String) -> Self {
        Self {
            file: file_name(path),
            status: status.to_string(),
            error,
            quarantine: String::new(),
        }
    }
}

pub fn file_name(p: &Path) -> String {
    p.file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string()
}

static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 写字节：同目录临时文件 → flush → fsync → rename。
pub fn atomic_bytes(path: &Path, payload: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = with_suffix(path, &format!(".tmp-{}-{seq}", std::process::id()));
    let result = (|| -> io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(payload)?;
        f.flush()?;
        // fsync：断电后不留半截文件（这是 rename 原子性的前提）
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)
    })();

    if result.is_err() && tmp.exists() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// 原子改名（同卷）：调用方保证 `from` 已完整落盘；全仓仍只在这里碰 `fs::rename`。
pub fn atomic_rename(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(parent) = to.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    fs::rename(from, to)
}

/// 写 JSON。`indent=Some(2)` 对应现版 `indent=2`；`None` 对应 `indent=None`（紧凑）。
pub fn atomic_json(path: &Path, value: &Value, indent: Option<usize>) -> io::Result<()> {
    let payload = match indent {
        Some(n) if n > 0 => {
            let indent_str = " ".repeat(n);
            let fmt = serde_json::ser::PrettyFormatter::with_indent(indent_str.as_bytes());
            let mut buf = Vec::new();
            let mut ser = serde_json::Serializer::with_formatter(&mut buf, fmt);
            value
                .serialize(&mut ser)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            buf
        }
        _ => serde_json::to_vec(value)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?,
    };
    atomic_bytes(path, &payload)
}

use serde::Serialize;

/// 读 JSON，**永不因为坏数据而返回 Err**（对应现版 `read_json`）。
///
/// 返回 `(值, 问题)`：文件正常或不存在时问题是 `None`。
/// 损坏时：把坏文件隔离成 `.corrupt-*`，交回 `default`，并在 `Issue` 里说明。
pub fn read_json(
    path: &Path,
    default: Value,
    validate: impl Fn(&Value) -> bool,
) -> (Value, Option<Issue>) {
    if !path.is_file() {
        return (default, None);
    }

    let parsed = fs::read(path)
        .map_err(|e| format!("{e}"))
        .and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|e| format!("{e}")));

    match parsed {
        Ok(v) if validate(&v) => (v, None),
        // 能解析但结构不对，按损坏处理（现版同样抛 ValueError）
        Ok(_) => quarantine_and_default(path, default, "JSON 结构不符合预期".to_string()),
        Err(e) => quarantine_and_default(path, default, e),
    }
}

fn quarantine_and_default(path: &Path, default: Value, detail: String) -> (Value, Option<Issue>) {
    let mut issue = Issue::new(path, "corrupt", format!("{}: {detail}", file_name(path)));

    if let Some(moved) = quarantine(path) {
        issue.quarantine = file_name(&moved);
    }

    tracing::error!(path = %path.display(), error = %detail, "文件损坏，已隔离并交回默认值");
    (default, Some(issue))
}

/// 把坏文件改名成 `*.corrupt-<时间>`，返回新路径。
fn quarantine(path: &Path) -> Option<PathBuf> {
    let stamp = chrono_like_stamp();
    let dest = with_suffix(path, &format!(".corrupt-{stamp}"));
    match fs::rename(path, &dest) {
        Ok(()) => Some(dest),
        Err(e) => {
            tracing::error!(path = %path.display(), error = %e, "隔离失败（文件可能被占用）");
            None
        }
    }
}

fn chrono_like_stamp() -> String {
    // 不引 chrono：这里只要"能排序、不重复"的本地时间串
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

/// `path + suffix`（注意不是替换扩展名，`config.json` → `config.json.tmp-1234`）。
fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 每个测试用**自己的**目录：多个测试共享一个目录会互相 `remove_dir_all`，
    /// 表现成随机的 NotFound（我第一次就是这么红的）。
    fn tmpdir() -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let id = N.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("mh-atomic-{}-{}", std::process::id(), id));
        let _ = fs::create_dir_all(&p);
        p
    }

    #[test]
    fn writes_and_reads_back() {
        let dir = tmpdir();
        let f = dir.join("a.json");
        let v = json!({"ok": true, "中文": "值"});
        atomic_json(&f, &v, Some(2)).unwrap();
        let (got, issue) = read_json(&f, json!({}), |x| x.is_object());
        assert!(issue.is_none());
        assert_eq!(got, v);
        let _ = fs::remove_file(&f);
    }

    /// 落盘不许留 `*.bak`，覆盖多少次都只有当前文件。
    #[test]
    fn never_leaves_a_backup_file() {
        let dir = tmpdir();
        let f = dir.join("b.json");
        atomic_json(&f, &json!({"v": 1}), Some(2)).unwrap();
        atomic_json(&f, &json!({"v": 2}), Some(2)).unwrap();
        atomic_json(&f, &json!({"v": 3}), Some(2)).unwrap();
        let names: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["b.json".to_string()], "目录里只该有当前文件");
        let v: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
        assert_eq!(v["v"], json!(3));
        let _ = fs::remove_dir_all(&dir);
    }

    /// 坏文件只隔离、不改写：拿到的就是调用方给的默认值，证据留在 `.corrupt-*`。
    #[test]
    fn corrupt_file_is_quarantined_not_rewritten() {
        let dir = tmpdir();
        let f = dir.join("c.json");
        fs::write(&f, b"not json at all").unwrap();

        let (got, issue) = read_json(&f, json!({"d": 1}), |x| x.is_object());
        let issue = issue.expect("应当报告问题");
        assert_eq!(issue.status, "corrupt");
        assert_eq!(got["d"], json!(1));
        assert!(!issue.quarantine.is_empty(), "坏文件应当被隔离成 .corrupt-*");
        assert!(!f.exists(), "隔离后当前路径不该再留着坏文件");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_file_is_not_an_issue() {
        let dir = tmpdir();
        let f = dir.join("nope.json");
        let (got, issue) = read_json(&f, json!({"d": 1}), |x| x.is_object());
        assert!(issue.is_none());
        assert_eq!(got["d"], json!(1));
    }

    #[test]
    fn wrong_shape_is_treated_as_corrupt() {
        let dir = tmpdir();
        let f = dir.join("d.json");
        fs::write(&f, b"[1,2,3]").unwrap();
        let (_, issue) = read_json(&f, json!({}), |x| x.is_object());
        let issue = issue.expect("数组不是对象，应当报问题");
        assert_eq!(issue.status, "corrupt");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pretty_format_uses_two_space_indent() {
        let v = json!({"a": 1, "b": [1, 2], "c": {}, "d": []});
        let out = String::from_utf8({
            let mut buf = Vec::new();
            let fmt = serde_json::ser::PrettyFormatter::with_indent(b"  ");
            let mut ser = serde_json::Serializer::with_formatter(&mut buf, fmt);
            v.serialize(&mut ser).unwrap();
            buf
        })
        .unwrap();
        // 现版是 json.dumps(indent=2, ensure_ascii=False)：两空格、无尾随逗号
        assert!(out.contains("\n  \"a\": 1"), "应当是两空格缩进：\n{out}");
        assert!(out.contains("\"c\": {}"), "空对象要压成一行：\n{out}");
        assert!(out.contains("\"d\": []"), "空数组要压成一行：\n{out}");
    }
}
