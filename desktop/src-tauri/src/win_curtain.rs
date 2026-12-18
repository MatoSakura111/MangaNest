//! 整屏过场幕（阅读器全屏进 / 出）。
//!
//! 为什么必须在宿主：网页只能盖住**自己的窗口**。进阅读器要把窗口从小尺寸
//! 变成满屏，窗口外那圈桌面在网页里永远盖不住 —— 用户看到的就是“窗口一下子
//! 变大了”。这里用一个覆盖**整个虚拟屏幕**的分层窗口，先盖住，再改窗口，
//! 最后淡出。渐变期间窗口怎么变都看不见。
//!
//! 与旧版 `shell.py::_fade_create / _fade_run / _fade_run_open` 同一套口径：
//!   · `opening=true`：阅读器还没画东西。一帧压满幕色 → 改窗口 → 90ms 淡出，
//!     前端 `await` 到返回才挂层，所以“层出现”必然晚于“幕盖满”。
//!   · `opening=false`：画面已经在。50ms 淡到不透明 → 改窗口 → 停 30ms →
//!     400ms 淡回。进 / 出全屏、关阅读器都走这一条，方向对称。
//!
//! 幕的颜色由前端给（阅读器当前底色）：浅色皮肤不能闪一块黑。
//! `WS_EX_TRANSPARENT` 让鼠标穿透，`WS_EX_NOACTIVATE` 不抢焦点，
//! `WS_EX_TOOLWINDOW` 不进任务栏 / Alt-Tab。

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicIsize, AtomicU32, AtomicU64, Ordering};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};

    use windows58::core::PCWSTR;
    use windows58::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows58::Win32::Graphics::Gdi::{
        BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, InvalidateRect, HBRUSH, HDC,
        PAINTSTRUCT,
    };
    use windows58::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows58::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, GetClientRect, GetSystemMetrics, IsWindow, RegisterClassW,
        SetLayeredWindowAttributes, SetWindowPos, ShowWindow, HWND_TOPMOST, LWA_ALPHA,
        SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_NOACTIVATE,
        SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, WM_ERASEBKGND, WM_PAINT, WNDCLASSW,
        WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
        WS_POPUP,
    };

    /// 幕窗口句柄。0 = 还没建 / 建失败。
    static CURTAIN: AtomicIsize = AtomicIsize::new(0);
    /// 当前幕颜色（COLORREF：0x00BBGGRR）。只影响绘制，不影响 alpha。
    static COLOR: AtomicU32 = AtomicU32::new(0);
    /// 当前 alpha。渐变要**从当前值接着走**，不能每次都从 0 开始。
    static ALPHA: AtomicU32 = AtomicU32::new(0);
    /// 过场代号。新过场一开就 +1，旧的淡出线程看到代号变了立刻停手。
    static GEN: AtomicU64 = AtomicU64::new(0);
    static CLASS_NAME: OnceLock<Vec<u16>> = OnceLock::new();

    fn class_name() -> &'static [u16] {
        CLASS_NAME
            .get_or_init(|| "MangaNestScreenCurtain\0".encode_utf16().collect())
            .as_slice()
    }

    /// `#rrggbb` → COLORREF。解析不了就纯黑（不会因为一个坏颜色导致过场失败）。
    fn parse_color(s: &str) -> u32 {
        let h = s.trim().trim_start_matches('#');
        if h.len() == 6 {
            if let Ok(v) = u32::from_str_radix(h, 16) {
                let r = (v >> 16) & 0xFF;
                let g = (v >> 8) & 0xFF;
                let b = v & 0xFF;
                return r | (g << 8) | (b << 16);
            }
        }
        0
    }

    unsafe fn fill(hwnd: HWND, hdc: HDC) {
        let mut rc = RECT::default();
        if GetClientRect(hwnd, &mut rc).is_err() {
            return;
        }
        let brush: HBRUSH = CreateSolidBrush(COLORREF(COLOR.load(Ordering::SeqCst)));
        if brush.0.is_null() {
            return;
        }
        FillRect(hdc, &rc, brush);
        let _ = DeleteObject(brush);
    }

    unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        match msg {
            WM_ERASEBKGND => {
                fill(hwnd, HDC(wp.0 as *mut c_void));
                LRESULT(1) // 已擦除，别让系统再用类背景刷盖一遍
            }
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut ps);
                fill(hwnd, hdc);
                let _ = EndPaint(hwnd, &ps);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wp, lp),
        }
    }

    fn set_alpha(hwnd: HWND, a: u8) {
        unsafe {
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), a, LWA_ALPHA);
        }
    }

/// 按时间插值把 alpha 从**当前值**推到 `target`。8ms 一步，掉帧只掉步数不跳亮度。
/// `gen` 对不上 = 已经有新过场接管，立刻退出，绝不回写 alpha。
/// `ease_out`：淡出用 easeOutCubic（`1-(1-p)^3`），与前端 ANIM.flipClose 的曲线
/// 同一套 —— 线性恒速是“播幻灯片”，起手没有速度、收尾还在匀速爬，才显得不自然。
/// 压黑（淡入）仍走线性：那是遮丑，越快越均匀越好。
fn ramp(hwnd: HWND, target: u8, ms: u64, gen: u64, ease_out: bool) {
    let start = ALPHA.load(Ordering::SeqCst) as f32;
    let t0 = Instant::now();
    let span = (ms.max(1) as f32) / 1000.0;
    loop {
        if GEN.load(Ordering::SeqCst) != gen {
            return;
        }
        let p = t0.elapsed().as_secs_f32() / span;
        if p >= 1.0 {
            break;
        }
        let k = if ease_out { 1.0 - (1.0 - p) * (1.0 - p) * (1.0 - p) } else { p };
        let a = (start + (target as f32 - start) * k).round().clamp(0.0, 255.0) as u8;
            ALPHA.store(a as u32, Ordering::SeqCst);
            set_alpha(hwnd, a);
            std::thread::sleep(Duration::from_millis(8));
        }
        if GEN.load(Ordering::SeqCst) != gen {
            return;
        }
        ALPHA.store(target as u32, Ordering::SeqCst);
        set_alpha(hwnd, target);
    }

    /// 铺到整个虚拟屏幕（含所有显示器），置顶，显示但不抢焦点。
    fn show_top(hwnd: HWND) {
        let x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
        let y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
        let w = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
        let h = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                x,
                y,
                w,
                h,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = InvalidateRect(hwnd, None, true);
        }
    }

    /// 建幕窗口。**必须在 UI 线程调用**（窗口要有消息泵）。重复调用返回同一个。
    pub fn prepare(_main: isize) -> Result<isize, String> {
        let cur = CURTAIN.load(Ordering::SeqCst);
        if cur != 0 {
            let hwnd = HWND(cur as *mut c_void);
            if unsafe { IsWindow(hwnd).as_bool() } {
                return Ok(cur);
            }
            CURTAIN.store(0, Ordering::SeqCst);
        }

        let name = class_name();
        let hmod = unsafe { GetModuleHandleW(None) }.map_err(|e| format!("取模块句柄失败：{e}"))?;
        let hinst = windows58::Win32::Foundation::HINSTANCE(hmod.0);

        let wc = WNDCLASSW {
            lpfnWndProc: Some(wndproc),
            hInstance: hinst,
            lpszClassName: PCWSTR(name.as_ptr()),
            ..Default::default()
        };
        unsafe {
            // 已注册时返回 0；CreateWindowExW 会再报真正的错，这里不抢结论。
            let _ = RegisterClassW(&wc);
        }

        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_LAYERED
                    | WS_EX_TRANSPARENT
                    | WS_EX_TOOLWINDOW
                    | WS_EX_NOACTIVATE
                    | WS_EX_TOPMOST,
                PCWSTR(name.as_ptr()),
                PCWSTR(name.as_ptr()),
                WS_POPUP,
                0,
                0,
                0,
                0,
                None,
                None,
                hinst,
                None,
            )
        }
        .map_err(|e| format!("建全屏幕失败：{e}"))?;

        set_alpha(hwnd, 0);
        CURTAIN.store(hwnd.0 as isize, Ordering::SeqCst);
        Ok(hwnd.0 as isize)
    }

    /// 盖上：置顶铺满、按 `opening` 决定一帧压满还是 50ms 淡到不透明。
    /// 返回这一轮的代号，交给 `reveal` 用。
    pub fn cover(hwnd_raw: isize, opening: bool, color: &str) -> Result<u64, String> {
        if hwnd_raw == 0 {
            return Err("全屏幕还没建".into());
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        COLOR.store(parse_color(color), Ordering::SeqCst);

        let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
        if opening {
            // 开场：阅读器还没画，直接压满。先在 alpha=0 停一拍，让第一帧幕色真的画出去，
            // 再拉到 255 —— 否则浅色皮肤会先闪一帧未绘制的黑底。
            ALPHA.store(0, Ordering::SeqCst);
            set_alpha(hwnd, 0);
            show_top(hwnd);
            std::thread::sleep(Duration::from_millis(16));
            ALPHA.store(255, Ordering::SeqCst);
            set_alpha(hwnd, 255);
        } else {
            // 阅读中：保留当前画面，50ms 淡到不透明。
            show_top(hwnd);
            ramp(hwnd, 255, 50, gen, false);
        }
        Ok(gen)
    }

    /// 改完窗口后再调：停 `hold_ms` → 用 `ms` 淡出 → 隐藏。
    /// 整个过程在后台线程，HTTP 调用不陪它等。
    pub fn reveal(hwnd_raw: isize, gen: u64, hold_ms: u64, ms: u64) {
        if hwnd_raw == 0 {
            return;
        }
        std::thread::Builder::new()
            .name("mn-curtain".into())
            .spawn(move || {
                // HWND 不是 Send，原始句柄跨线程传，进了线程再还原。
                let hwnd = HWND(hwnd_raw as *mut c_void);
                std::thread::sleep(Duration::from_millis(hold_ms));
                if GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                ramp(hwnd, 0, ms, gen, true);
                if GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                /* 隐藏前留一帧：alpha=0 时底下窗口未必已经合成出新内容，
                   直接 SW_HIDE 会在这一帧露出未绘制的白底。 */
                std::thread::sleep(Duration::from_millis(16));
                if GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                unsafe {
                    let _ = ShowWindow(hwnd, SW_HIDE);
                }
                ALPHA.store(0, Ordering::SeqCst);
            })
            .ok();
    }

    /// 窗口刚改完，把它重新压回最上层（真全屏的窗口会被系统抬到前面）。
    pub fn raise(hwnd_raw: isize) {
        if hwnd_raw == 0 {
            return;
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE
                    | windows58::Win32::UI::WindowsAndMessaging::SWP_NOMOVE
                    | windows58::Win32::UI::WindowsAndMessaging::SWP_NOSIZE,
            );
        }
    }
}

#[cfg(windows)]
pub use imp::{cover, prepare, raise, reveal};

#[cfg(not(windows))]
pub fn prepare(_main: isize) -> Result<isize, String> {
    Err("只支持 Windows".into())
}

#[cfg(not(windows))]
pub fn cover(_hwnd: isize, _opening: bool, _color: &str) -> Result<u64, String> {
    Err("只支持 Windows".into())
}

#[cfg(not(windows))]
pub fn reveal(_hwnd: isize, _gen: u64, _hold_ms: u64, _ms: u64) {}

#[cfg(not(windows))]
pub fn raise(_hwnd: isize) {}
