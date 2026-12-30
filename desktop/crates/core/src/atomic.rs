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

/// 软件专属临时目录根（纯路径，不建目录）：`%TEMP%/MangaNest`。
///
/// 生产代码里所有「软件自己的临时落点」都应从这里起拼，别直接写 `%TEMP%` 根，
/// 这样「临时文件」缓存行才能精确统计/清理、且绝不误删 `%TEMP%` 下别的软件的文件。
/// 与 [`app_temp_dir`] 的区别：这里**不做** `create_dir_all`，便于纯路径断言。
pub fn app_temp_root() -> PathBuf {
    std::env::temp_dir().join("MangaNest")
}

/// 软件专属临时目录：返回 [`app_temp_root`] 并尽力确保目录存在。
///
/// 建目录失败不 panic（返回路径交给调用方原有错误处理兜底）。
pub fn app_temp_dir() -> PathBuf {
    let p = app_temp_root();
    let _ = fs::create_dir_all(&p);
    p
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
        rename_with_retry(&tmp, path, |a, b| fs::rename(a, b), |d| std::thread::sleep(d))
    })();

    if result.is_err() && tmp.exists() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

const RENAME_RETRIES: u32 = 3;
const RENAME_BACKOFF: std::time::Duration = std::time::Duration::from_millis(50);

/// `fs::rename` 的可注入重试内核：最多 `RENAME_RETRIES` 次尝试，每次失败间隔
/// `RENAME_BACKOFF` 退避。全部失败返回最后一次 `io::Error`（调用方负责清理临时文件、不覆盖目标）。
/// 生产用真 `fs::rename`，测试注入闭包即可确定性断言调用/退避次数，不依赖真实失败或长 sleep。
fn rename_with_retry<R, S>(from: &Path, to: &Path, mut rename: R, mut sleep: S) -> io::Result<()>
where
    R: FnMut(&Path, &Path) -> io::Result<()>,
    S: FnMut(std::time::Duration),
{
    let mut last: Option<io::Error> = None;
    for attempt in 0..RENAME_RETRIES {
        match rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                if attempt + 1 < RENAME_RETRIES {
                    sleep(RENAME_BACKOFF);
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| io::Error::new(io::ErrorKind::Other, "rename failed")))
}

/// 原子改名（同卷）：调用方保证 `from` 已完整落盘；全仓仍只在这里碰 `fs::rename`。
pub fn atomic_rename(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(parent) = to.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    rename_with_retry(from, to, |a, b| fs::rename(a, b), |d| std::thread::sleep(d))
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
/// 瞬时 IO 失败（EACCES/EBUSY/共享冲突）先退避重试，仍失败返回 `status="io"` 且**不改名不隔离**；
/// 只有「能读到但解析失败/结构非法」才隔离成 `.corrupt-*`（隔离前二次读取确认，并在 `backups/` 留字节副本）。
pub fn read_json(
    path: &Path,
    default: Value,
    validate: impl Fn(&Value) -> bool,
) -> (Value, Option<Issue>) {
    read_json_with(
        path,
        default,
        validate,
        |p: &Path| fs::read(p),
        |d: std::time::Duration| std::thread::sleep(d),
    )
}

const IO_RETRIES: u32 = 3;
const IO_BACKOFF: std::time::Duration = std::time::Duration::from_millis(50);
const CONFIRM_DELAY: std::time::Duration = std::time::Duration::from_millis(100);

/// `read_json` 的可测内核：读函数与等待函数均注入，单测不依赖真实权限/墙钟。
pub(crate) fn read_json_with<R, S>(
    path: &Path,
    default: Value,
    validate: impl Fn(&Value) -> bool,
    mut read: R,
    mut sleep: S,
) -> (Value, Option<Issue>)
where
    R: FnMut(&Path) -> io::Result<Vec<u8>>,
    S: FnMut(std::time::Duration),
{
    if !path.is_file() {
        return (default, None);
    }
    let bytes = match read_with_retry(path, &mut read, &mut sleep) {
        Ok(b) => b,
        Err(e) => return io_issue(path, default, format!("读取失败(瞬时，重试后仍失败): {e}")),
    };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(v) if validate(&v) => (v, None),
        other => {
            let detail = match &other {
                Err(e) => e.to_string(),
                Ok(_) => "JSON 结构不符合预期".to_string(),
            };
            // 二次读取确认：间隔 100ms 再读一次，仍坏才隔离；此次读回正常 → 瞬时撕裂，返回新值。
            sleep(CONFIRM_DELAY);
            match read(path) {
                Ok(b2) => match serde_json::from_slice::<Value>(&b2) {
                    Ok(v) if validate(&v) => (v, None),
                    _ => quarantine_and_default(path, default, detail),
                },
                Err(e) => io_issue(path, default, format!("确认读取失败(瞬时): {e}")),
            }
        }
    }
}

fn read_with_retry<R, S>(path: &Path, read: &mut R, sleep: &mut S) -> io::Result<Vec<u8>>
where
    R: FnMut(&Path) -> io::Result<Vec<u8>>,
    S: FnMut(std::time::Duration),
{
    let mut last: Option<io::Error> = None;
    for attempt in 0..IO_RETRIES {
        match read(path) {
            Ok(b) => return Ok(b),
            Err(e) => {
                last = Some(e);
                if attempt + 1 < IO_RETRIES {
                    sleep(IO_BACKOFF);
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| io::Error::new(io::ErrorKind::Other, "read failed")))
}

fn io_issue(path: &Path, default: Value, detail: String) -> (Value, Option<Issue>) {
    let issue = Issue::new(path, "io", format!("{}: {detail}", file_name(path)));
    tracing::error!(path = %path.display(), error = %detail, "读取失败（瞬时），不隔离");
    (default, Some(issue))
}

fn quarantine_and_default(path: &Path, default: Value, detail: String) -> (Value, Option<Issue>) {
    let mut issue = Issue::new(path, "corrupt", format!("{}: {detail}", file_name(path)));
    if let Some(moved) = quarantine_corrupt(path) {
        issue.quarantine = file_name(&moved);
    }
    tracing::error!(path = %path.display(), error = %detail, "文件损坏，已隔离并交回默认值");
    (default, Some(issue))
}

/// 隔离坏文件：先在 `backups/` 留字节副本（保留原件内容），再改名成 `*.corrupt-<时间>`，返回新路径。
/// 供 core 与上层 store 复用：损坏只隔离不删除，且留字节证据可回溯。
pub fn quarantine_corrupt(path: &Path) -> Option<PathBuf> {
    let stamp = chrono_like_stamp();
    if let (Ok(bytes), Some(parent)) = (fs::read(path), path.parent()) {
        let bdir = parent.join("backups");
        if fs::create_dir_all(&bdir).is_ok() {
            let bname = format!("{}-{stamp}.corrupt", file_name(path));
            let bpath = unique_path(bdir.join(bname));
            if let Err(e) = fs::write(&bpath, &bytes) {
                tracing::error!(path = %path.display(), error = %e, "损坏副本写入 backups 失败");
            }
        }
    }
    let dest = unique_path(with_suffix(path, &format!(".corrupt-{stamp}")));
    match rename_with_retry(path, &dest, |a, b| fs::rename(a, b), |d| std::thread::sleep(d)) {
        Ok(()) => Some(dest),
        Err(e) => {
            tracing::error!(path = %path.display(), error = %e, "隔离失败（文件可能被占用）");
            None
        }
    }
}

/// 若 `base` 已存在，依次尝试 `base-1`、`base-2`…直到不冲突；返回可用路径。
/// 用于同秒隔离/备份不覆盖既有证据（`.corrupt-*` 前缀保持不变，既有匹配入口照常命中）。
fn unique_path(base: PathBuf) -> PathBuf {
    if !base.exists() {
        return base;
    }
    let mut n: u32 = 1;
    loop {
        let mut s = base.as_os_str().to_os_string();
        s.push(format!("-{n}"));
        let cand = PathBuf::from(s);
        if !cand.exists() {
            return cand;
        }
        n += 1;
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

    /// 软件临时根固定是 `%TEMP%/MangaNest`：名字以 MangaNest 结尾、父目录就是系统临时目录。
    #[test]
    fn app_temp_root_is_under_system_temp() {
        let root = app_temp_root();
        assert_eq!(root.file_name().and_then(|s| s.to_str()), Some("MangaNest"));
        assert_eq!(root.parent(), Some(std::env::temp_dir().as_path()));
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

    /// 瞬时 IO 失败（首读 Err、次读成功）不得隔离好文件：不产生 `.corrupt-*`，返回真实值。
    #[test]
    fn read_json_io_error_does_not_quarantine_valid_file() {
        let dir = tmpdir();
        let f = dir.join("io.json");
        let good = serde_json::to_vec(&json!({"v": 42})).unwrap();
        fs::write(&f, &good).unwrap();
        let mut calls = 0usize;
        let (got, issue) = read_json_with(
            &f,
            json!({}),
            |x| x.is_object(),
            |_p: &Path| {
                calls += 1;
                if calls == 1 {
                    Err(io::Error::new(io::ErrorKind::WouldBlock, "busy"))
                } else {
                    Ok(good.clone())
                }
            },
            |_d| {},
        );
        assert!(issue.is_none(), "瞬时 IO 重试成功不算问题：{issue:?}");
        assert_eq!(got["v"], json!(42));
        assert!(f.exists(), "好文件不得被隔离改名");
        let names: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["io.json".to_string()], "不应产生 .corrupt-*");
        let _ = fs::remove_dir_all(&dir);
    }

    /// IO 重试仍失败返回 status="io" 且绝不隔离/删除文件（交给调用方回 ok:false）。
    #[test]
    fn read_json_exhausted_io_returns_io_issue_without_quarantine() {
        let dir = tmpdir();
        let f = dir.join("iofail.json");
        fs::write(&f, b"{\"v\":1}").unwrap();
        let (got, issue) = read_json_with(
            &f,
            json!({"d": 1}),
            |x| x.is_object(),
            |_p: &Path| Err(io::Error::new(io::ErrorKind::PermissionDenied, "denied")),
            |_d| {},
        );
        let issue = issue.expect("应当报告 io 问题");
        assert_eq!(issue.status, "io");
        assert_eq!(got["d"], json!(1));
        assert!(f.exists(), "瞬时/权限 IO 失败不得隔离或删除文件");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 真损坏：隔离成 `.corrupt-*`，并在 `backups/` 留字节副本。
    #[test]
    fn read_json_corrupt_is_quarantined_with_backup_copy() {
        let dir = tmpdir();
        let f = dir.join("bad.json");
        fs::write(&f, b"{ broken").unwrap();
        let (got, issue) = read_json(&f, json!({"d": 7}), |x| x.is_object());
        let issue = issue.expect("坏文件应报告");
        assert_eq!(issue.status, "corrupt");
        assert_eq!(got["d"], json!(7));
        assert!(!f.exists(), "隔离后当前路径不应留坏文件");
        assert!(dir.join("backups").is_dir(), "应在 backups/ 留字节副本");
        let backup_n = fs::read_dir(dir.join("backups")).unwrap().count();
        assert!(backup_n >= 1, "backups/ 至少一份字节副本");
        let _ = fs::remove_dir_all(&dir);
    }

    /// DS-02：rename 最多 3 次尝试、每次失败间隔 50ms 退避；全失败返回 Err。
    #[test]
    fn rename_retry_bounded() {
        // 首次失败、第二次成功 → 最多重试后成功，rename 2 次、退避 1 次
        let mut calls = 0usize;
        let mut backs = 0usize;
        let r = rename_with_retry(
            Path::new("a"),
            Path::new("b"),
            |_f, _t| {
                calls += 1;
                if calls == 1 {
                    Err(io::Error::new(io::ErrorKind::Other, "busy"))
                } else {
                    Ok(())
                }
            },
            |_d| backs += 1,
        );
        assert!(r.is_ok(), "首次失败后应重试成功：{r:?}");
        assert_eq!(calls, 2, "首次失败 + 一次成功 = 2 次 rename");
        assert_eq!(backs, 1, "两次尝试之间退避 1 次");

        // 连续 3 次失败 → 返回 Err，rename 恰 3 次、退避 2 次
        let mut calls2 = 0usize;
        let mut backs2 = 0usize;
        let r2 = rename_with_retry(
            Path::new("a"),
            Path::new("b"),
            |_f, _t| {
                calls2 += 1;
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "denied"))
            },
            |_d| backs2 += 1,
        );
        assert!(r2.is_err(), "全部失败应返回 Err");
        assert_eq!(calls2, 3, "最多 3 次尝试");
        assert_eq!(backs2, 2, "3 次尝试之间退避 2 次");
    }

    /// 同秒隔离重名加固：预置既有 `.corrupt-<secs>` 与同名 backups 副本，隔离不得覆盖它们，
    /// 第二次隔离必须拿到不同后缀，且两份证据/备份均保留。
    #[test]
    fn quarantine_keeps_distinct_evidence_within_same_second() {
        let dir = tmpdir();
        let f = dir.join("e.json");
        fs::write(&f, b"LIVE-DATA").unwrap();

        // 预置一份「同秒」隔离件与一份备份副本，模拟同秒既有证据
        let stamp = chrono_like_stamp();
        let preseed = with_suffix(&f, &format!(".corrupt-{stamp}"));
        fs::write(&preseed, b"PREEXISTING-EVIDENCE").unwrap();
        let bdir = dir.join("backups");
        fs::create_dir_all(&bdir).unwrap();
        let prebk = bdir.join(format!("{}-{stamp}.corrupt", file_name(&f)));
        fs::write(&prebk, b"PREEXISTING-BACKUP").unwrap();

        let moved = quarantine_corrupt(&f).expect("隔离应成功");
        assert_ne!(moved, preseed, "第二次隔离必须拿到不同后缀，不能覆盖既有证据");
        assert!(!f.exists(), "原文件应已被移走");
        assert_eq!(
            fs::read(&preseed).unwrap(),
            b"PREEXISTING-EVIDENCE",
            "既有隔离件字节不得被覆盖"
        );
        assert_eq!(fs::read(&moved).unwrap(), b"LIVE-DATA", "新隔离件应保存原文件字节");
        assert_eq!(
            fs::read(&prebk).unwrap(),
            b"PREEXISTING-BACKUP",
            "既有备份副本字节不得被覆盖"
        );
        let bk_n = fs::read_dir(&bdir).unwrap().count();
        assert!(bk_n >= 2, "backups/ 应同时保留既有与新增两份副本，实际 {bk_n}");
        let _ = fs::remove_dir_all(&dir);
    }
}
