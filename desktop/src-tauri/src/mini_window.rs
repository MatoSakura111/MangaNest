//! 小窗（mini）独立顶层 owned 子窗。
//!
//! 播放中切标签/小窗开关时，主窗不再挖洞，而是把视频合成目标切到这个小窗
//! （`video_surface::set_target`）；小窗自己加载极简的 `/mini.html`（透明页
//! 只画圆角壳与按钮），视频 DComp 层在 WebView2 之下、窗口圆角由 DComp clip 裁。
//!
//! 约束：
//!   · owned（`.parent(&main)`）+ `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`，不置顶、
//!     不抢焦点、不进任务栏/Alt-Tab；
//!   · 建窗只在 setup 的 UI 主线程预建（`precreate`），运行期只碰 HWND；
//!     其余 Win32 定位可直接在调用线程做；
//!   · 隐藏/离开只 `ShowWindow(SW_HIDE)` 保留窗口与 WebView2 供复用；
//!   · `CloseRequested` 一律拦截，用户只能通过页面按钮/主窗命令关闭播放器；
//!   · 主窗关闭先 `destroy_if_any`（先同步隐藏再销毁），避免残留白块。

use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU16, AtomicU64, Ordering};

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use windows58::Win32::Foundation::{HWND, POINT, RECT};
use windows58::Win32::Graphics::Gdi::{
    ClientToScreen, GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows58::Win32::UI::HiDpi::GetDpiForWindow;
use windows58::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindow, SetWindowLongPtrW,
    SetWindowPos, ShowWindow, GWL_EXSTYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOZORDER, SW_HIDE,
    SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

/// 小窗 label（Tauri 窗口标识）。
const LABEL: &str = "mini";
/// 初始/默认逻辑尺寸（与前端约定一致）。
const DEFAULT_W: f64 = 320.0;
const DEFAULT_H: f64 = 180.0;
/// 距主窗客户区右下的逻辑边距。
const MARGIN: f64 = 20.0;
/// 缩放最小逻辑宽（16:9 锁定）。
const MIN_W: f64 = 160.0;

/// HTTP 实际端口（`main.rs` 起完服务后回填）。
static PORT: AtomicU16 = AtomicU16::new(0);
/// 小窗 HWND（0 = 还没建 / 已销毁）。
static MINI_HWND: AtomicIsize = AtomicIsize::new(0);
/// 页面希望小窗可见（主窗最小化/还原时据此恢复）。
static WANT_VISIBLE: AtomicBool = AtomicBool::new(false);
/// 最近一次已执行的缩放请求序号（丢弃乱序旧包与超时重发包）。
static LAST_SEQ: AtomicU64 = AtomicU64::new(0);
static RESIZE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 回填 HTTP 端口：小窗页面 URL 是 `http://127.0.0.1:{port}/mini.html`。
pub fn set_port(port: u16) {
    PORT.store(port, Ordering::SeqCst);
}

/// 建窗本体（必须在 UI 主线程调用；只给 `precreate` 在 setup 里用）。
fn build_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let port = PORT.load(Ordering::SeqCst);
    if port == 0 {
        return Err("小窗端口还没就绪".into());
    }
    let url: tauri::Url = format!("http://127.0.0.1:{port}/mini.html")
        .parse()
        .map_err(|e| format!("小窗地址无效：{e}"))?;
    let main = app
        .get_webview_window(crate::host_impl::MAIN)
        .ok_or_else(|| "主窗不存在，无法建小窗".to_string())?;
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("MangaNest Mini")
        .inner_size(DEFAULT_W, DEFAULT_H)
        .decorations(false)
        .shadow(false)
        .transparent(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .focused(false)
        .parent(&main)
        .map_err(|e| format!("设小窗归属失败：{e}"))?;
    let win = builder.build().map_err(|e| format!("建小窗失败：{e}"))?;
    /* 小窗不能被系统关闭：关播放器只能走页面按钮/主窗命令，否则会出现
       「窗口没了但 mpv 还在播」。`destroy_if_any` 用 destroy() 不触发此事件。 */
    win.on_window_event(|ev| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
            api.prevent_close();
        }
    });
    Ok(win)
}

/// 启动时在 UI 主线程预建小窗（隐藏）：`WebviewWindowBuilder::build()` 若在
/// `run_on_main_thread` 回调里调用会自等死锁（真机 8s 超时实测），所以建窗只在
/// `setup` 里做一次；`open()` 只拿 HWND 走 Win32 定位/显隐。
pub fn precreate(app: &AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(LABEL) {
        let hwnd = hwnd_of(&w)?;
        apply_style(hwnd);
        MINI_HWND.store(hwnd, Ordering::SeqCst);
        return Ok(());
    }
    let win = build_window(app)?;
    let hwnd = hwnd_of(&win)?;
    apply_style(hwnd);
    MINI_HWND.store(hwnd, Ordering::SeqCst);
    Ok(())
}

/// 取小窗 HWND（已预建或已缓存）。不再在建窗路径上做任何跨线程等待。
fn ensure_window(app: &AppHandle) -> Result<isize, String> {
    let stored = MINI_HWND.load(Ordering::SeqCst);
    if is_live(stored) {
        return Ok(stored);
    }
    let w = app
        .get_webview_window(LABEL)
        .ok_or_else(|| "小窗还没创建（precreate 未执行）".to_string())?;
    let hwnd = hwnd_of(&w)?;
    if !is_live(hwnd) {
        return Err("小窗句柄无效".into());
    }
    apply_style(hwnd);
    MINI_HWND.store(hwnd, Ordering::SeqCst);
    Ok(hwnd)
}

fn hwnd_of(win: &WebviewWindow) -> Result<isize, String> {
    win.hwnd()
        .map(|h| h.0 as isize)
        .map_err(|e| format!("取小窗句柄失败：{e}"))
}

fn is_live(hwnd: isize) -> bool {
    hwnd != 0 && unsafe { IsWindow(HWND(hwnd as *mut _)).as_bool() }
}

fn client_size(hwnd: isize) -> (i32, i32) {
    let mut rc = RECT::default();
    unsafe {
        if GetClientRect(HWND(hwnd as *mut _), &mut rc).is_ok() {
            ((rc.right - rc.left).max(1), (rc.bottom - rc.top).max(1))
        } else {
            (1, 1)
        }
    }
}

fn dpi_scale(hwnd: isize) -> f64 {
    let dpi = unsafe { GetDpiForWindow(HWND(hwnd as *mut _)) };
    if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 }
}

/// 小窗自己的 DPI 比例；拿不到时回退主窗（跨屏拖动后按新屏 DPI 算）。
fn mini_scale(hwnd: isize) -> f64 {
    let s = dpi_scale(hwnd);
    if s > 0.0 {
        s
    } else {
        let main = crate::video_surface::main_hwnd();
        if main != 0 { dpi_scale(main) } else { 1.0 }
    }
}

/// 小窗尺寸用的 CSS px → 物理像素比例：优先主窗实测的排版比例（WebView 缩放），
/// 拿不到再回退 DPI。这样 320×180 是 320×180 CSS，与旧小窗/页面控件同尺度。
fn css_scale(hwnd: isize) -> f64 {
    let s = crate::video_surface::css_px_scale();
    if (0.5..=4.0).contains(&s) { s } else { mini_scale(hwnd) }
}

/// 给 mini 加 `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`（不抢焦点、不进任务栏/Alt-Tab）。
fn apply_style(hwnd: isize) {
    unsafe {
        let h = HWND(hwnd as *mut _);
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let add = WS_EX_NOACTIVATE.0 as isize | WS_EX_TOOLWINDOW.0 as isize;
        if ex & add != add {
            SetWindowLongPtrW(h, GWL_EXSTYLE, ex | add);
        }
    }
}

/// 把窗口客户区摆成 `(x, y, cw, ch)`（物理像素）。外框差值按当前窗口实测扣掉。
fn set_client_rect(hwnd: isize, x: i32, y: i32, cw: i32, ch: i32) -> bool {
    unsafe {
        let h = HWND(hwnd as *mut _);
        let mut wr = RECT::default();
        let mut cr = RECT::default();
        if GetWindowRect(h, &mut wr).is_err() || GetClientRect(h, &mut cr).is_err() {
            return false;
        }
        let dw = (wr.right - wr.left) - (cr.right - cr.left);
        let dh = (wr.bottom - wr.top) - (cr.bottom - cr.top);
        SetWindowPos(
            h,
            HWND(std::ptr::null_mut()),
            x,
            y,
            cw + dw,
            ch + dh,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
        .is_ok()
    }
}

/// 目标窗口所在显示器的工作区（已扣任务栏）。
fn work_area(hwnd: isize) -> Option<RECT> {
    unsafe {
        let mon = MonitorFromWindow(HWND(hwnd as *mut _), MONITOR_DEFAULTTONEAREST);
        if mon.0.is_null() {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(mon, &mut info).as_bool() {
            Some(info.rcWork)
        } else {
            None
        }
    }
}

/// 首次进入小窗的默认位置：主窗客户区右下角、留 20 逻辑 px 边距。
fn default_rect(main: isize, w_log: f64, h_log: f64) -> (i32, i32, i32, i32) {
    let scale = if main != 0 { css_scale(main) } else { 1.0 };
    let w = (w_log * scale).round().max(1.0) as i32;
    let h = (h_log * scale).round().max(1.0) as i32;
    let margin = (MARGIN * scale).round() as i32;
    let (x, y) = if main != 0 {
        let (cw, ch) = client_size(main);
        let mut origin = POINT { x: 0, y: 0 };
        unsafe {
            let _ = ClientToScreen(HWND(main as *mut _), &mut origin);
        }
        (origin.x + cw - margin - w, origin.y + ch - margin - h)
    } else {
        /* 没主窗只用于异常路径：留在 (0,0)，由工作区夹取兜底。 */
        (0, 0)
    };
    (x, y, w, h)
}

/// 进入小窗：按需建/复用窗口，摆到主窗右下，设置扩展样式；**先不显示**
/// （调用方切完视频目标再 `show`，避免透明窗先露一帧）。
/// 返回 `(hwnd, 实际逻辑宽, 实际逻辑高)`。
pub fn open(app: &AppHandle, w: f64, h: f64) -> Result<(isize, f64, f64), String> {
    let w = w.clamp(80.0, 8000.0);
    let h = h.clamp(45.0, 8000.0);
    let hwnd = ensure_window(app)?;
    apply_style(hwnd);
    let main = crate::video_surface::main_hwnd();
    let (x, y, cw, ch) = default_rect(main, w, h);
    let mut rx = x;
    let mut ry = y;
    let mut rw = cw;
    let mut rh = ch;
    if let Some(rc) = work_area(main) {
        rw = rw.min((rc.right - rc.left).max(1));
        rh = rh.min((rc.bottom - rc.top).max(1));
        rx = rx.clamp(rc.left, (rc.right - rw).max(rc.left));
        ry = ry.clamp(rc.top, (rc.bottom - rh).max(rc.top));
    }
    if !set_client_rect(hwnd, rx, ry, rw, rh) {
        return Err("摆小窗位置失败".into());
    }
    MINI_HWND.store(hwnd, Ordering::SeqCst);
    WANT_VISIBLE.store(true, Ordering::SeqCst);
    let (aw, ah) = client_size(hwnd);
    LAST_SEQ.store(0, Ordering::SeqCst);
    let scale = css_scale(hwnd);
    Ok((hwnd, aw as f64 / scale, ah as f64 / scale))
}

/// 小窗可见的硬前提：视频合成目标必须已指向本小窗 HWND。
fn target_is_mini(hwnd: isize) -> bool {
    hwnd != 0 && crate::video_surface::target_hwnd() == hwnd
}

/// 显示小窗（不激活、不抢焦点）。`open` 之后调用。
pub fn show() -> Result<(), String> {
    let hwnd = MINI_HWND.load(Ordering::SeqCst);
    if !is_live(hwnd) {
        return Err("小窗还没建".into());
    }
    WANT_VISIBLE.store(true, Ordering::SeqCst);
    if target_is_mini(hwnd) {
        unsafe {
            let _ = ShowWindow(HWND(hwnd as *mut _), SW_SHOWNOACTIVATE);
        }
        crate::video_surface::notify_render();
    }
    Ok(())
}

/// 离开小窗：隐藏窗口（保留窗口与 WebView2 供下次复用，不销毁）。
pub fn leave() -> Result<(), String> {
    WANT_VISIBLE.store(false, Ordering::SeqCst);
    let hwnd = MINI_HWND.load(Ordering::SeqCst);
    if is_live(hwnd) {
        unsafe {
            let _ = ShowWindow(HWND(hwnd as *mut _), SW_HIDE);
        }
    }
    Ok(())
}

/// 当前工作区允许的 16:9 上限（CSS px）：屏宽/5 与屏高/5 约束，且不小于默认宽 320。
fn max_size_css(hwnd: isize, scale: f64) -> (f64, f64) {
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let Some(rc) = work_area(hwnd) else {
        return (DEFAULT_W, DEFAULT_H);
    };
    let aw_css = (rc.right - rc.left).max(1) as f64 / scale;
    let ah_css = (rc.bottom - rc.top).max(1) as f64 / scale;
    let max_w = (aw_css / 5.0)
        .min(ah_css / 5.0 * 16.0 / 9.0)
        .round()
        .max(DEFAULT_W)
        .min(aw_css.round().max(DEFAULT_W));
    (max_w, (max_w * 9.0 / 16.0).round())
}

/// 小窗缩放状态（全部 CSS px）：w/h 实际客户区尺寸、maxW/maxH 上限、x/y 屏幕坐标。
pub fn resize_state(hwnd: isize) -> serde_json::Value {
    let scale = css_scale(hwnd);
    let (aw, ah) = client_size(hwnd);
    let (max_w, max_h) = max_size_css(hwnd, scale);
    let mut wr = RECT::default();
    let (x, y) = if unsafe { GetWindowRect(HWND(hwnd as *mut _), &mut wr) }.is_ok() {
        (wr.left as f64 / scale, wr.top as f64 / scale)
    } else {
        (0.0, 0.0)
    };
    serde_json::json!({
        "ok": true,
        "x": (x * 10.0).round() / 10.0,
        "y": (y * 10.0).round() / 10.0,
        "w": ((aw as f64 / scale).round()),
        "h": ((ah as f64 / scale).round()),
        "maxW": max_w,
        "maxH": max_h,
    })
}

/// 改小窗尺寸：绝对目标宽（CSS px）、16:9 锁高、左上锚点、工作区上限与 seq 去重。
pub fn resize(w: f64, _h: f64, seq: u64) -> Result<serde_json::Value, String> {
    let _guard = RESIZE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hwnd = MINI_HWND.load(Ordering::SeqCst);
    if !is_live(hwnd) {
        return Err("小窗还没建".into());
    }
    if seq != 0 && seq <= LAST_SEQ.fetch_max(seq, Ordering::SeqCst) {
        return Ok(resize_state(hwnd));
    }
    let scale = css_scale(hwnd);
    let (max_w, _) = max_size_css(hwnd, scale);
    let w_css = if w.is_finite() { w } else { DEFAULT_W }.clamp(MIN_W, max_w);
    let cw = (w_css * scale).round().max(1.0) as i32;
    let mut ch = (cw as f64 * 9.0 / 16.0).round().max(1.0) as i32;
    let mut wr = RECT::default();
    unsafe {
        if GetWindowRect(HWND(hwnd as *mut _), &mut wr).is_err() {
            return Err("读小窗位置失败".into());
        }
    }
    let mut x = wr.left;
    let mut y = wr.top;
    if let Some(rc) = work_area(hwnd) {
        let aw = (rc.right - rc.left).max(1);
        let ah = (rc.bottom - rc.top).max(1);
        if ch > ah {
            ch = ah;
        }
        let cw = ((ch as f64 * 16.0 / 9.0).round() as i32).min(aw).min(cw);
        x = x.clamp(rc.left, (rc.right - cw).max(rc.left));
        y = y.clamp(rc.top, (rc.bottom - ch).max(rc.top));
        if !set_client_rect(hwnd, x, y, cw, ch) {
            return Err("改小窗尺寸失败".into());
        }
    } else if !set_client_rect(hwnd, x, y, cw, ch) {
        return Err("改小窗尺寸失败".into());
    }
    /* SetWindowPos 后立刻唤醒渲染线程重读客户区尺寸，不等下一轮慢轮询。 */
    crate::video_surface::notify_render();
    Ok(resize_state(hwnd))
}

/// 拖动小窗：投递到主线程后立即返回（系统拖动循环会挂到松手）。
pub fn drag(app: &AppHandle) {
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = app2.get_webview_window(LABEL) {
            let _ = w.start_dragging();
        }
    });
}

/// 显示/隐藏小窗（目标不改）。主窗全屏/阅读器 `shell-full` 时页面会调 false。
pub fn set_visible(on: bool) -> Result<(), String> {
    WANT_VISIBLE.store(on, Ordering::SeqCst);
    let hwnd = MINI_HWND.load(Ordering::SeqCst);
    if is_live(hwnd) {
        let show = on && target_is_mini(hwnd);
        unsafe {
            let cmd = if show { SW_SHOWNOACTIVATE } else { SW_HIDE };
            let _ = ShowWindow(HWND(hwnd as *mut _), cmd);
        }
        crate::video_surface::notify_render();
    }
    Ok(())
}

/// 主窗 Resized 事件入口：只读 Win32 `IsIconic`，**不调任何 Tauri 窗口方法**
/// （在 on_window_event 回调里调 `is_minimized()` 会自等主线程死锁，实测卡死 setup）。
pub fn on_main_resized() {
    let main = crate::video_surface::main_hwnd();
    let min = main != 0 && unsafe { IsIconic(HWND(main as *mut _)).as_bool() };
    on_main_minimized(min);
}

/// 主窗最小化/还原联动：最小化隐藏小窗；还原按 `WANT_VISIBLE` 恢复（含
/// owned 窗口被系统自动带出时重新隐藏）。
pub fn on_main_minimized(minimized: bool) {
    let hwnd = MINI_HWND.load(Ordering::SeqCst);
    if !is_live(hwnd) {
        return;
    }
    let show = !minimized && WANT_VISIBLE.load(Ordering::SeqCst) && target_is_mini(hwnd);
    unsafe {
        let cmd = if show { SW_SHOWNOACTIVATE } else { SW_HIDE };
        let _ = ShowWindow(HWND(hwnd as *mut _), cmd);
    }
}

/// 小窗按钮命令转发给主页面：`window.__mhMiniAction("<action>")`。
pub fn cmd(app: &AppHandle, action: &str) -> Result<(), String> {
    if !matches!(action, "toggle" | "toggleAuto" | "restore" | "close" | "esc") {
        return Err(format!("未知小窗动作：{action}"));
    }
    let arg = serde_json::to_string(action).map_err(|e| format!("序列化小窗动作失败：{e}"))?;
    let js = format!("window.__mhMiniAction && window.__mhMiniAction({arg})");
    let app2 = app.clone();
    app.run_on_main_thread(move || {
        if let Some(w) = app2.get_webview_window(crate::host_impl::MAIN) {
            let _ = w.eval(&js);
        }
    })
    .map_err(|e| format!("小窗命令转发失败：{e}"))
}

/// 主窗关闭/销毁时收尾：先同步隐藏（防白块），再销毁小窗并复位目标。
/// 不触发 `CloseRequested`（用 `destroy()`），不会走小窗的拦截逻辑。
pub fn destroy_if_any(app: &AppHandle) {
    let hwnd = MINI_HWND.swap(0, Ordering::SeqCst);
    WANT_VISIBLE.store(false, Ordering::SeqCst);
    if is_live(hwnd) {
        unsafe {
            let _ = ShowWindow(HWND(hwnd as *mut _), SW_HIDE);
        }
    }
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.destroy();
    }
    if crate::video_surface::target_hwnd() != 0 {
        crate::video_surface::set_target(0);
    }
}
