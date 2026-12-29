//! 播放器与宿主之间的零碎接口。
//!
//! 2026-11-25 之前这个文件是「视频独立顶层窗」的全部实现：建窗、16ms 跟随线程、
//! 压 z 序、SetWindowRgn 清圆角、SW_HIDE 同步…… 一共 430 行。
//! 视频表面走 D3D11 + DirectComposition（见 `crate::video_surface`），
//! 那一整套都不需要了 —— **不是留着当 fallback，是整段删掉**：
//! 没有第二个窗口，就没有跟随、没有 z 序、没有 region、没有退出白底。
//!
//! 剩下的三件事和窗口无关：Anime4K 插件目录、抢焦点、给页面算可用屏幕尺寸。

use std::path::PathBuf;

use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC;

/// 主窗建好后由 `main.rs` 回填一次（视频层要拿它绑合成目标）。
pub fn set_main(hwnd: isize) {
    crate::video_surface::set_main(hwnd);
}

/// 所有显示器里**最小**的可用工作区（逻辑尺寸，已扣任务栏）。
///
/// 不用 `primary_monitor`：远程桌面/多屏时主屏可能是 2560×1440，而用户
/// 实际看的是 1707×960 那块；按主屏夹，窗口照样超出当前屏。
pub fn smallest_work_area(mons: &[tauri::Monitor]) -> Option<(f64, f64)> {
    let mut best: Option<(f64, f64)> = None;
    for m in mons {
        let s = m.scale_factor();
        let wa = m.work_area();
        let w = wa.size.width as f64 / s;
        let h = wa.size.height as f64 / s;
        best = Some(match best {
            Some((bw, bh)) => (bw.min(w), bh.min(h)),
            None => (w, h),
        });
    }
    best
}

/// 播放器插件目录（Anime4K shader 装在这里）。
pub fn plugins_dir(store: &mh_core::store::Store) -> PathBuf {
    store.data_dir().join("plugins").join("anime4k")
}

/// 把前台/键盘焦点还给主窗。
///
/// 全屏切换后 Windows 有时把前台还给别的窗口，`Esc` / `F` 就收不到
/// （「全屏无法操作/回归」）。切换完全屏显式抢一次。
///
/// **不能 `SetFocus(主窗顶层 HWND)`**：顶层窗口句柄不是 WebView2 内容控件，
/// 把焦点设到它会把键盘焦点从内容控件里抢走，页面 DOM 的 `keydown` 从此不再
/// 触发（必须再点一下画面才恢复）——这正是「全屏后空格/方向键/ f 失效」的根。
/// 这里先 `SetForegroundWindow` 激活外层窗口，再经 `with_webview` 让 WebView2
/// 控制器 `MoveFocus` 把焦点放回**内容控件本身**，DOM 键盘事件继续工作。
pub fn focus_main(win: &tauri::WebviewWindow) {
    let h = crate::video_surface::main_hwnd();
    if h != 0 {
        unsafe {
            let hwnd = windows58::Win32::Foundation::HWND(h as *mut core::ffi::c_void);
            let _ = windows58::Win32::UI::WindowsAndMessaging::SetForegroundWindow(hwnd);
        }
    }
    let _ = win.with_webview(|pw| {
        let controller = pw.controller();
        /* SAFETY: `with_webview` 在持有 WebView2 的线程执行该闭包；控制器接口
           只在此处同步使用，不跨线程传递。 */
        let _ = unsafe { controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) };
    });
}
