//! 按需回收工作集（Windows）。
//!
//! 口径照抄现版 `memtrim.py`，顺序不能松：
//! ① 空闲时内存数字要低；② 阅读器过场动画不能卡。
//!
//! 所以回收要同时满足：
//! 1. **过场中不收**（`hold()`：全屏黑幕那几百毫秒由调用方按住）；
//! 2. **阅读器开着不收**：翻页本来就是内存最紧、最不能卡的时段；
//! 3. **不空闲不收**：最近 `IDLE_SEC` 秒没有任何 `/api/` 请求；
//! 4. 距上次回收 ≥ `MIN_GAP_SEC`，工作集 ≥ `HIGH_WATER_MB`。
//!
//! 代价说清楚：正在看书时数字会回到 150~240MB，因为那会儿的内存是真在用；
//! **停下来看一眼任务管理器时**才是 20~70MB。设 `MANGANEST_MEMTRIM_AGGRESSIVE=1`
//! 只放宽第 3 条，过场与阅读器两条永远不放。
//!
//! ⚠ 只影响**工作集**（任务管理器「内存」那一列），进程的提交/私有内存不变。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use std::sync::LazyLock as Lazy;
use serde_json::{json, Value};

/// 最近这么久没有"人在用"的请求才算空闲。
pub const IDLE_SEC: f64 = 25.0;
/// 多久看一次（只看一眼工作集数字，很便宜）。
const TICK_SEC: u64 = 20;
/// 开机后先让首屏和第一波操作过去。
const BOOT_DELAY_SEC: u64 = 20;
/// 工作集低于这个数就不折腾（MB）。
pub const HIGH_WATER_MB: f64 = 120.0;
/// 两次真回收之间至少隔这么久（秒）。
const MIN_GAP_SEC: f64 = 90.0;
/// 激进模式的水位（只在显式开启时生效）。
const AGGRESSIVE_AT_MB: f64 = 160.0;
/// 阅读器租约：前端每 3 分钟续一次，漏报关闭也能自己过期。
const READER_LEASE_SEC: u64 = 480;
/// 环境变量：恢复"边用边收"（过场 / 阅读器两道闸仍然有效）。
pub const ENV_AGGRESSIVE: &str = "MANGANEST_MEMTRIM_AGGRESSIVE";

#[derive(Clone, Default)]
struct Stats {
    n: u64,
    at: f64,
    before: f64,
    after: f64,
    skip: u64,
    held: u64,
}

static STARTED: AtomicBool = AtomicBool::new(false);
static LAST_HIT_MS: AtomicU64 = AtomicU64::new(0);
static READER_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static HOLD_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static LAST_TRIM_MS: AtomicU64 = AtomicU64::new(0);
static STATS: Lazy<Mutex<Stats>> = Lazy::new(|| Mutex::new(Stats::default()));

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_secs() -> f64 {
    crate::clock::now_secs_f64()
}

/// 一次"人在用"的请求。由诊断中间件调用（只记 `/api/`）。
pub fn touch() {
    LAST_HIT_MS.store(now_ms(), Ordering::SeqCst);
}

/// 阅读器开/关的报告。`on=true` 是**续租**，不是永久置真。
pub fn set_reader(on: bool) {
    let until = if on {
        now_ms() + READER_LEASE_SEC * 1000
    } else {
        0
    };
    READER_UNTIL_MS.store(until, Ordering::SeqCst);
}

/// 按住回收 `secs` 秒（过场专用）。按住 ≠ 取消：过场完了照常按规则收。
pub fn hold(secs: f64) {
    let until = now_ms() + (secs.max(0.0) * 1000.0) as u64;
    let mut cur = HOLD_UNTIL_MS.load(Ordering::SeqCst);
    while until > cur {
        match HOLD_UNTIL_MS.compare_exchange(cur, until, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => break,
            Err(v) => cur = v,
        }
    }
}

pub fn reader_open() -> bool {
    READER_UNTIL_MS.load(Ordering::SeqCst) > now_ms()
}

pub fn held_for() -> f64 {
    let until = HOLD_UNTIL_MS.load(Ordering::SeqCst);
    let now = now_ms();
    if until > now {
        (until - now) as f64 / 1000.0
    } else {
        0.0
    }
}

pub fn aggressive() -> bool {
    std::env::var(ENV_AGGRESSIVE)
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

/// (私有字节, 工作集)，MB。拿不到回 (0, 0)，调用方别拿它做判断。
///
/// **泄漏只认私有字节**（= 提交量，只由分配/释放决定）；工作集会被系统按需
/// 压走，任务管理器那一列「内存」看起来会小得离谱。曾出现过的 8.8GB 就是
/// 只看工作集时误判成"还行"的。
#[cfg(windows)]
pub fn counters_mb() -> (f64, f64) {
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let mut c = PROCESS_MEMORY_COUNTERS::default();
        c.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb).is_ok() {
            (
                c.PagefileUsage as f64 / 1048576.0,
                c.WorkingSetSize as f64 / 1048576.0,
            )
        } else {
            (0.0, 0.0)
        }
    }
}

#[cfg(not(windows))]
pub fn counters_mb() -> (f64, f64) {
    (0.0, 0.0)
}

/// 当前进程工作集（MB）。拿不到回 0，调用方别拿它做判断。
pub fn rss_mb() -> f64 {
    counters_mb().1
}

/// 当前进程私有字节（MB）。判泄漏看这个。
pub fn private_mb() -> f64 {
    counters_mb().0
}

/// 给诊断页/自检的快照。
pub fn snapshot() -> Value {
    let s = STATS.lock().unwrap_or_else(|e| e.into_inner()).clone();
    json!({
        "n": s.n,
        "at": s.at,
        "before": (s.before * 10.0).round() / 10.0,
        "after": (s.after * 10.0).round() / 10.0,
        "skip": s.skip,
        "held": s.held,
        "hold": (held_for() * 100.0).round() / 100.0,
        "reader": reader_open(),
        "aggressive": aggressive(),
    })
}

/// `ok_to_trim` 的输入。拆成结构是为了能单测这几道闸。
#[derive(Clone, Copy, Debug)]
pub struct Gate {
    /// 当前工作集（MB）
    pub ws: f64,
    /// 距最近一次 /api 请求（毫秒）
    pub idle_ms: u64,
    /// 距上次回收（毫秒）
    pub since_trim_ms: u64,
    pub held: bool,
    pub reader: bool,
    pub aggressive: bool,
}

pub fn ok_to_trim(g: Gate) -> bool {
    if g.held || g.reader {
        return false;
    }
    if g.ws < HIGH_WATER_MB {
        return false;
    }
    if (g.since_trim_ms as f64) / 1000.0 < MIN_GAP_SEC {
        return false;
    }
    if g.aggressive && g.ws >= AGGRESSIVE_AT_MB {
        return true;
    }
    (g.idle_ms as f64) / 1000.0 >= IDLE_SEC
}

/// 真回收（不判闸）。`trim()` 判完四道闸才走这里；单测直接调它验证落下去了。
fn trim_raw() -> (f64, f64) {
    let before = rss_mb();
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::ProcessStatus::EmptyWorkingSet;
        use windows::Win32::System::Threading::GetCurrentProcess;
        let _ = EmptyWorkingSet(GetCurrentProcess());
    }
    // EmptyWorkingSet 之后立刻读，数字会小得离谱（页还没走完）—— 等 150ms 再读
    std::thread::sleep(Duration::from_millis(150));
    let after = rss_mb();
    {
        let mut s = STATS.lock().unwrap_or_else(|e| e.into_inner());
        s.n += 1;
        s.at = now_secs();
        s.before = before;
        s.after = after;
    }
    (before, after)
}

/// 回收一次工作集。过场/阅读器两道闸**在这里再判一遍**：
/// 任何调用方都无权越过（现版原话：那两条是动画的命脉）。
pub fn trim() -> (f64, f64) {
    let before = rss_mb();
    if held_for() > 0.0 {
        let mut s = STATS.lock().unwrap_or_else(|e| e.into_inner());
        s.held += 1;
        return (before, before);
    }
    if reader_open() || before < HIGH_WATER_MB {
        let mut s = STATS.lock().unwrap_or_else(|e| e.into_inner());
        s.skip += 1;
        return (before, before);
    }
    trim_raw()
}

/// 起后台线程（重复调用无害）。只在 `serve()` 里调，测试不跑它。
pub fn start() {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("mh-memtrim".into())
        .spawn(|| {
            std::thread::sleep(Duration::from_secs(BOOT_DELAY_SEC));
            loop {
                let now = now_ms();
                let last_hit = LAST_HIT_MS.load(Ordering::SeqCst);
                let g = Gate {
                    ws: rss_mb(),
                    idle_ms: if last_hit == 0 {
                        0
                    } else {
                        now.saturating_sub(last_hit)
                    },
                    since_trim_ms: now.saturating_sub(LAST_TRIM_MS.load(Ordering::SeqCst)),
                    held: held_for() > 0.0,
                    reader: reader_open(),
                    aggressive: aggressive(),
                };
                if ok_to_trim(g) {
                    let (b, a) = trim();
                    LAST_TRIM_MS.store(now_ms(), Ordering::SeqCst);
                    if b - a >= 8.0 {
                        tracing::info!(before = %format!("{b:.0}"), after = %format!("{a:.0}"), "空闲回收工作集");
                    }
                }
                std::thread::sleep(Duration::from_secs(TICK_SEC));
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Gate {
        Gate {
            ws: 200.0,
            idle_ms: 30_000,
            since_trim_ms: 100_000,
            held: false,
            reader: false,
            aggressive: false,
        }
    }

    #[test]
    fn idle_and_high_water_are_required() {
        assert!(ok_to_trim(base()));
        assert!(!ok_to_trim(Gate { ws: 100.0, ..base() }), "低于水位不收");
        assert!(!ok_to_trim(Gate { idle_ms: 5_000, ..base() }), "刚动过不收");
        assert!(!ok_to_trim(Gate { since_trim_ms: 10_000, ..base() }), "间隔不够");
    }

    #[test]
    fn transitions_and_reader_always_block() {
        assert!(!ok_to_trim(Gate { held: true, ..base() }));
        assert!(!ok_to_trim(Gate { reader: true, ..base() }));
        // 激进模式也不许越过这两条
        assert!(!ok_to_trim(Gate {
            held: true,
            aggressive: true,
            idle_ms: 0,
            ..base()
        }));
        assert!(!ok_to_trim(Gate {
            reader: true,
            aggressive: true,
            idle_ms: 0,
            ..base()
        }));
    }

    #[test]
    fn aggressive_skips_idle_but_not_water() {
        assert!(ok_to_trim(Gate {
            aggressive: true,
            idle_ms: 0,
            ws: 180.0,
            ..base()
        }));
        assert!(!ok_to_trim(Gate {
            aggressive: true,
            idle_ms: 0,
            ws: 130.0,
            ..base()
        }));
    }

    #[test]
    fn snapshot_has_frontend_shape() {
        let v = snapshot();
        for k in [
            "n",
            "at",
            "before",
            "after",
            "skip",
            "held",
            "hold",
            "reader",
            "aggressive",
        ] {
            assert!(v.get(k).is_some(), "缺 {k}");
        }
    }

    #[test]
    fn reader_lease_expires_and_hold_extends() {
        set_reader(true);
        assert!(reader_open());
        set_reader(false);
        assert!(!reader_open());
        hold(0.4);
        assert!(held_for() > 0.0);
        assert!(held_for() <= 0.5);
    }

    /// 真回收一次：把工作集顶到水位以上，EmptyWorkingSet 之后必须明显下降。
    /// 这是 Windows API 行为，不依赖上面的闸门逻辑，所以直接调 `trim_raw`。
    #[cfg(windows)]
    #[test]
    fn empty_working_set_actually_drops_the_number() {
        let mut hog = vec![7u8; 150 * 1024 * 1024];
        for i in (0..hog.len()).step_by(4096) {
            hog[i] = 1;
        }
        let before = rss_mb();
        assert!(before > HIGH_WATER_MB, "测试进程工作集没到水位：{before}");
        let (b, a) = trim_raw();
        assert!(a < b, "回收后工作集应下降：{b} -> {a}");
        drop(hog);
    }
}
