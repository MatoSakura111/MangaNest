//! 主窗外框：按 Win11 的标准做（**8px 圆角** + 系统边框色 + 深色标题栏）。
//!
//! 为什么必须走 DWM，不能只在网页里画：
//!   · 圆角是 DWM 裁的。CSS 只能画一圈弧线，窗口四角该露桌面还是露桌面；
//!   · `decorations(false)` 的窗口 Windows 不给画非客户区边框，必须先告诉
//!     DWM「我是顶级窗口」，它才会套上 Win11 那套 8px 圆角 + 1px 边框。
//!
//! 依据：Windows 设计文档「Geometry in Windows」——
//!   顶级容器（窗口 / 弹出层 / 对话框）**8px**，页面内元素 4px，
//!   **最大化或贴边时不圆角**（DWM 自己处理，不用我们判断）。
//!
//! 边框色**不要写死**：设成 `DWMWA_COLOR_DEFAULT` 时 DWM 按系统规则画 ——
//! 用户开了「在标题栏和窗口边框上显示强调色」就是强调色，没开就是系统灰，
//! 和 Edge / 资源管理器完全一致。写死灰色反而会和强调色打架
//! （「自己对比黑色边框，这是同一个吗」）。

use windows58::Win32::Foundation::HWND;

/// `DWMWA_USE_IMMERSIVE_DARK_MODE`（Win10 20H1+；19H1 的编号是 19）
const DWMWA_USE_IMMERSIVE_DARK_MODE: i32 = 20;
/// `DWMWA_WINDOW_CORNER_PREFERENCE`（Win11 21H2+）
const DWMWA_WINDOW_CORNER_PREFERENCE: i32 = 33;
/// `DWMWA_BORDER_COLOR`（Win11 22H2+）
const DWMWA_BORDER_COLOR: i32 = 34;

/// `DWMWCP_ROUND`：Win11 的 8px 圆角档
const DWMWCP_ROUND: i32 = 2;
/// `DWMWCP_DONOTROUND`：直角档（真全屏用）
const DWMWCP_DONOTROUND: i32 = 1;
/// `DWMWA_COLOR_DEFAULT`：交给系统按活动/非活动窗口规则决定
const DWMWA_COLOR_DEFAULT: u32 = 0xFFFF_FFFF;
/// `DWMWA_COLOR_NONE`：不画窗口边框（真全屏用）
const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;

fn set(hwnd: isize, attr: i32, val: *const core::ffi::c_void, len: u32) {
    use windows58::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWINDOWATTRIBUTE};
    unsafe {
        let _ = DwmSetWindowAttribute(
            HWND(hwnd as *mut core::ffi::c_void),
            DWMWINDOWATTRIBUTE(attr),
            val,
            len,
        );
    }
}

/// 建窗后调一次：8px 圆角 + 边框交给系统。
///
/// 老系统（Win10 及以下）没有 33/34 这两个属性，`DwmSetWindowAttribute`
/// 会返回错误 —— 忽略即可，窗口就是直角无边框，和以前一样。
pub fn round(hwnd: isize) {
    let pref = DWMWCP_ROUND;
    set(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const i32 as *const _, 4);
    let def = DWMWA_COLOR_DEFAULT;
    set(hwnd, DWMWA_BORDER_COLOR, &def as *const u32 as *const _, 4);
}

/// 进/出真全屏：全屏时窗口必须直角、无边框。
///
/// 为什么不能只靠前端把播放器 `--pd-r` 写成 0：窗口本身是 DWM 画的，
/// `decorations(false)` 也仍然吃 `DWMWA_WINDOW_CORNER_PREFERENCE` 的 8px 圆角。
/// 全屏窗口铺满屏幕时，这四个圆角会把桌面露出来。
pub fn fullscreen(hwnd: isize, on: bool) {
    let pref = if on { DWMWCP_DONOTROUND } else { DWMWCP_ROUND };
    set(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const i32 as *const _, 4);
    let color = if on { DWMWA_COLOR_NONE } else { DWMWA_COLOR_DEFAULT };
    set(hwnd, DWMWA_BORDER_COLOR, &color as *const u32 as *const _, 4);
}

/// 切深浅色时调：标题栏/边框跟系统模式走（前端 `SHELL.theme()` 会转发过来）。
pub fn theme(hwnd: isize, dark: bool) {
    let v: i32 = if dark { 1 } else { 0 };
    set(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &v as *const i32 as *const _, 4);
    /* 边框色再设一次：切模式时 DWM 偶尔不重画 */
    let def = DWMWA_COLOR_DEFAULT;
    set(hwnd, DWMWA_BORDER_COLOR, &def as *const u32 as *const _, 4);
}
