//! 小窗（mini）独立顶层 owned 子窗。
//!
//! 播放中切标签/小窗开关时，主窗不再挖洞，而是把视频合成目标切到这个小窗
//! （`video_surface::set_target`）；小窗自己加载极简的 `/mini.html`（透明页
//! 只画圆角壳与按钮），视频 DComp 层在 WebView2 之下、窗口圆角由 DComp clip 裁。
//!
//! 约束：
//!   · owned（`.parent(&main)`）+ `WS_EX_TOOLWINDOW`，不置顶、不进任务栏/Alt-Tab；
//!     用 `SW_SHOWNOACTIVATE` 弹出不抢主窗焦点，但**允许点击激活**：必须去掉
//!     `WS_EX_NOACTIVATE`，否则小窗永远拿不到键盘焦点，空格/方向键等快捷键全失效；
//!   · 建窗只在 setup 的 UI 主线程预建（`precreate`），运行期只碰 HWND；
//!     其余 Win32 定位可直接在调用线程做；
//!   · 隐藏/离开只 `ShowWindow(SW_HIDE)`；隐藏超过 `IDLE_DESTROY_SECS` 且仍是
//!     「闲置」（不再给小窗供帧）时才销毁窗口回收 WebView2 renderer 内存，
//!     下次 `open()` 经 `ensure_window` 按需重建；
//!   · `CloseRequested` 一律拦截，用户只能通过页面按钮/主窗命令关闭播放器；
//!   · 主窗关闭先 `destroy_if_any`（先同步隐藏再销毁），避免残留白块。

use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU16, AtomicU64, Ordering};
use std::sync::OnceLock;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use windows58::Win32::Foundation::{HWND, POINT, RECT};
use windows58::Win32::Graphics::Gdi::{
    ClientToScreen, GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows58::Win32::UI::HiDpi::GetDpiForWindow;
use windows58::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindow, SetWindowLongPtrW,
    SetWindowPos, ShowWindow, GWL_EXSTYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOZORDER, SW_HIDE,
    SW_SHOWNOACTIVATE, WS_EX_TOOLWINDOW,
};

/// 小窗 label（Tauri 窗口标识）。
const LABEL: &str = "mini";
/// 初始/默认逻辑尺寸（与前端约定一致）。
const DEFAULT_W: f64 = 320.0;
const DEFAULT_H: f64 = 180.0;
/// 距主窗客户区右下的逻辑边距。
const MARGIN: f64 = 20.0;
/// 缩放最小逻辑宽（16:9 锁定）。数值依据见前端 mini-page.js：左上拖动把手
/// (left 8 + width 44 = 52px) + 右上四按钮(4×26 + 3×4 gap = 116px) + 右内距 8px + 安全间距，
/// 取 280 保底，确保把手与按钮永不重叠；对应最小高 round(280×9/16)=158。
const MIN_W: f64 = 280.0;

/// HTTP 实际端口（`main.rs` 起完服务后回填）。
static PORT: AtomicU16 = AtomicU16::new(0);
/// 小窗 HWND（0 = 还没建 / 已销毁）。
static MINI_HWND: AtomicIsize = AtomicIsize::new(0);
/// 页面希望小窗可见（主窗最小化/还原时据此恢复）。
static WANT_VISIBLE: AtomicBool = AtomicBool::new(false);
/// 最近一次已执行的缩放请求序号（丢弃乱序旧包与超时重发包）。
static LAST_SEQ: AtomicU64 = AtomicU64::new(0);
static RESIZE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// `schedule_idle_destroy` 投递主线程销毁时要用 `AppHandle`（`precreate` 里存下）。
static APP: OnceLock<AppHandle> = OnceLock::new();
/// 隐藏代次令牌：每次隐藏都会换新值，旧定时器据此作废。
static HIDE_GEN: AtomicU64 = AtomicU64::new(0);
/// 隐藏后多久闲置就销毁窗口（秒）：回收常驻隐藏窗口的 WebView2 renderer。
const IDLE_DESTROY_SECS: u64 = 15;

/// 纯判定：只有「仍隐藏」且「隐藏代次没变（期间没重新打开）」才允许空闲销毁。
fn hidden_idle_allowed(want_visible: bool, current_gen: u64, token: u64) -> bool {
    !want_visible && current_gen == token
}

/// 在「小窗转为隐藏」处调用：换新代次并起一个后台定时线程，`IDLE_DESTROY_SECS`
/// 后若还隐藏且代次未变，就把销毁投递到主线程（`destroy()` 必须在 UI 线程）。
/// 抛线程失败只会失去这次回收机会，不影响隐藏本身。
fn schedule_idle_destroy() {
    let token = HIDE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(IDLE_DESTROY_SECS));
        let ready = |t: u64| {
            hidden_idle_allowed(
                WANT_VISIBLE.load(Ordering::SeqCst),
                HIDE_GEN.load(Ordering::SeqCst),
                t,
            )
        };
        if !ready(token) {
            return;
        }
        let Some(app) = APP.get().cloned() else {
            return;
        };
        let app2 = app.clone();
        /* 闭包里只做「再判一次 + 销毁」，**绝不在主线程回调里建窗**（会自等死锁）；
           主循环已退出时 `run_on_main_thread` 直接报错，安静忽略。 */
        let _ = app.run_on_main_thread(move || {
            if !ready(token) {
                return;
            }
            let hwnd = MINI_HWND.load(Ordering::SeqCst);
            if !is_live(hwnd) {
                MINI_HWND.store(0, Ordering::SeqCst);
                return;
            }
            /* 只是临时隐藏但仍由小窗供帧（阅读器/全屏 `shell-full`）时不销毁，
               否则会丢画面：下次显示不会走 `open()` 重建。 */
            if crate::video_surface::target_hwnd() == hwnd {
                return;
            }
            /* 先占住代次再动手：中途若有人 `open()` 会换代次，这里已无权销毁。 */
            if HIDE_GEN
                .compare_exchange(token, token + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return;
            }
            MINI_HWND.store(0, Ordering::SeqCst);
            unsafe {
                let _ = ShowWindow(HWND(hwnd as *mut _), SW_HIDE);
            }
            if let Some(w) = app2.get_webview_window(LABEL) {
                let _ = w.destroy();
            }
        });
    });
}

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
    let _ = APP.set(app.clone());
    if let Some(w) = app.get_webview_window(LABEL) {
        let hwnd = hwnd_of(&w)?;
        apply_style(hwnd);
        MINI_HWND.store(hwnd, Ordering::SeqCst);
        /*
         * 预建的隐藏窗口若用户一直不开小窗，也要在闲置超时后回收（`APP.set` 已在
         * 上面执行过，销毁定时器拿得到句柄）。真正 `open()` 时会换代次作废它。
         */
        if !WANT_VISIBLE.load(Ordering::SeqCst) {
            schedule_idle_destroy();
        }
        return Ok(());
    }
    let win = build_window(app)?;
    let hwnd = hwnd_of(&win)?;
    apply_style(hwnd);
    MINI_HWND.store(hwnd, Ordering::SeqCst);
    if !WANT_VISIBLE.load(Ordering::SeqCst) {
        schedule_idle_destroy();
    }
    Ok(())
}

/// 取小窗 HWND（已预建或已缓存）；空闲销毁后按需重建。
/// 只从 HTTP handler 线程的 `open()` 进来（非主线程、非 `run_on_main_thread`
/// 回调），`build()` 内部往主线程消息循环投递并等待，这条路径不会自等死锁。
fn ensure_window(app: &AppHandle) -> Result<isize, String> {
    let stored = MINI_HWND.load(Ordering::SeqCst);
    if is_live(stored) {
        /* `open()` 还要往下走几行才设 `WANT_VISIBLE=true`：这里先换代次，作废
           可能正好到点的空闲销毁定时器，避免它把即将使用的窗口删掉。 */
        HIDE_GEN.fetch_add(1, Ordering::SeqCst);
        return Ok(stored);
    }
    MINI_HWND.store(0, Ordering::SeqCst);
    let w = match app.get_webview_window(LABEL) {
        Some(w) => w,
        None => build_window(app)?,
    };
    let hwnd = hwnd_of(&w)?;
    if !is_live(hwnd) {
        return Err("小窗句柄无效".into());
    }
    apply_style(hwnd);
    MINI_HWND.store(hwnd, Ordering::SeqCst);
    /* 同上：刚重建好、`open()` 尚未设可见前，别让旧定时器把新窗口删了。 */
    HIDE_GEN.fetch_add(1, Ordering::SeqCst);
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

/// 给 mini 加 `WS_EX_TOOLWINDOW`（不进任务栏/Alt-Tab）。
///
/// **不再加 `WS_EX_NOACTIVATE`**：加了小窗永远拿不到键盘焦点，空格/方向键等
/// 快捷键收不到。移除后点击小窗即可激活并让 WebView2 收到键盘；显示仍用
/// `SW_SHOWNOACTIVATE`，弹出时不抢主窗焦点。
fn apply_style(hwnd: isize) {
    unsafe {
        let h = HWND(hwnd as *mut _);
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let add = WS_EX_TOOLWINDOW.0 as isize;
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
    /* 换新代次：作废之前隐藏时起、可能还在睡的「空闲销毁」定时器。 */
    HIDE_GEN.fetch_add(1, Ordering::SeqCst);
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

/// 离开小窗：隐藏窗口（保留窗口与 WebView2 供下次复用，不销毁）；
/// 隐藏后起空闲销毁定时器——闲置超时再回收，期间重新 `open()` 会自动作废它。
pub fn leave() -> Result<(), String> {
    WANT_VISIBLE.store(false, Ordering::SeqCst);
    let hwnd = MINI_HWND.load(Ordering::SeqCst);
    if is_live(hwnd) {
        unsafe {
            let _ = ShowWindow(HWND(hwnd as *mut _), SW_HIDE);
        }
    }
    schedule_idle_destroy();
    Ok(())
}

/// 小窗缩放的**实时**上限（CSS px）：以**主窗客户区可视尺寸**为基准，面积不超过主窗的
/// 1/4（「最大缩放到软件窗口大小的四分之一」），16:9 锁比换算：
///   width×height ≤ appW×appH/4，且 height = width×9/16
///   ⇒ width² × 9/16 ≤ appW×appH/4 ⇒ width ≤ sqrt(appW×appH×4/9)；
/// 再受主窗宽/高物理约束：width ≤ appW（不超宽）且 width×9/16 ≤ appH ⇒ width ≤ appH×16/9。
/// 每次调用都按当前实时主窗客户区重算，绝不把上限在初始化时算死。
/// 初始 320×180 在常见主窗（≥640×400）下必低于此上限，故初始尺寸不被改变。
fn max_size_css(hwnd: isize, scale: f64) -> (f64, f64) {
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let main = crate::video_surface::main_hwnd();
    /* 主窗客户区（物理 px）→ CSS px；拿不到主窗就退回小窗所在显示器工作区兜底。 */
    let (app_w, app_h) = if main != 0 {
        let (cw, ch) = client_size(main);
        (cw as f64 / scale, ch as f64 / scale)
    } else if let Some(rc) = work_area(hwnd) {
        (
            (rc.right - rc.left).max(1) as f64 / scale,
            (rc.bottom - rc.top).max(1) as f64 / scale,
        )
    } else {
        return (DEFAULT_W, DEFAULT_H);
    };
    if !(app_w > 0.0 && app_h > 0.0) {
        return (DEFAULT_W, DEFAULT_H);
    }
    const ASPECT: f64 = 9.0 / 16.0;
    let area_cap = (app_w * app_h / (4.0 * ASPECT)).max(1.0).sqrt();
    let max_w = area_cap
        .min(app_w)
        .min(app_h / ASPECT)
        .floor()
        .max(MIN_W)
        .min(app_w.max(MIN_W));
    (max_w, (max_w * ASPECT).round())
}

/// 小窗缩放状态（全部 CSS px）：w/h 实际客户区尺寸、maxW/maxH 上限、x/y 屏幕坐标。
pub fn resize_state(hwnd: isize) -> serde_json::Value {
    let scale = css_scale(hwnd);
    let (aw, ah) = client_size(hwnd);
    let (max_w, max_h) = max_size_css(hwnd, scale);
    /* 主窗客户区（CSS px）一并回传前端，让 mini-page 的拖拽 clamp 用同一实时上限换算。 */
    let (app_w, app_h) = {
        let main = crate::video_surface::main_hwnd();
        if main != 0 {
            let (cw, ch) = client_size(main);
            (
                (cw as f64 / scale * 10.0).round() / 10.0,
                (ch as f64 / scale * 10.0).round() / 10.0,
            )
        } else {
            (0.0, 0.0)
        }
    };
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
        "appW": app_w,
        "appH": app_h,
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
    if !on {
        /* 隐藏也登记空闲销毁；真到点时若小窗仍是供帧目标（只是临时隐藏）会跳过。 */
        schedule_idle_destroy();
    }
    Ok(())
}

/// 主窗 Resized 事件入口：只读 Win32 `IsIconic`，**不调任何 Tauri 窗口方法**
/// （在 on_window_event 回调里调 `is_minimized()` 会自等主线程死锁，实测卡死 setup）。
pub fn on_main_resized() {
    let main = crate::video_surface::main_hwnd();
    let min = main != 0 && unsafe { IsIconic(HWND(main as *mut _)).as_bool() };
    on_main_minimized(min);
    /* 主窗尺寸一变就按新的实时上限「温和收敛」小窗：只缩不放，主窗变大时不撑大。 */
    if !min {
        reclamp_mini_to_limit();
    }
}

/// 主窗尺寸变化后把小窗收敛回实时上限内（面积 ≤ 主窗 1/4、且不出屏）。
/// 只在当前尺寸超过新上限时缩小；主窗变大时上限变高、当前尺寸已在上限内则原样不动。
fn reclamp_mini_to_limit() {
    let hwnd = MINI_HWND.load(Ordering::SeqCst);
    if !is_live(hwnd) || !WANT_VISIBLE.load(Ordering::SeqCst) || !target_is_mini(hwnd) {
        return;
    }
    let scale = css_scale(hwnd);
    let (max_w, _) = max_size_css(hwnd, scale);
    let (aw, _ah) = client_size(hwnd);
    let w_css = aw as f64 / scale;
    /* 已在上限内（含主窗变大后的旧尺寸）：不动，避免无谓抖动/误缩。 */
    if w_css <= max_w + 0.5 {
        return;
    }
    let _ = resize(w_css.min(max_w), 0.0, 0);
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

/// 小窗键盘转发：把按键信息 eval 进主页面，走主窗同一份 `S.keyHandler`。
pub fn key(app: &AppHandle, info: &serde_json::Value) -> Result<(), String> {
    let arg = serde_json::to_string(info).map_err(|e| format!("序列化小窗按键失败：{e}"))?;
    let js = format!("window.__mhMiniKey && window.__mhMiniKey({arg})");
    let app2 = app.clone();
    app.run_on_main_thread(move || {
        if let Some(w) = app2.get_webview_window(crate::host_impl::MAIN) {
            let _ = w.eval(&js);
        }
    })
    .map_err(|e| format!("小窗按键转发失败：{e}"))
}

/// 主窗关闭/销毁时收尾：先同步隐藏（防白块），再销毁小窗并复位目标。
/// 不触发 `CloseRequested`（用 `destroy()`），不会走小窗的拦截逻辑。
pub fn destroy_if_any(app: &AppHandle) {
    /* 作废还在睡的空闲销毁定时器，避免退出阶段重复销毁。 */
    HIDE_GEN.fetch_add(1, Ordering::SeqCst);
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

#[cfg(test)]
mod tests {
    use super::hidden_idle_allowed;

    #[test]
    fn new_hide_token_rejects_old_timer() {
        /* 期间又隐藏过（代次换了）：旧定时器手里的 token 过期 → 不许销毁。 */
        assert!(!hidden_idle_allowed(false, 8, 7));
    }

    #[test]
    fn visible_again_rejects_destroy() {
        /* 代次没变但窗口又被打开/显示 → 不许销毁。 */
        assert!(!hidden_idle_allowed(true, 7, 7));
    }

    #[test]
    fn still_hidden_same_token_allows_destroy() {
        assert!(hidden_idle_allowed(false, 7, 7));
    }
}
