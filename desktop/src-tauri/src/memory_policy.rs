//! 主窗焦点 ↔ WebView2 内存目标档位（`ICoreWebView2_19::SetMemoryUsageTargetLevel`）。
//!
//! 失焦降 `Low`（Chromium 主动回收堆与渲染缓存），回焦立刻回 `Normal`。档位用原子量记住，
//! 同一档位重复切换直接跳过，避免焦点抖动反复触发回收任务。不用 `TrySuspend`：
//! 那个要求窗口隐藏且会冻结 JS 定时器，播放控制与状态机都会失准。

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    ICoreWebView2_19,
};
use windows_core::Interface;

/// 是否已处于 `Low` 档。初值 false：WebView2 启动默认就是 `Normal`。
static LOW: AtomicBool = AtomicBool::new(false);

/// 焦点 → 目标档位。`Some(low)` 表示真的要调一次 WebView2，`None` 表示档位没变。
fn transition(is_low: bool, focused: bool) -> Option<bool> {
    let want_low = !focused;
    (want_low != is_low).then_some(want_low)
}

/// 主窗失焦：降到 WebView2 低内存目标档。
pub fn enter_low_memory(win: &WebviewWindow) {
    apply(win, false);
}

/// 主窗回焦：恢复 WebView2 默认目标档。
pub fn restore_normal_memory(win: &WebviewWindow) {
    apply(win, true);
}

/// 焦点事件 → 档位：失焦降 Low，回焦立即回 Normal。
pub fn on_focus(win: &WebviewWindow, focused: bool) {
    if focused {
        restore_normal_memory(win);
    } else {
        enter_low_memory(win);
    }
}

fn apply(win: &WebviewWindow, focused: bool) {
    let Some(want_low) = transition(LOW.load(Ordering::Relaxed), focused) else {
        return;
    };
    LOW.store(want_low, Ordering::Relaxed);
    /* 失败只记一行：Runtime 低于 114 时这个 API 什么都不做，窗口行为不受影响。 */
    if let Err(e) = win.with_webview(move |pw| set_level(pw, want_low)) {
        eprintln!("webview 内存档位切换失败：{e}");
    }
}

fn set_level(pw: tauri::webview::PlatformWebview, low: bool) {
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
    if let Err(e) = applied {
        eprintln!("webview 内存档位设置失败：{e}");
    }
}

#[cfg(test)]
mod tests {
    use super::transition;

    #[test]
    fn focus_flips_level_only_on_change() {
        /* Normal 时失焦切 Low；继续失焦（如最小化后再点别处）不再重复调 WebView2。 */
        assert_eq!(transition(false, false), Some(true));
        assert_eq!(transition(true, false), None);
        /* Low 时回焦切 Normal；重复回焦同样跳过。 */
        assert_eq!(transition(true, true), Some(false));
        assert_eq!(transition(false, true), None);
    }
}
