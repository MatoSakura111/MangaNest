//! 工作集回收与诊断口径（Windows）。
//!
//! 口径（03 §B2/§C1）：
//! - 自动定时 `EmptyWorkingSet` 已撤除：它只压宿主工作集 WS，不动
//!   Private/Commit（`PagefileUsage`），周期性触发只会制造"掉数→缺页回涨"的假降锯齿。
//! - 不再有周期性后台 `EmptyWorkingSet`；只保留显式手动 `trim()` 与
//!   事件驱动的 `reclaim_tree()`（播放器关闭后 / 失焦降档时，回收当前进程
//!   + WebView2 子进程树工作集）。过场（`hold`）与阅读器（`reader`）两道闸
//!   依然永远拦截，任何调用方都无权越过。
//! - 所有时间量走单调时钟 `Instant`，避免系统校时跳变影响租约/间隔计算。
//! - `snapshot()` 同时给出 WS 与 Private：只有 Private 才是真实占用，
//!   WS 下降不得当作"真回收"上报。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use std::sync::LazyLock as Lazy;
use serde_json::{json, Value};

/// 最近这么久没有"人在用"的请求才算空闲。
pub const IDLE_SEC: f64 = 25.0;
/// 工作集低于这个数就不折腾（MB）。
pub const HIGH_WATER_MB: f64 = 120.0;
/// 两次手动回收之间至少隔这么久（秒）。
const MIN_GAP_SEC: f64 = 90.0;
/// 激进模式的水位（只在显式开启且显式手动调用时参与判定）。
const AGGRESSIVE_AT_MB: f64 = 160.0;
/// 阅读器租约：前端每 3 分钟续一次，漏报关闭也能自己过期。
pub const READER_LEASE_SEC: u64 = 480;
/// 服务端租约绝对硬上限：即便前端一直续租，首次开启后最多 30 分钟强制失效。
pub const READER_LEASE_MAX_SEC: u64 = 30 * 60;
/// 哨兵：表示当前没有生效的阅读器租约起点（避免与 `now_ms()==0` 混淆）。
const READER_SINCE_NONE: u64 = u64::MAX;
/// 环境变量：保留旧消费方形状（`snapshot.aggressive`），不再开启自动回收。
pub const ENV_AGGRESSIVE: &str = "MANGANEST_MEMTRIM_AGGRESSIVE";

#[derive(Clone, Default)]
struct Stats {
    n: u64,
    at: f64,
    before: f64,
    after: f64,
    private_before: f64,
    private_after: f64,
    skip: u64,
    held: u64,
}

static EPOCH: Lazy<Instant> = Lazy::new(Instant::now);
static LAST_HIT_MS: AtomicU64 = AtomicU64::new(0);
static READER_SINCE_MS: AtomicU64 = AtomicU64::new(READER_SINCE_NONE);
static READER_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static HOLD_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static LAST_TRIM_MS: AtomicU64 = AtomicU64::new(0);
static STATS: Lazy<Mutex<Stats>> = Lazy::new(|| Mutex::new(Stats::default()));

/// 单调毫秒（进程内 `Instant` 起点）。不受系统校时跳变影响。
fn now_ms() -> u64 {
    EPOCH.elapsed().as_millis() as u64
}

fn now_secs() -> f64 {
    crate::clock::now_secs_f64()
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// 纯函数：租约下次状态 `(until_ms, since_ms)`。
/// `on=false` 立即释放；`on=true` 续租，但不超过首次开启后的 `READER_LEASE_MAX_SEC`。
fn lease_next(prev_since_ms: u64, now_ms: u64, on: bool) -> (u64, u64) {
    if !on {
        return (0, READER_SINCE_NONE);
    }
    let since = if prev_since_ms == READER_SINCE_NONE {
        now_ms
    } else {
        prev_since_ms
    };
    let cap = since.saturating_add(READER_LEASE_MAX_SEC.saturating_mul(1000));
    let until = now_ms
        .saturating_add(READER_LEASE_SEC.saturating_mul(1000))
        .min(cap);
    (until, since)
}

fn lease_open_at(until_ms: u64, now_ms: u64) -> bool {
    until_ms > now_ms
}

/// 纯函数：只有真的执行了回收才推进 `LAST_TRIM_MS`，且保持单调不回退。
fn next_last_trim(prev_ms: u64, now_ms: u64, trimmed: bool) -> u64 {
    if trimmed {
        prev_ms.max(now_ms)
    } else {
        prev_ms
    }
}

/// 播放器关闭后延迟多久再回收：等 mpv 线程完全退出并释放堆后再压工作集。
pub const RECLAIM_DELAY_MS: u64 = 400;
/// 两次事件驱动回收之间最小间隔：快速切番/反复进出时合并，避免抖动。
pub const RECLAIM_MIN_GAP_MS: u64 = 1800;

/// 一次主动回收请求的纯决策结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReclaimDecision {
    /// 允许调度一次回收（调用方须随后 `finish` 或 `abort`）。
    Run,
    /// 播放器仍在播放：不得回收。
    SkipPlaying,
    /// 上一次回收仍在执行：合并进当前这次。
    SkipInFlight,
    /// 距离上次回收不足 `RECLAIM_MIN_GAP_MS`：合并到已完成的回收。
    Coalesced,
}

/// 主动回收的限频/合并纯状态机（时钟注入，可单测，不依赖真实时间）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReclaimPolicy {
    last_ms: Option<u64>,
    in_flight: bool,
}

impl ReclaimPolicy {
    pub const fn new() -> Self {
        Self {
            last_ms: None,
            in_flight: false,
        }
    }

    /// 播放器关闭等显式事件请求回收；播放中或限频窗口内一律不执行。
    pub fn request(&mut self, now_ms: u64, playing: bool) -> ReclaimDecision {
        if playing {
            return ReclaimDecision::SkipPlaying;
        }
        if self.in_flight {
            return ReclaimDecision::SkipInFlight;
        }
        if let Some(last) = self.last_ms {
            if now_ms.saturating_sub(last) < RECLAIM_MIN_GAP_MS {
                return ReclaimDecision::Coalesced;
            }
        }
        self.in_flight = true;
        ReclaimDecision::Run
    }

    /// 回收结束（无论成功或部分失败都记账，避免失败路径反复重试抖动）。
    pub fn finish(&mut self, now_ms: u64) {
        self.in_flight = false;
        self.last_ms = Some(self.last_ms.map_or(now_ms, |prev| prev.max(now_ms)));
    }

    /// 调度失败或执行前发现已重新起播：只释放 in_flight，不占限频窗口，下次可重试。
    pub fn abort(&mut self) {
        self.in_flight = false;
    }

    pub fn in_flight(&self) -> bool {
        self.in_flight
    }
}

/// 一次"人在用"的请求。由诊断中间件调用（只记 `/api/`）。
pub fn touch() {
    LAST_HIT_MS.store(now_ms(), Ordering::SeqCst);
}

/// 阅读器开/关的报告。`on=true` 是**续租**（受硬上限约束），不是永久置真。
pub fn set_reader(on: bool) {
    let now = now_ms();
    let prev = READER_SINCE_MS.load(Ordering::SeqCst);
    if !on {
        READER_SINCE_MS.store(READER_SINCE_NONE, Ordering::SeqCst);
        READER_UNTIL_MS.store(0, Ordering::SeqCst);
        return;
    }
    let (until, since) = lease_next(prev, now, true);
    READER_SINCE_MS.store(since, Ordering::SeqCst);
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
    lease_open_at(READER_UNTIL_MS.load(Ordering::SeqCst), now_ms())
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
/// **泄漏只认私有字节**（= 提交量 `PagefileUsage`，只由分配/释放决定）；
/// 工作集会被系统按需压走，任务管理器那一列「内存」看起来会小得离谱。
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

/// 当前进程私有字节（MB，`PagefileUsage`）。判泄漏/判真实占用只看这个。
pub fn private_mb() -> f64 {
    counters_mb().0
}

/// 纯函数：按 `(pid, ppid, private_bytes)` 表汇总 `root_pid` 及其全部后代的私有字节。
/// 表不要求父子顺序（循环到不动点），防子进程先于父进程出现在快照里。
pub fn tree_private_sum(root_pid: u32, rows: &[(u32, u32, u64)]) -> u64 {
    let mut seen = std::collections::HashSet::new();
    seen.insert(root_pid);
    let mut total = 0u64;
    for &(pid, _, bytes) in rows {
        if pid == root_pid {
            total = total.saturating_add(bytes);
        }
    }
    loop {
        let mut grew = false;
        for &(pid, ppid, bytes) in rows {
            if !seen.contains(&pid) && seen.contains(&ppid) {
                seen.insert(pid);
                total = total.saturating_add(bytes);
                grew = true;
            }
        }
        if !grew {
            break;
        }
    }
    total
}

/// 纯函数：从 `(pid, ppid)` 进程表选出 `root_pid` 及其全部后代 PID（含 root 自身）。
/// 不要求父子顺序（循环到不动点），跳过 PID 0（System Idle），结果去重保序。
pub fn tree_pids(root_pid: u32, rows: &[(u32, u32)]) -> Vec<u32> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    if root_pid != 0 {
        seen.insert(root_pid);
        out.push(root_pid);
    }
    loop {
        let mut grew = false;
        for &(pid, ppid) in rows {
            if pid != 0 && !seen.contains(&pid) && seen.contains(&ppid) {
                seen.insert(pid);
                out.push(pid);
                grew = true;
            }
        }
        if !grew {
            break;
        }
    }
    out
}

/// 当前进程树（宿主 + 所有后代，含 WebView2 浏览器/GPU/渲染子进程）的 `(pid, ppid)` 表。
#[cfg(windows)]
fn process_rows() -> Vec<(u32, u32)> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let mut rows = Vec::new();
    unsafe {
        let snap = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            Ok(h) => h,
            Err(_) => return rows,
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                rows.push((entry.th32ProcessID, entry.th32ParentProcessID));
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    rows
}

/// 当前进程树（宿主 + 所有后代，含 WebView2 浏览器/GPU/渲染子进程）Private 合计（MB）。
/// 拿不到快照时退回宿主单进程 `private_mb()`，调用方按阈值判定即可。
#[cfg(windows)]
pub fn tree_private_mb() -> f64 {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let me = unsafe { GetCurrentProcessId() };
    let pids = tree_pids(me, &process_rows());
    let mut total = 0u64;
    for pid in pids {
        if pid == 0 {
            continue;
        }
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                let mut counters = PROCESS_MEMORY_COUNTERS::default();
                counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                if GetProcessMemoryInfo(handle, &mut counters, counters.cb).is_ok() {
                    total = total.saturating_add(counters.PagefileUsage as u64);
                }
                let _ = CloseHandle(handle);
            }
        }
    }
    if total == 0 {
        private_mb()
    } else {
        total as f64 / 1048576.0
    }
}

#[cfg(not(windows))]
pub fn tree_private_mb() -> f64 {
    private_mb()
}

/// 给诊断页/自检的快照。
///
/// 现有字段 `n/at/before/after/skip/held/hold/reader/aggressive` 只增不改；
/// 新增 `private_mb/working_set_mb/private_before/private_after/manual_only/last_trim_age_ms`，
/// 明确区分 WS（可被系统换出）与 Private（真实提交）。
pub fn snapshot() -> Value {
    let s = STATS.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let (private_now, ws_now) = counters_mb();
    let last = LAST_TRIM_MS.load(Ordering::SeqCst);
    let last_age = if last == 0 {
        Value::Null
    } else {
        json!(now_ms().saturating_sub(last))
    };
    json!({
        "n": s.n,
        "at": s.at,
        "before": round1(s.before),
        "after": round1(s.after),
        "private_before": round1(s.private_before),
        "private_after": round1(s.private_after),
        "private_mb": round1(private_now),
        "working_set_mb": round1(ws_now),
        "skip": s.skip,
        "held": s.held,
        "hold": (held_for() * 100.0).round() / 100.0,
        "reader": reader_open(),
        "aggressive": aggressive(),
        "manual_only": true,
        "last_trim_age_ms": last_age,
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

struct TrimReport {
    ws_before: f64,
    ws_after: f64,
    private_before: f64,
    private_after: f64,
}

#[cfg(windows)]
fn empty_working_set_current() -> bool {
    use windows::Win32::System::ProcessStatus::EmptyWorkingSet;
    use windows::Win32::System::Threading::GetCurrentProcess;
    unsafe { EmptyWorkingSet(GetCurrentProcess()).is_ok() }
}

#[cfg(not(windows))]
fn empty_working_set_current() -> bool {
    false
}

fn record_trim(ws_before: f64, ws_after: f64, private_before: f64, private_after: f64) {
    let mut s = STATS.lock().unwrap_or_else(|e| e.into_inner());
    s.n += 1;
    s.at = now_secs();
    s.before = ws_before;
    s.after = ws_after;
    s.private_before = private_before;
    s.private_after = private_after;
}

/// 真回收（不判闸）。`trim()` 判完闸才走这里；单测直接调它验证落下去的效果。
fn trim_raw() -> TrimReport {
    let (private_before, ws_before) = counters_mb();
    let _ = empty_working_set_current();
    // EmptyWorkingSet 之后立刻读，数字会小得离谱（页还没走完）—— 等 150ms 再读
    std::thread::sleep(Duration::from_millis(150));
    let (private_after, ws_after) = counters_mb();
    record_trim(ws_before, ws_after, private_before, private_after);
    TrimReport {
        ws_before,
        ws_after,
        private_before,
        private_after,
    }
}

/// 进程树工作集回收的统计结果（失败安全，不用于判真实占用）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TreeTrimReport {
    /// 尝试处理的进程数（含宿主自身）。
    pub attempted: usize,
    /// `EmptyWorkingSet` 成功的进程数。
    pub trimmed: usize,
    /// 权限不足 / 进程已退出 / 调用失败而跳过的进程数。
    pub failed: usize,
}

#[cfg(windows)]
fn trim_tree_platform() -> TreeTrimReport {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::ProcessStatus::EmptyWorkingSet;
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
    };
    let me = unsafe { GetCurrentProcessId() };
    let pids = tree_pids(me, &process_rows());
    let mut rep = TreeTrimReport::default();
    for pid in pids {
        rep.attempted += 1;
        if pid == me {
            if empty_working_set_current() {
                rep.trimmed += 1;
            } else {
                rep.failed += 1;
            }
            continue;
        }
        let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA;
        match unsafe { OpenProcess(access, false, pid) } {
            Ok(handle) => {
                let ok = unsafe { EmptyWorkingSet(handle).is_ok() };
                if ok {
                    rep.trimmed += 1;
                } else {
                    rep.failed += 1;
                }
                let _ = unsafe { CloseHandle(handle) };
            }
            Err(_) => rep.failed += 1,
        }
    }
    rep
}

#[cfg(not(windows))]
fn trim_tree_platform() -> TreeTrimReport {
    TreeTrimReport::default()
}

/// 事件驱动的进程树回收：对当前进程 + 全部子进程（含 WebView2 浏览器/GPU/渲染）
/// 调用 `EmptyWorkingSet`。过场/阅读器两道闸仍强制拦截；失败/权限/退出竞态只记数不 panic。
pub fn reclaim_tree() -> TreeTrimReport {
    if held_for() > 0.0 || reader_open() {
        let mut s = STATS.lock().unwrap_or_else(|e| e.into_inner());
        if held_for() > 0.0 {
            s.held += 1;
        } else {
            s.skip += 1;
        }
        return TreeTrimReport::default();
    }
    let (private_before, ws_before) = counters_mb();
    let rep = trim_tree_platform();
    // 与 trim_raw 相同：等页表回写后再采样，避免立刻读数失真。
    std::thread::sleep(Duration::from_millis(150));
    let (private_after, ws_after) = counters_mb();
    record_trim(ws_before, ws_after, private_before, private_after);
    let now = now_ms();
    let prev = LAST_TRIM_MS.load(Ordering::SeqCst);
    LAST_TRIM_MS.store(next_last_trim(prev, now, rep.trimmed > 0), Ordering::SeqCst);
    if ws_before - ws_after >= 8.0 || rep.failed > 0 {
        tracing::info!(
            attempted = rep.attempted,
            trimmed = rep.trimmed,
            failed = rep.failed,
            ws_before = %format!("{:.0}", ws_before),
            ws_after = %format!("{:.0}", ws_after),
            "进程树主动回收工作集"
        );
    }
    rep
}

/// 显式手动回收一次工作集。过场/阅读器两道闸**在这里再判一遍**：
/// 任何调用方都无权越过；只有真的执行了回收才更新 `LAST_TRIM_MS`。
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
    let rep = trim_raw();
    let now = now_ms();
    let prev = LAST_TRIM_MS.load(Ordering::SeqCst);
    LAST_TRIM_MS.store(next_last_trim(prev, now, true), Ordering::SeqCst);
    if rep.ws_before - rep.ws_after >= 8.0 {
        tracing::info!(
            ws_before = %format!("{:.0}", rep.ws_before),
            ws_after = %format!("{:.0}", rep.ws_after),
            private_before = %format!("{:.1}", rep.private_before),
            private_after = %format!("{:.1}", rep.private_after),
            "手动回收工作集（仅压 WS，不动 Private）"
        );
    }
    (rep.ws_before, rep.ws_after)
}

/// 自动后台回收线程已撤除（03 §C1）：不再周期性 `EmptyWorkingSet` 制造 WS 假降。
/// 保留空实现兼容 `serve()` 的启动调用；`trim()` 仅供显式手动诊断调用。
pub fn start() {}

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

    /// MEM-02：`ok_to_trim(Gate)` 全组合真值表（表驱动）。
    #[test]
    fn gate_truth_table_all_combinations() {
        let ws_list = [100.0_f64, 130.0, 160.0, 200.0];
        let idle_list = [5_000_u64, 25_000, 40_000];
        let since_list = [10_000_u64, 90_000, 150_000];
        for &ws in &ws_list {
            for &idle_ms in &idle_list {
                for &since_trim_ms in &since_list {
                    for &held in &[false, true] {
                        for &reader in &[false, true] {
                            for &aggressive in &[false, true] {
                                let g = Gate {
                                    ws,
                                    idle_ms,
                                    since_trim_ms,
                                    held,
                                    reader,
                                    aggressive,
                                };
                                let expected = !held
                                    && !reader
                                    && ws >= HIGH_WATER_MB
                                    && (since_trim_ms as f64) / 1000.0 >= MIN_GAP_SEC
                                    && ((aggressive && ws >= AGGRESSIVE_AT_MB)
                                        || (idle_ms as f64) / 1000.0 >= IDLE_SEC);
                                assert_eq!(ok_to_trim(g), expected, "gate mismatch: {g:?}");
                            }
                        }
                    }
                }
            }
        }
    }

    /// MEM-02：LAST_TRIM 只在真回收时推进且单调不回退。
    #[test]
    fn last_trim_only_advances_on_real_trim_and_is_monotonic() {
        assert_eq!(next_last_trim(0, 100, false), 0, "未真回收不得更新");
        assert_eq!(next_last_trim(0, 100, true), 100);
        assert_eq!(next_last_trim(100, 50, true), 100, "单调时钟不得回退");
        assert_eq!(next_last_trim(100, 150, true), 150);
    }

    /// MEM-07：快照字段形状只增不改，且区分 WS / Private。
    #[test]
    fn snapshot_has_frontend_shape_and_private_fields() {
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
            "private_mb",
            "working_set_mb",
            "private_before",
            "private_after",
            "manual_only",
            "last_trim_age_ms",
        ] {
            assert!(v.get(k).is_some(), "缺 {k}");
        }
        assert_eq!(v["manual_only"], true, "自动回收已撤除，只允许显式手动");
        assert!(v["private_mb"].is_number(), "private_mb 必须是数值");
        assert!(v["working_set_mb"].is_number(), "working_set_mb 必须是数值");
        // 口径不混：before/after 是 WS，private_before/after 才是 Private。
        assert!(v["private_before"].is_number(), "private_before 必须是数值");
        assert!(v["private_after"].is_number(), "private_after 必须是数值");
    }

    /// MEM-03：租约失败/关闭立即释放；续租受 30 分钟硬上限约束；过期可回收。
    #[test]
    fn reader_lease_releases_expires_and_caps() {
        // 失败/异常退出路径上的显式释放
        let (until, since) = lease_next(READER_SINCE_NONE, 1_000, true);
        assert!(lease_open_at(until, 1_000));
        assert_eq!(since, 1_000);
        let (rel_until, rel_since) = lease_next(since, 2_000, false);
        assert_eq!(rel_until, 0);
        assert_eq!(rel_since, READER_SINCE_NONE);
        assert!(!lease_open_at(rel_until, 2_000), "on:false 后应立即释放");

        // 自然过期（READER_LEASE_SEC 到期）
        assert!(lease_open_at(until, 1_000 + READER_LEASE_SEC * 1000 - 1));
        assert!(!lease_open_at(until, 1_000 + READER_LEASE_SEC * 1000));

        // 无限续租也会撞到 READER_LEASE_MAX_SEC 硬上限
        let mut cur_since = READER_SINCE_NONE;
        let mut cur_until = 0;
        let mut t = 1_000;
        while t < 1_000 + READER_LEASE_MAX_SEC * 1000 + 60_000 {
            let (u, s) = lease_next(cur_since, t, true);
            cur_until = u;
            cur_since = s;
            t += 180_000;
        }
        assert_eq!(
            cur_until,
            1_000 + READER_LEASE_MAX_SEC * 1000,
            "续租不得超过绝对硬上限"
        );
        assert!(!lease_open_at(cur_until, cur_until), "到点强制失效");

        // 生产热路径：set_reader(false) 释放、租约期内的 renew 仍生效
        set_reader(true);
        assert!(reader_open());
        set_reader(false);
        assert!(!reader_open());
    }

    /// FIX-MEM-RS：首次触发、执行中合并、限频窗口内合并、窗口外再次触发。
    #[test]
    fn reclaim_policy_first_run_then_coalesce_within_gap() {
        let mut p = ReclaimPolicy::new();
        assert_eq!(p.request(1_000, false), ReclaimDecision::Run, "首次应触发");
        assert!(p.in_flight());
        assert_eq!(p.request(1_100, false), ReclaimDecision::SkipInFlight, "执行中合并");
        p.finish(1_500);
        assert!(!p.in_flight());
        assert_eq!(
            p.request(1_500 + RECLAIM_MIN_GAP_MS - 1, false),
            ReclaimDecision::Coalesced,
            "限频窗口内合并"
        );
        assert_eq!(
            p.request(1_500 + RECLAIM_MIN_GAP_MS, false),
            ReclaimDecision::Run,
            "窗口外允许再次触发"
        );
    }

    /// FIX-MEM-RS：播放中绝不触发，也不占用 in_flight / 限频窗口。
    #[test]
    fn reclaim_policy_never_triggers_while_playing() {
        let mut p = ReclaimPolicy::new();
        assert_eq!(p.request(1_000, true), ReclaimDecision::SkipPlaying);
        assert!(!p.in_flight());
        assert_eq!(p.request(1_000, false), ReclaimDecision::Run, "停播后首次仍可触发");
    }

    /// FIX-MEM-RS：调度失败/执行前发现重新起播 → abort 后下次可重试，不推进限频窗口。
    #[test]
    fn reclaim_policy_abort_allows_retry_without_throttle() {
        let mut p = ReclaimPolicy::new();
        assert_eq!(p.request(1_000, false), ReclaimDecision::Run);
        p.abort();
        assert!(!p.in_flight());
        assert_eq!(p.request(1_000, false), ReclaimDecision::Run, "abort 后不占窗口");
    }

    /// FIX-MEM-RS：回收失败（部分/全部进程失败）也正常收尾并节流，不卡死在 in_flight。
    #[test]
    fn reclaim_policy_finish_after_failure_clears_in_flight_and_throttles() {
        let mut p = ReclaimPolicy::new();
        assert_eq!(p.request(2_000, false), ReclaimDecision::Run);
        p.finish(2_400); // 平台调用失败/部分失败走同一收尾路径
        assert!(!p.in_flight(), "失败不得卡住 in_flight");
        assert_eq!(p.request(2_500, false), ReclaimDecision::Coalesced);
        assert_eq!(p.request(2_400 + RECLAIM_MIN_GAP_MS, false), ReclaimDecision::Run);
    }

    /// FIX-MEM-RS：进程树 PID 选取含宿主+全部后代，与顺序无关，排除 PID 0，不重复。
    #[test]
    fn tree_pids_walks_descendants_and_excludes_pid_zero() {
        let rows = [
            (30u32, 20u32),
            (0u32, 0u32),
            (10u32, 0u32),
            (20u32, 10u32),
            (40u32, 30u32),
            (99u32, 0u32),
            (20u32, 10u32),
        ];
        let pids = tree_pids(10, &rows);
        assert_eq!(pids, vec![10, 20, 30, 40]);
        assert_eq!(tree_pids(999, &rows), vec![999], "根不在表里也只返回根本身");
        assert!(tree_pids(0, &rows).is_empty());
    }

    #[test]
    fn hold_and_reader_globals_dont_panic() {
        hold(60.0);
        assert!(held_for() > 0.0);
        assert!(held_for() <= 60.0);
    }

    /// 进程树 Private 汇总：含宿主 + 全部后代，子进程先于父出现也要算进去，无关进程不计。
    #[test]
    fn tree_private_sum_walks_descendants_regardless_of_order() {
        let rows = [
            (30u32, 20u32, 300u64),
            (10u32, 0u32, 100u64), // 宿主
            (20u32, 10u32, 200u64), // WebView2 浏览器进程
            (40u32, 30u32, 400u64), // 渲染进程（孙）
            (99u32, 0u32, 9_999u64), // 无关进程
        ];
        assert_eq!(super::tree_private_sum(10, &rows), 1_000);
        assert_eq!(super::tree_private_sum(20, &rows), 900);
        assert_eq!(super::tree_private_sum(999, &rows), 0);
    }

    /// MEM-02：EmptyWorkingSet 只压 WS，不动 Private/Commit（不得拿"WS 必降"当回收证明）。
    #[cfg(windows)]
    #[test]
    fn empty_working_set_only_drops_ws_not_private() {
        let mut hog = vec![7u8; 150 * 1024 * 1024];
        for i in (0..hog.len()).step_by(4096) {
            hog[i] = 1;
        }
        let (pvt0, ws0) = counters_mb();
        assert!(ws0 > HIGH_WATER_MB, "测试进程工作集没到水位：{ws0}");
        let rep = trim_raw();
        assert!(rep.ws_after < rep.ws_before, "WS 应下降：{} -> {}", rep.ws_before, rep.ws_after);
        assert!(
            rep.private_after + 8.0 >= rep.private_before && rep.private_after + 8.0 >= pvt0,
            "只动 WS：Private 不应下降（{} -> {}）",
            rep.private_before,
            rep.private_after
        );
        drop(hog);
    }
}
