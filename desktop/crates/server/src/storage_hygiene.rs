//! 启动存储卫生：清理陈旧原子写临时文件、本软件崩溃转储、WebView2 Crashpad 旧报告。
//!
//! 背景与根因（只读取证结论）：
//! - `atomic_bytes`（`core/src/atomic.rs`）写盘用 `<目标>.tmp-<pid>-<seq>` 临时文件，
//!   正常返回 `Err` 分支已经会 `let _ = fs::remove_file(&tmp)` 尽力自清；但进程被
//!   `panic = "abort"`（release）或 WebView2 初始化失败等**硬崩溃**杀掉时，这个清理
//!   分支根本不会执行，于是 `data/` 根目录留下成堆 `config.json.tmp-<pid>-<seq>` /
//!   `sync_state.json.tmp-<pid>-<seq>` 孤儿（既有 0 字节的「刚 create 就死」，也有
//!   17KB 的「写完还没 rename 就死」）。本模块在启动早期扫一遍 `data/` 根目录的
//!   **直接文件**，只删「文件名形如 `.tmp-<数字>-<数字>` 且 mtime 早于 1 小时」的孤儿，
//!   绝不递归、绝不进子目录（`enhance` 的 `.tmp-<ver>/` 解压目录因此天然被跳过）。
//! - 崩溃转储来自 **Windows WER 默认行为**：`panic = "abort"` 触发未处理 panic 后由
//!   系统在 `%LOCALAPPDATA%\CrashDumps` 落 `MangaNest-<版本>.exe.<pid>.dmp`。代码并未
//!   注册 `LocalDumps` 注册表（grep 无 `LocalDumps`/`SetUnhandledExceptionFilter`/
//!   `minidump`，注册表也未配），这里只做「事后清理」不触碰系统配置。策略：
//!   文件名以 `manganest` 开头（大小写不敏感）且以 `.dmp` 结尾的，>24h 直接删，
//!   且总数最多保留最新 3 个；其它软件的 `.dmp` 一律不碰。
//! - WebView2 `Crashpad\reports\*.dmp`：可能与本进程内嵌 WebView2 运行冲突，只删
//!   mtime 超过 7 天的旧 `.dmp`，且不递归扫 `EBWebView` 其它目录。
//!
//! 所有判定都是纯函数，`now_secs` 与根目录由调用方传入，便于单测构造（不打真实 sleep）。

use std::path::{Path, PathBuf};

/// `data/` 下 `.tmp-*` 孤儿的最小保留年龄：早于 1 小时才清，避免误删另一实例正在写入的临时文件。
pub const ORPHAN_TMP_MAX_AGE_SECS: u64 = 3600;
/// 本软件崩溃转储的保留时长：超过 24 小时直接删（当天刚崩的保留方便排障）。
pub const MANGA_DUMP_MAX_AGE_SECS: u64 = 24 * 3600;
/// 本软件崩溃转储总数上限：无论新旧，最多保留最新 N 个。
pub const MANGA_DUMP_KEEP_NEWEST: usize = 3;
/// WebView2 Crashpad 报告的保留时长：超过 7 天才删（避开运行中的 crashpad）。
pub const CRASHPAD_MAX_AGE_SECS: u64 = 7 * 24 * 3600;

/// 软件专属临时根（`%TEMP%/MangaNest`）里残留的保留时长：超过 24 小时才清。
pub const APP_TEMP_MAX_AGE_SECS: u64 = 24 * 3600;

/// 纯函数：`now - modified` 严格大于 `max_age` 才算过期（恰好等于阈值不算）。
pub fn is_stale_temp(modified_secs: u64, now_secs: u64, max_age_secs: u64) -> bool {
    now_secs.saturating_sub(modified_secs) > max_age_secs
}

/// 当前 Unix 秒（拿不到就回 0，绝不 panic）。
pub(crate) fn now_secs() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 取文件 mtime 的 Unix 秒（拿不到回 `None`）。
fn mtime_secs(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

/// 文件名是否是原子写孤儿：形如 `<任意非空前缀>.tmp-<数字>-<数字>`。
///
/// 这是 `atomic.rs` 里 `with_suffix(path, ".tmp-<pid>-<seq>")` 的真实命名规则。
/// 只认「`.tmp-` 之后恰好两段全数字、用 `-` 分隔」，其它变体（`.tmp-<ver>`、
/// `.bak-*`、`.corrupt-*`）一律不匹配，保证不误删。
fn is_orphan_tmp_name(name: &str) -> bool {
    let Some((stem, tail)) = name.rsplit_once(".tmp-") else {
        return false;
    };
    if stem.is_empty() {
        return false;
    }
    let mut parts = tail.split('-');
    let pid = parts.next().unwrap_or("");
    let seq = parts.next().unwrap_or("");
    if parts.next().is_some() {
        return false;
    }
    !pid.is_empty()
        && !seq.is_empty()
        && pid.bytes().all(|b| b.is_ascii_digit())
        && seq.bytes().all(|b| b.is_ascii_digit())
}

/// 是否是本软件的崩溃转储：大小写不敏感，`manganest` 开头且 `.dmp` 结尾。
fn is_manga_dump(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("manganest") && lower.ends_with(".dmp")
}

/// `root` 根目录下符合原子写孤儿规则（[`is_orphan_tmp_name`]）且陈旧
/// （`now_secs - mtime >= older_than_secs`）的**普通文件**列表（不递归）。
///
/// 供启动清理（[`clean_orphan_tmps`]）与设置页「临时文件」统计/清理共同复用，保证同一套判定规则。
pub(crate) fn orphan_tmp_files(root: &Path, now_secs: u64, older_than_secs: u64) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for ent in rd.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let path = ent.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_orphan_tmp_name(name) {
            continue;
        }
        let Ok(meta) = ent.metadata() else {
            continue;
        };
        let Some(mtime) = mtime_secs(&meta) else {
            continue;
        };
        if now_secs.saturating_sub(mtime) < older_than_secs {
            continue; // 太新：可能是另一实例正在写
        }
        out.push(path);
    }
    out
}

/// 清理 `root` 根目录下陈旧的原子写 `.tmp-*` 孤儿文件（不递归）。
///
/// 只删「文件名匹配 [`is_orphan_tmp_name`] 且 `now_secs - mtime >= older_than_secs`」的
/// **普通文件**；目录（如 `.tmp-<ver>/`）与正常配置一律跳过。返回删除个数。
pub fn clean_orphan_tmps(root: &Path, now_secs: u64, older_than_secs: u64) -> usize {
    let mut removed = 0usize;
    for path in orphan_tmp_files(root, now_secs, older_than_secs) {
        if std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 清理本软件崩溃转储：`manganest*` 开头且 `.dmp` 结尾的旧文件。
///
/// 规则：`now_secs - mtime > older_than_secs` 的直接删；此外按 mtime 从新到旧排序，
/// 排名 `>= keep_newest` 的也删（总数最多保留最新 `keep_newest` 个）。其它软件的
/// `.dmp`（`WeChat.exe.*.dmp`、`chrome.exe.*.dmp` 等）永不匹配、永不删除。返回删除个数。
pub fn clean_manga_dumps(
    dir: &Path,
    now_secs: u64,
    older_than_secs: u64,
    keep_newest: usize,
) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut cands: Vec<(PathBuf, u64)> = Vec::new();
    for ent in rd.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let path = ent.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_manga_dump(name) {
            continue;
        }
        let Ok(meta) = ent.metadata() else {
            continue;
        };
        cands.push((path, mtime_secs(&meta).unwrap_or(u64::MAX)));
    }
    cands.sort_by(|a, b| b.1.cmp(&a.1)); // 新 → 旧
    let mut removed = 0usize;
    for (idx, (path, mtime)) in cands.iter().enumerate() {
        let too_old = now_secs.saturating_sub(*mtime) > older_than_secs;
        let beyond_keep = idx >= keep_newest;
        if (too_old || beyond_keep) && std::fs::remove_file(path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 清理 WebView2 Crashpad `reports` 下的旧 `.dmp`（不递归）。
///
/// 只删 mtime 超过 `older_than_secs`（默认 7 天）的 `.dmp`；新报告保留，避免与
/// 可能正在运行的 crashpad 进程抢文件。返回删除个数。
pub fn clean_crashpad_reports(dir: &Path, now_secs: u64, older_than_secs: u64) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for ent in rd.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let path = ent.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.to_ascii_lowercase().ends_with(".dmp") {
            continue;
        }
        let Ok(meta) = ent.metadata() else {
            continue;
        };
        let Some(mtime) = mtime_secs(&meta) else {
            continue;
        };
        if now_secs.saturating_sub(mtime) > older_than_secs && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// `%LOCALAPPDATA%`（Windows）。取不到返回 `None`。
fn local_app_data() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

/// 弹幕缓存上限（DM-03）：与 `anime_danmaku::CACHE_TTL_SECS` 对齐 7 天，总字节封顶 64MB。
pub const DANMAKU_CACHE_TTL_SECS: u64 = 7 * 24 * 3600;
pub const DANMAKU_CACHE_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// 纯函数：过期（age > ttl）全删；剩余按 mtime 最旧优先淘汰至总字节 ≤ max_bytes。
pub fn plan_cache_prune(
    entries: &[(PathBuf, u64, u64)],
    now_secs: u64,
    ttl_secs: u64,
    max_bytes: u64,
) -> Vec<PathBuf> {
    let mut delete = Vec::new();
    let mut alive: Vec<(PathBuf, u64, u64)> = Vec::new();
    for (p, mtime, size) in entries {
        if now_secs.saturating_sub(*mtime) > ttl_secs {
            delete.push(p.clone());
        } else {
            alive.push((p.clone(), *mtime, *size));
        }
    }
    let mut total: u64 = alive.iter().map(|(_, _, s)| *s).sum();
    alive.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    for (p, _, size) in alive {
        if total <= max_bytes {
            break;
        }
        total = total.saturating_sub(size);
        delete.push(p);
    }
    delete
}

/// 清理 `cache/danmaku/*.json`：过期先删，再按总量上限淘汰最旧。目录不存在/为空返回 0。
pub fn clean_danmaku_cache(dir: &Path, now_secs: u64, ttl_secs: u64, max_bytes: u64) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut entries: Vec<(PathBuf, u64, u64)> = Vec::new();
    for ent in rd.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let path = ent.path();
        let is_json = path
            .extension()
            .and_then(|s| s.to_str())
            .map(|e| e.eq_ignore_ascii_case("json"))
            .unwrap_or(false);
        if !is_json {
            continue;
        }
        let Ok(meta) = ent.metadata() else {
            continue;
        };
        let Some(mtime) = mtime_secs(&meta) else {
            continue;
        };
        entries.push((path, mtime, meta.len()));
    }
    if entries.is_empty() {
        return 0;
    }
    let mut removed = 0usize;
    for path in plan_cache_prune(&entries, now_secs, ttl_secs, max_bytes) {
        if std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 递归清理 `root`（软件专属临时根）内陈旧的文件，并顺手删掉清空后的空目录。
/// 只删 mtime 超过 `max_age_secs` 的文件；被占用/删除失败一律忽略（不 panic、不中断）。
/// 返回删除的文件数。`root` 本身绝不被删除。
pub fn clean_stale_app_temp(root: &Path, now_secs: u64, max_age_secs: u64) -> usize {
    let Ok(rd) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut removed = 0usize;
    for ent in rd.flatten() {
        let path = ent.path();
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if ft.is_dir() {
            removed += clean_stale_app_temp(&path, now_secs, max_age_secs);
            let _ = std::fs::remove_dir(&path); // 仅当已空才成功，失败忽略
        } else if ft.is_file() {
            let stale = ent
                .metadata()
                .ok()
                .and_then(|m| mtime_secs(&m))
                .map(|t| is_stale_temp(t, now_secs, max_age_secs))
                .unwrap_or(false);
            if stale && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// 启动时跑一次存储卫生。失败全程静默（不阻断启动），有清理时打一行 info。
pub fn run_startup(data_dir: &Path) {
    let now = now_secs();
    let n_tmp = clean_orphan_tmps(data_dir, now, ORPHAN_TMP_MAX_AGE_SECS);
    /* DM-03：`cache/danmaku` 纳入启动清理（过期 + 64MB 总量上限）。 */
    let n_dm = clean_danmaku_cache(
        &data_dir.join("cache").join("danmaku"),
        now,
        DANMAKU_CACHE_TTL_SECS,
        DANMAKU_CACHE_MAX_BYTES,
    );
    /* 软件专属临时根（%TEMP%\MangaNest）里的旧残留：只删超过 24h 的，正在用的近期文件保留。 */
    let n_app_tmp = clean_stale_app_temp(
        &mh_core::atomic::app_temp_root(),
        now,
        APP_TEMP_MAX_AGE_SECS,
    );

    let mut n_dump = 0usize;
    let mut n_cp = 0usize;
    if let Some(base) = local_app_data() {
        let dump_dir = base.join("CrashDumps");
        n_dump = clean_manga_dumps(
            &dump_dir,
            now,
            MANGA_DUMP_MAX_AGE_SECS,
            MANGA_DUMP_KEEP_NEWEST,
        );
        let cp_reports = base
            .join("com.manganest.desktop")
            .join("EBWebView")
            .join("Crashpad")
            .join("reports");
        n_cp = clean_crashpad_reports(&cp_reports, now, CRASHPAD_MAX_AGE_SECS);
    }

    if n_tmp > 0 || n_dump > 0 || n_cp > 0 || n_dm > 0 || n_app_tmp > 0 {
        tracing::info!(
            orphan_tmps = n_tmp,
            crash_dumps = n_dump,
            crashpad = n_cp,
            danmaku_cache = n_dm,
            app_temp = n_app_tmp,
            "启动存储卫生清理完成"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// 每个测试独立目录（进程 id + tag + 序号），避免并行互相 remove_dir_all。
    fn tdir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let id = N.fetch_add(1, Ordering::SeqCst);
        let d = std::env::temp_dir().join(format!("mh-hyg-{}-{}-{}", std::process::id(), tag, id));
        let _ = fs::create_dir_all(&d);
        d
    }

    fn touch(path: &Path) {
        let _ = fs::write(path, b"x");
    }

    #[test]
    fn orphan_tmp_rules() {
        let d = tdir("tmp");
        touch(&d.join("config.json.tmp-10184-4"));
        touch(&d.join("sync_state.json.tmp-1632-46"));
        touch(&d.join("config.json"));
        touch(&d.join("config.json.bak-clean-1"));
        touch(&d.join("notatmp.txt"));
        // 把"现在"推到真实 mtime 之后 2 小时 => 两个 .tmp-* 判为陈旧
        let n = clean_orphan_tmps(&d, now_secs() + 2 * 3600, 3600);
        assert_eq!(n, 2, "只删两个陈旧 .tmp-* 孤儿");
        assert!(!d.join("config.json.tmp-10184-4").exists());
        assert!(!d.join("sync_state.json.tmp-1632-46").exists());
        assert!(d.join("config.json").exists(), "正常配置文件不许删");
        assert!(d.join("config.json.bak-clean-1").exists(), "非 .tmp- 后缀不许删");
        assert!(d.join("notatmp.txt").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn fresh_tmp_not_deleted() {
        let d = tdir("fresh");
        touch(&d.join("config.json.tmp-99-1"));
        // now == 真实 mtime，age≈0 < 1h => 保留（防误删并发写入实例）
        let n = clean_orphan_tmps(&d, now_secs(), 3600);
        assert_eq!(n, 0);
        assert!(d.join("config.json.tmp-99-1").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn manga_dumps_old_deleted_others_kept() {
        let d = tdir("dump");
        touch(&d.join("MangaNest-动画版.exe.25764.dmp"));
        touch(&d.join("MangaNest-自用版.exe.28100.dmp"));
        touch(&d.join("manganest.exe.1.dmp"));
        touch(&d.join("WeChat.exe.123.dmp"));
        touch(&d.join("chrome.exe.1.dmp"));
        touch(&d.join("MangaNest-log.txt"));
        // now 推后 25h => manganest dmp 均 >24h 被删；其它软件 dmp 永不删
        let n = clean_manga_dumps(&d, now_secs() + 25 * 3600, 24 * 3600, 3);
        assert_eq!(n, 3, "只删 3 个 manganest 旧转储");
        assert!(!d.join("MangaNest-动画版.exe.25764.dmp").exists());
        assert!(!d.join("MangaNest-自用版.exe.28100.dmp").exists());
        assert!(!d.join("manganest.exe.1.dmp").exists());
        assert!(d.join("WeChat.exe.123.dmp").exists(), "别的软件 dmp 绝不删");
        assert!(d.join("chrome.exe.1.dmp").exists(), "别的软件 dmp 绝不删");
        assert!(d.join("MangaNest-log.txt").exists(), "非 .dmp 不删");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn manga_dumps_keep_newest_cap() {
        let d = tdir("cap");
        for i in 0..5 {
            touch(&d.join(format!("manganest.exe.{i}.dmp")));
        }
        // 不按年龄过期（阈值极大），keep_newest=3 => 删 2 个
        let n = clean_manga_dumps(&d, now_secs(), 999_999_999, 3);
        assert_eq!(n, 2, "总数最多保留最新 3 个");
        let left = fs::read_dir(&d)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
                    .count()
            })
            .unwrap_or(0);
        assert_eq!(left, 3);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn crashpad_7day_rule() {
        let d = tdir("cp_old");
        touch(&d.join("old.dmp"));
        // age 8d > 7d => 删
        let n = clean_crashpad_reports(&d, now_secs() + 8 * 24 * 3600, 7 * 24 * 3600);
        assert_eq!(n, 1);
        assert!(!d.join("old.dmp").exists());

        let d2 = tdir("cp_new");
        touch(&d2.join("new.dmp"));
        // age≈0 < 7d => 保留
        let n2 = clean_crashpad_reports(&d2, now_secs(), 7 * 24 * 3600);
        assert_eq!(n2, 0, "7 天内新报告不删");
        assert!(d2.join("new.dmp").exists());

        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&d2);
    }

    #[test]
    fn dm03_plan_cache_prune_expired_and_cap() {
        let p = |s: &str| PathBuf::from(s);
        let now = 1_000_000u64;
        let ttl = 7 * 24 * 3600;
        let entries = vec![
            (p("old.json"), now - ttl - 1, 10),
            (p("fresh.json"), now - 10, 10),
        ];
        let del = plan_cache_prune(&entries, now, ttl, 100);
        assert_eq!(del, vec![p("old.json")]);

        let entries2 = vec![
            (p("a.json"), now - 300, 40),
            (p("b.json"), now - 200, 40),
            (p("c.json"), now - 100, 40),
        ];
        let del2 = plan_cache_prune(&entries2, now, ttl, 80);
        assert_eq!(del2, vec![p("a.json")]);
        assert!(plan_cache_prune(&entries2, now, ttl, 120).is_empty());
    }

    #[test]
    fn dm03_clean_danmaku_cache_empty_and_files() {
        let d = tdir("dm_empty");
        assert_eq!(
            clean_danmaku_cache(&d.join("missing"), now_secs(), 7 * 24 * 3600, 1024),
            0
        );
        let dm = d.join("cache").join("danmaku");
        let _ = fs::create_dir_all(&dm);
        fs::write(dm.join("keep.json"), vec![b'x'; 10]).unwrap();
        fs::write(dm.join("drop.txt"), b"y").unwrap();
        assert_eq!(
            clean_danmaku_cache(&dm, now_secs() + 8 * 24 * 3600, 7 * 24 * 3600, 1024),
            1
        );
        assert!(!dm.join("keep.json").exists());
        assert!(dm.join("drop.txt").exists(), "非 json 不删");
        let _ = fs::remove_dir_all(&d);
    }

    /// `is_stale_temp`：严格大于阈值才算过期（恰好 24h 不算）。
    #[test]
    fn stale_temp_boundary() {
        let day = 24 * 3600u64;
        assert!(!is_stale_temp(1000, 1000 + day, day), "恰好 24h 不算过期");
        assert!(!is_stale_temp(1000, 1000 + day - 1, day));
        assert!(is_stale_temp(1000, 1000 + day + 1, day), "超过 24h 才过期");
        assert!(is_stale_temp(0, day + 1, day));
        assert!(!is_stale_temp(day + 1, 0, day), "now 早于 mtime 不判过期");
    }

    /// `clean_stale_app_temp`：陈旧文件删、近期文件留、空目录收走、根本身不删。
    #[test]
    fn clean_stale_app_temp_recurses_and_protects_fresh() {
        use std::time::{Duration, SystemTime};
        let root = tdir("apptmp");
        let old = root.join("old.bin");
        let fresh = root.join("fresh.bin");
        fs::write(&old, vec![1u8; 10]).unwrap();
        fs::write(&fresh, vec![2u8; 10]).unwrap();
        // 把 old 的 mtime 倒推到 25 小时前
        let past = SystemTime::now() - Duration::from_secs(25 * 3600);
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&old) {
            let _ = f.set_times(std::fs::FileTimes::new().set_modified(past));
        }
        let nested = root.join("sub").join("deeper");
        fs::create_dir_all(&nested).unwrap();
        let old2 = nested.join("old2.bin");
        fs::write(&old2, vec![3u8; 5]).unwrap();
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&old2) {
            let _ = f.set_times(std::fs::FileTimes::new().set_modified(past));
        }

        let removed = clean_stale_app_temp(&root, now_secs(), APP_TEMP_MAX_AGE_SECS);
        assert_eq!(removed, 2, "两枚超过 24h 的文件应被删");
        assert!(!old.exists());
        assert!(!old2.exists());
        assert!(fresh.exists(), "近期文件必须保留");
        assert!(!root.join("sub").exists(), "清空后的空目录应被收走");
        assert!(root.is_dir(), "根目录本身绝不删");
        let _ = fs::remove_dir_all(&root);
    }

    /// `clean_stale_app_temp` 只作用于传入的 `MangaNest` 根子树：绝不下钻删除同级
    /// `MangaNest-UserData`（登录数据兜底目录），即便它名字前缀相同、同样是「老文件」。
    #[test]
    fn clean_stale_app_temp_stays_in_subtree_not_sibling() {
        use std::time::{Duration, SystemTime};
        let parent = tdir("apptmp-scope");
        let app = parent.join("MangaNest");
        let sibling = parent.join("MangaNest-UserData");
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        let app_old = app.join("a.bin");
        let sib_old = sibling.join("login.json");
        fs::write(&app_old, vec![1u8; 4]).unwrap();
        fs::write(&sib_old, b"token").unwrap();
        let past = SystemTime::now() - Duration::from_secs(30 * 3600);
        for p in [&app_old, &sib_old] {
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(p) {
                let _ = f.set_times(std::fs::FileTimes::new().set_modified(past));
            }
        }
        let removed = clean_stale_app_temp(&app, now_secs(), APP_TEMP_MAX_AGE_SECS);
        assert_eq!(removed, 1, "只删 MangaNest 根内的老文件");
        assert!(!app_old.exists(), "MangaNest 内老文件被清");
        assert!(sib_old.exists(), "同级 MangaNest-UserData 绝不能被清");
        assert!(sibling.is_dir(), "同级目录本身保留");
        let _ = fs::remove_dir_all(&parent);
    }
}
