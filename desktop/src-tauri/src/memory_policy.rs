//! 主窗焦点 ↔ WebView2 内存目标档位（`ICoreWebView2_19::SetMemoryUsageTargetLevel`）。
//!
//! 口径（03 §B1/§C2）：
//! - **普通短暂失焦（alt-tab、点开任务管理器/Argus 看一眼）不再立刻切 `Low`**：
//!   只有失焦/最小化持续超过防抖阈值 `LOW_AFTER_BLUR_SEC` 且应用进程树 Private
//!   （宿主 + WebView2 子进程，`tree_private_mb`）超过 `LOW_PRIVATE_THRESHOLD_MB`
//!   才降档；阅读器开启期间禁止降档。
//! - 回焦立刻恢复 `Normal`；`transition` 去重，重复失焦/回焦不重复调 WebView2。
//! - **先写成功再改状态位**：失败（Runtime < 114 等）不落原子量，避免档位漂移后
//!   同向事件被去重而永不重试。
//! - 不用 `TrySuspend`：它要求窗口隐藏且会冻结 JS 定时器，播放控制与状态机都会失准。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{LazyLock as Lazy, Mutex};
use std::time::{Duration, Instant};

use mh_core::memtrim::{ReclaimDecision, ReclaimPolicy, RECLAIM_DELAY_MS};

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    ICoreWebView2_19,
};
use windows_core::Interface;

/// 失焦/最小化后持续这么久才允许降 `Low`（防抖，避免一失焦就丢缓存）。
pub const LOW_AFTER_BLUR_SEC: u64 = 30;
pub const LOW_AFTER_BLUR_MS: u64 = LOW_AFTER_BLUR_SEC * 1000;
/// 降 `Low` 前要求的应用进程树 Private 水位（MB）；低于它不降档。
/// 宿主单进程只有几十 MB，WebView2 子进程才是大头，所以按进程树合计判定。
pub const LOW_PRIVATE_THRESHOLD_MB: f64 = 160.0;

/// 是否已处于 `Low` 档。初值 false：WebView2 启动默认就是 `Normal`。
static LOW: AtomicBool = AtomicBool::new(false);
/// 当前主窗是否处于聚焦态（初值 true：窗口刚建好通常是前台）。
static FOCUSED: AtomicBool = AtomicBool::new(true);
/// 首次失焦时刻（单调毫秒）；0 表示当前未失焦。
static BLUR_SINCE_MS: AtomicU64 = AtomicU64::new(0);
/// 焦点事件代次：回焦/再次失焦会自增，旧防抖线程醒来发现自己过期就直接退出。
static BLUR_GEN: AtomicU64 = AtomicU64::new(0);
static EPOCH: Lazy<Instant> = Lazy::new(Instant::now);
static RECLAIM_POLICY: Lazy<Mutex<ReclaimPolicy>> = Lazy::new(|| Mutex::new(ReclaimPolicy::new()));

fn now_ms() -> u64 {
    EPOCH.elapsed().as_millis() as u64
}

fn player_alive() -> bool {
    crate::player::state()
        .get("alive")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

/// 播放器关闭后的主动内存回收入口（在 `mh_player_detach` / `close` 之后调用）：
/// 不阻塞 UI；延迟 `RECLAIM_DELAY_MS` 等 mpv 线程退出后回收宿主 + WebView2 进程树
/// 工作集；限频窗口内合并；执行前若已重新起播则放弃且不占限频窗口。
pub fn on_player_closed() {
    let decision = {
        let mut p = RECLAIM_POLICY.lock().unwrap_or_else(|e| e.into_inner());
        p.request(now_ms(), player_alive())
    };
    if decision != ReclaimDecision::Run {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("mh-mem-reclaim".into())
        .spawn(|| {
            std::thread::sleep(Duration::from_millis(RECLAIM_DELAY_MS));
            if player_alive() {
                let mut p = RECLAIM_POLICY.lock().unwrap_or_else(|e| e.into_inner());
                p.abort();
                return;
            }
            let _ = mh_core::memtrim::reclaim_tree();
            let mut p = RECLAIM_POLICY.lock().unwrap_or_else(|e| e.into_inner());
            p.finish(now_ms());
        });
    if spawned.is_err() {
        let mut p = RECLAIM_POLICY.lock().unwrap_or_else(|e| e.into_inner());
        p.abort();
    }
}

/// 焦点/档位纯状态机（时钟注入，可表驱动单测，不依赖真实时间）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LevelState {
    pub low: bool,
    pub focused: bool,
    pub blur_since_ms: Option<u64>,
}

impl LevelState {
    pub const fn new() -> Self {
        Self {
            low: false,
            focused: true,
            blur_since_ms: None,
        }
    }

    /// 记录焦点事件。重复失焦不重置首次失焦时刻（保持原计时，幂等）。
    pub fn on_focus(&mut self, focused: bool, now_ms: u64) {
        if focused {
            self.focused = true;
            self.blur_since_ms = None;
        } else {
            self.focused = false;
            if self.blur_since_ms.is_none() {
                self.blur_since_ms = Some(now_ms);
            }
        }
    }

    /// 当前应执行的档位切换：`Some(true)` 降 Low，`Some(false)` 回 Normal，`None` 不变。
    /// 失焦必须持续满 `LOW_AFTER_BLUR_MS` 且 `private_mb >= LOW_PRIVATE_THRESHOLD_MB` 才降档。
    pub fn desired_level(&self, now_ms: u64, private_mb: f64) -> Option<bool> {
        if self.focused {
            return if self.low { Some(false) } else { None };
        }
        if self.low {
            return None;
        }
        let since = self.blur_since_ms?;
        let long_enough = now_ms.saturating_sub(since) >= LOW_AFTER_BLUR_MS;
        (long_enough && private_mb >= LOW_PRIVATE_THRESHOLD_MB).then_some(true)
    }

    /// 只有在 WebView2 设置成功后才提交状态位。
    pub fn commit(&mut self, low: bool) {
        self.low = low;
    }
}

impl Default for LevelState {
    fn default() -> Self {
        Self::new()
    }
}

/// 焦点 → 即时档位切换：回焦且当前 Low 时立即恢复 Normal；
/// 失焦不再立刻切 Low（必须先过防抖与水位判定）。
fn transition(is_low: bool, focused: bool) -> Option<bool> {
    (focused && is_low).then_some(false)
}

/// 焦点事件入口：回焦立即恢复 Normal；失焦启动防抖线程，满阈值且达标才降 Low。
pub fn on_focus(win: &WebviewWindow, focused: bool) {
    let now = now_ms();
    if focused {
        FOCUSED.store(true, Ordering::SeqCst);
        BLUR_SINCE_MS.store(0, Ordering::SeqCst);
        BLUR_GEN.fetch_add(1, Ordering::SeqCst);
        restore_normal(win);
        return;
    }
    let was_focused = FOCUSED.swap(false, Ordering::SeqCst);
    if !was_focused {
        /* 重复失焦（连点别处/最小化）不重置防抖计时，也不重复调 WebView2。 */
        return;
    }
    BLUR_SINCE_MS.store(now.max(1), Ordering::SeqCst);
    let gen = BLUR_GEN.fetch_add(1, Ordering::SeqCst).saturating_add(1);
    let win = win.clone();
    let _ = std::thread::Builder::new()
        .name("mh-focus-debounce".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(LOW_AFTER_BLUR_MS));
            if BLUR_GEN.load(Ordering::SeqCst) != gen || FOCUSED.load(Ordering::SeqCst) {
                return;
            }
            if LOW.load(Ordering::Relaxed) || mh_core::memtrim::reader_open() {
                return;
            }
            if mh_core::memtrim::tree_private_mb() < LOW_PRIVATE_THRESHOLD_MB {
                return;
            }
            if apply_level(&win, true) {
                LOW.store(true, Ordering::Relaxed);
                let _ = mh_core::memtrim::reclaim_tree();
            }
        });
}

fn restore_normal(win: &WebviewWindow) {
    if let Some(false) = transition(LOW.load(Ordering::Relaxed), true) {
        if apply_level(win, false) {
            LOW.store(false, Ordering::Relaxed);
        }
    }
}

/// 调 WebView2 设置档位并同步拿回结果；失败返回 false，调用方不提交状态位。
fn apply_level(win: &WebviewWindow, low: bool) -> bool {
    let (tx, rx) = mpsc::channel::<bool>();
    if let Err(e) = win.with_webview(move |pw| {
        let ok = set_level(pw, low);
        let _ = tx.send(ok);
    }) {
        eprintln!("webview 内存档位切换失败：{e}");
        return false;
    }
    match rx.recv_timeout(Duration::from_millis(2000)) {
        Ok(ok) => ok,
        Err(_) => {
            eprintln!("webview 内存档位切换超时，未更新状态位");
            false
        }
    }
}

fn set_level(pw: tauri::webview::PlatformWebview, low: bool) -> bool {
    let level = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    /* SAFETY: controller 由 WebView2 主线程持有，`with_webview` 正好在该线程执行闭包；
       这里只做一次 QueryInterface + 同步设置，接口指针不跨线程传递。 */
    let applied = unsafe {
        pw.controller()
            .CoreWebView2()
            .and_then(|view| view.cast::<ICoreWebView2_19>())
            .and_then(|view| view.SetMemoryUsageTargetLevel(level))
    };
    match applied {
        Ok(()) => true,
        Err(e) => {
            eprintln!("webview 内存档位设置失败：{e}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{transition, LevelState, LOW_AFTER_BLUR_MS, LOW_PRIVATE_THRESHOLD_MB};

    /// MEM-01：回焦只切一次；重复失焦/回焦幂等，失焦不再立刻切 Low。
    #[test]
    fn transition_only_flips_on_focus_change_and_no_instant_low_on_blur() {
        assert_eq!(transition(false, true), None, "已 Normal 时回焦不重复调");
        assert_eq!(transition(true, true), Some(false), "Low 时回焦立即恢复 Normal");
        assert_eq!(transition(false, false), None, "普通失焦不得立即切 Low");
        assert_eq!(transition(true, false), None, "已 Low 时重复失焦不重复调");
    }

    /// MEM-01：防抖状态机表驱动（注入时钟，不依赖真实 sleep）。
    #[test]
    fn debounce_state_machine_table() {
        let mut s = LevelState::new();
        assert_eq!(s.desired_level(1_000, 300.0), None, "初始 Normal 聚焦态不动");

        // 首次失焦在 t=1000：短暂失焦（alt-tab 看一眼）不降档
        s.on_focus(false, 1_000);
        assert_eq!(s.desired_level(5_000, 300.0), None, "短暂失焦不低");
        assert_eq!(s.desired_level(1_000 + LOW_AFTER_BLUR_MS - 1, 300.0), None, "差 1ms 也不低");

        // 重复失焦不重置计时（仍按 t=1000 起算）
        s.on_focus(false, 20_000);
        assert_eq!(s.blur_since_ms, Some(1_000));
        assert_eq!(s.desired_level(1_000 + LOW_AFTER_BLUR_MS, LOW_PRIVATE_THRESHOLD_MB - 1.0), None, "Private 未到水位不低");
        assert_eq!(s.desired_level(1_000 + LOW_AFTER_BLUR_MS, LOW_PRIVATE_THRESHOLD_MB), Some(true), "满防抖+水位才降 Low");

        // 成功写入后才提交状态，提交后重复判定不重复调
        s.commit(true);
        assert_eq!(s.desired_level(1_000 + LOW_AFTER_BLUR_MS + 60_000, 500.0), None);
        assert_eq!(transition(s.low, false), None);

        // 回焦立即恢复 Normal，且只切一次
        s.on_focus(true, 200_000);
        assert_eq!(s.desired_level(200_000, 500.0), Some(false));
        assert_eq!(transition(s.low, true), Some(false));
        s.commit(false);
        assert_eq!(s.desired_level(200_100, 500.0), None, "重复回焦不重复调");

        // 再次失焦：重新计时
        s.on_focus(false, 300_000);
        assert_eq!(s.desired_level(300_000 + LOW_AFTER_BLUR_MS - 1, 500.0), None);
        assert_eq!(s.desired_level(300_000 + LOW_AFTER_BLUR_MS, 500.0), Some(true));
    }

    /// MEM-01：失败漂移——未成功提交时同向判定仍会重试（状态位不抢先改）。
    #[test]
    fn failed_apply_keeps_state_so_next_eval_retries() {
        let mut s = LevelState::new();
        s.on_focus(false, 1_000);
        let t = 1_000 + LOW_AFTER_BLUR_MS;
        assert_eq!(s.desired_level(t, 400.0), Some(true));
        // 模拟 WebView2 设置失败：不 commit，下一次评估仍返回 Some(true)
        assert_eq!(s.desired_level(t + 1_000, 400.0), Some(true));
        s.commit(true);
        assert_eq!(s.desired_level(t + 2_000, 400.0), None);
    }
}
