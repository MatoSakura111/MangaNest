//! 窗口层接口。
//!
//! 对外只有 `show / hide / set_rect / fullscreen` 四个动作。
//!
//! 视频是 DirectComposition 合成进主窗的一块内容（见 `crate::video_surface`），
//! 不再使用「独立顶层窗 + 轮询跟随」的方案，
//! 页面对齐的只是这块内容的位置和圆角 —— 没有第二个窗口，也就没有跟随延迟。
//!
//! ⚠ 全屏动画的比例约束在页面侧：`set_rect` 只接受按片源宽高比内接的矩形，
//! 动画每帧先算 `inner = fit(aspect, stage)`，逐帧宽高比偏差 <0.5%。

use crate::video_surface::Geom;

/// 摆视频层。`x/y/w/h` 是 CSS 像素，`dpr` 是页面报上来的 devicePixelRatio。
pub fn set_rect(x: f64, y: f64, w: f64, h: f64, dpr: f64, vw: f64, vh: f64, radius: f64) {
    crate::video_surface::layout(Geom { x, y, w, h, dpr, vw, vh, radius });
}

/// 挂上（等价于第一次 `set_rect`）：视频层是懒建的，真正的 D3D/DComp 对象
/// 由渲染线程在 `mh_player_open` 之后建，这里只记矩形。
pub fn attach(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    dpr: f64,
    vw: f64,
    vh: f64,
    radius: f64,
) -> Result<(), String> {
    crate::video_surface::layout(Geom { x, y, w, h, dpr, vw, vh, radius });
    Ok(())
}

/// 显示画面（页面加载中会临时 `hide`，让三点动画露出来）。
pub fn show() {
    crate::video_surface::set_visible(true);
}

pub fn hide() {
    crate::video_surface::set_visible(false);
}

/// 主屏分辨率（物理像素）。用来算「补帧工作高度 = min(源高, 屏幕高)」。
///
/// 不用 mpv 的 `osd-width/osd-height`：窗口化时那是**视频区**大小，
/// 1080p 源在 700px 高的窗口里会被算成"屏幕只有 700"，档位直接掉到 720。
pub fn screen_size() -> (u32, u32) {
    use windows58::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN).max(1) as u32;
        let h = GetSystemMetrics(SM_CYSCREEN).max(1) as u32;
        (w, h)
    }
}

/// 主窗全屏进 / 出。**绝对语义**：只认 `on`，不做翻转。
pub fn fullscreen(w: &tauri::WebviewWindow, on: bool) {
    let _ = w.set_fullscreen(on);
    /* DWM 的 8px 圆角不会因为 set_fullscreen 自动消失：
       全屏时切成 DONOTROUND + 无边框，退出恢复系统默认。 */
    if let Ok(h) = w.hwnd() {
        crate::win_frame::fullscreen(h.0 as isize, on);
    }
}
