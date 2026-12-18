//! 八向缩放（自己写 Win32）。
//!
//! **为什么不用 Tauri 的 `Window::start_resize_dragging`**：
//! 它只挂在 `Window` 上，`WebviewWindow` 没有该方法、也没有 Deref 到 `Window`；
//! 而且它的参数类型是 `tauri_runtime::ResizeDirection`（不在 `tauri::` 根）。
//! 更关键的是现版 `shell.py` 的结论：**frameless 窗口没有 `WS_THICKFRAME`，
//! 系统的 `WM_NCLBUTTONDOWN + HTxxx` 缩放循环根本不会启动** —— 所以这条路
//! 迟早要自己走。
//!
//! 做法与现版一致：拖动期间以 ~120Hz 读光标 + `SetWindowPos`，
//! 松手即停。**这是阻塞调用**，调用方必须在 blocking 线程里跑
//! （`/api/host/*` 已经用 `spawn_blocking` 兜住了）。

#[cfg(windows)]
mod imp {
    use windows58::Win32::Foundation::{HWND, POINT, RECT};
    use windows58::Win32::UI::HiDpi::GetDpiForWindow;
    use windows58::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    use windows58::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
    };

    use mh_core::store::{MIN_H as MIN_H_LOGICAL, MIN_W as MIN_W_LOGICAL};

    /// 最小尺寸（**物理像素**，按窗口 DPI 从 `config_lite` 的逻辑值换算）。
    ///
    /// 反馈「窗口最小尺寸居然还能这么小」后查到的真 bug：
    /// 这里以前写死 960×640，注释还谎称"与 `config_lite::MIN_W/MIN_H` 一致"。
    /// 拖边框缩放走的是这条自己写的循环（frameless 没有 `WS_THICKFRAME`，
    /// 系统那套 `WM_GETMINMAXINFO` 根本不参与），于是 `min_inner_size(1163,766)`
    /// 只挡住了"程序化设尺寸"，挡不住用户手拖 —— 窗口能缩到比声明值小一圈。
    /// 现在只认 `config_lite` 一份，改一处就两边同步。
    fn min_size(hwnd: HWND) -> (i32, i32) {
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        let scale = if dpi == 0 { 1.0 } else { dpi as f64 / 96.0 };
        (
            (MIN_W_LOGICAL as f64 * scale).round() as i32,
            (MIN_H_LOGICAL as f64 * scale).round() as i32,
        )
    }
    /// 每帧睡多久。现版是 120Hz；8ms 在 Windows 上足够跟手且不吃满 CPU。
    const FRAME_MS: u64 = 8;

    /// 哪几条边在动。
    #[derive(Clone, Copy, Default)]
    struct Edges {
        left: bool,
        right: bool,
        top: bool,
        bottom: bool,
    }

    fn parse_edges(edge: &str) -> Option<Edges> {
        let e = edge.trim().to_ascii_lowercase();
        let mut r = Edges::default();
        match e.as_str() {
            "l" | "left" | "w" => r.left = true,
            "r" | "right" | "e" => r.right = true,
            "t" | "top" | "n" => r.top = true,
            "b" | "bottom" | "s" => r.bottom = true,
            "tl" | "nw" => (r.left, r.top) = (true, true),
            "tr" | "ne" => (r.right, r.top) = (true, true),
            "bl" | "sw" => (r.left, r.bottom) = (true, true),
            "br" | "se" => (r.right, r.bottom) = (true, true),
            _ => return None,
        }
        Some(r)
    }

    fn button_down() -> bool {
        // GetAsyncKeyState 的最高位 = 当前是否按下
        unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
    }

    /// 进入缩放循环，直到用户松手。返回时窗口已经停在最终位置/尺寸。
    pub fn resize_loop(hwnd_raw: isize, edge: &str) -> Result<(), String> {
        let edges = parse_edges(edge).ok_or_else(|| format!("未知缩放方向：{edge}"))?;
        let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);

        let mut start_cursor = POINT::default();
        let mut start_rect = RECT::default();
        unsafe {
            GetCursorPos(&mut start_cursor).map_err(|e| format!("GetCursorPos 失败：{e}"))?;
            GetWindowRect(hwnd, &mut start_rect).map_err(|e| format!("GetWindowRect 失败：{e}"))?;
        }

        let start_w = start_rect.right - start_rect.left;
        let start_h = start_rect.bottom - start_rect.top;
        // 一次算好：拖拽期间 DPI 不会变（跨屏拖动也不重算，松手后 Tauri 会自己缩）；
        // 省得每帧一次 GetDpiForWindow。
        let (min_w, min_h) = min_size(hwnd);

        // 用户可能在按下之后才松手，所以循环里只认"现在按着没"
        let mut guard = 0u32;
        while button_down() {
            let mut cur = POINT::default();
            unsafe {
                if GetCursorPos(&mut cur).is_err() {
                    break;
                }
            }
            let dx = cur.x - start_cursor.x;
            let dy = cur.y - start_cursor.y;

            let (mut x, mut y) = (start_rect.left, start_rect.top);
            let (mut w, mut h) = (start_w, start_h);

            if edges.left {
                x = start_rect.left + dx;
                w = start_w - dx;
            }
            if edges.right {
                w = start_w + dx;
            }
            if edges.top {
                y = start_rect.top + dy;
                h = start_h - dy;
            }
            if edges.bottom {
                h = start_h + dy;
            }

            // 夹到最小尺寸：左/上边拖动时，钳住之后起点要跟着回退，
            // 否则窗口会"原地缩到最小但继续跟着鼠标跑"
            if w < min_w {
                if edges.left {
                    x = start_rect.right - min_w;
                }
                w = min_w;
            }
            if h < min_h {
                if edges.top {
                    y = start_rect.bottom - min_h;
                }
                h = min_h;
            }

            unsafe {
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    x,
                    y,
                    w,
                    h,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(FRAME_MS));
            guard += 1;
            // 安全阀：万一 GetAsyncKeyState 在远程会话里一直报按下，
            // 不要让这个线程永远转（60 秒后自行退出）
            if guard > 60 * 1000 / FRAME_MS as u32 {
                break;
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
pub use imp::resize_loop;

#[cfg(not(windows))]
pub fn resize_loop(_hwnd: isize, _edge: &str) -> Result<(), String> {
    Err("只支持 Windows".into())
}
