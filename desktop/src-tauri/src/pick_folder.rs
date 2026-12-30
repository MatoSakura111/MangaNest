//! 原生文件夹 / 文件选择器（Windows）。
//!
//! 为什么不用网页里的 `<input webkitdirectory>`：WebView2 不给绝对路径（和拖拽
//! 同一个安全模型），拿到的只是沙箱目录名；而设置/向导要的是能真正落盘的路径。
//!
//! ⚠ **不要用 IFileOpenDialog / IFileDialog**：2026-11-24 真机实测，只要一调
//! `Show()` 进程就静默终止（主线程、后台线程都一样；日志停在 Show 之前，
//! 无 panic、无 WER）。选目录用 `SHBrowseForFolderW`、选文件用
//! `GetOpenFileNameW` —— 两条传统 API 都自带消息泵，跨线程 owner 也正常。
//!
//! 两个函数都**阻塞到用户关掉对话框**。调用方在 `/api/host/*` 的
//! `spawn_blocking` 线程里跑，不占主线程。
//!
//! COM 模型：只有 S_OK（0）才是本次初始化的；S_FALSE（线程已初始化，
//! Tauri/WebView2 主线程常态）不能再 `CoUninitialize`，否则把别人的引用计数配掉。

#[cfg(windows)]
pub fn pick_folder(owner: isize, initial: &str) -> Result<String, String> {
    use windows58::core::{PCWSTR, PWSTR};
    use windows58::Win32::Foundation::{BOOL, HWND};
    use windows58::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
    };
    use windows58::Win32::UI::Shell::{
        SHBrowseForFolderW, SHGetPathFromIDListW, BIF_EDITBOX, BIF_NEWDIALOGSTYLE,
        BIF_RETURNONLYFSDIRS, BROWSEINFOW,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /* 传统对话框没有"指定初始目录"的可靠入口（要 SetFolder 得走回调）。
       忽略 initial —— 对话框自己会记住上次位置，影响不大。 */
    let _ = initial;
    let title = wide("选一个文件夹");
    let mut display = vec![0u16; 260];

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let inited = hr.0 == 0;

    let bi = BROWSEINFOW {
        hwndOwner: HWND(owner as *mut core::ffi::c_void),
        pszDisplayName: PWSTR(display.as_mut_ptr()),
        lpszTitle: PCWSTR(title.as_ptr()),
        ulFlags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX,
        ..Default::default()
    };
    let pidl = unsafe { SHBrowseForFolderW(&bi) };
    let mut out = Ok(String::new());
    if !pidl.is_null() {
        let mut path = [0u16; 260];
        let ok: BOOL = unsafe { SHGetPathFromIDListW(pidl as *const _, &mut path) };
        if ok.as_bool() {
            let n = path.iter().position(|&c| c == 0).unwrap_or(path.len());
            out = Ok(String::from_utf16_lossy(&path[..n]));
        } else {
            out = Err("选中的文件夹没有文件系统路径".into());
        }
        unsafe { CoTaskMemFree(Some(pidl as *const core::ffi::c_void)) };
    }
    if inited {
        unsafe { CoUninitialize() };
    }
    out
}

#[cfg(not(windows))]
pub fn pick_folder(_owner: isize, _initial: &str) -> Result<String, String> {
    Err("这个平台没有原生文件夹选择器".into())
}

/// 原生文件选择器（字幕等）。用传统 `GetOpenFileNameW`（comdlg32）。
/// 取消回空路径；真正的失败才回 Err。
#[cfg(windows)]
pub fn pick_file(
    owner: isize,
    initial: &str,
    title: &str,
    label: &str,
    exts: &[&str],
) -> Result<String, String> {
    use windows58::core::{PCWSTR, PWSTR};
    use windows58::Win32::Foundation::{BOOL, HWND};
    use windows58::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows58::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, GetOpenFileNameW, OPENFILENAMEW, OFN_EXPLORER, OFN_FILEMUSTEXIST,
        OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let pattern = if exts.is_empty() {
        "*.*".to_string()
    } else {
        exts.iter()
            .map(|e| format!("*.{}", e.trim_start_matches('.')))
            .collect::<Vec<_>>()
            .join(";")
    };
    /* 过滤器格式：`显示名\0通配符\0` 以双 null 结尾。 */
    let filter: Vec<u16> = format!("{label} ({pattern})\0{pattern}\0\0")
        .encode_utf16()
        .collect();
    let title_w = wide(title);
    let ini = initial.trim();
    let ini_w = if ini.is_empty() {
        Vec::new()
    } else {
        wide(ini)
    };

    /* 只有 S_OK 才是这次初始化的；S_FALSE 表示线程已初始化过，不能再配平。 */
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let inited = hr.0 == 0;

    let mut buf = vec![0u16; 4096];
    let mut ofn: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.hwndOwner = HWND(owner as *mut core::ffi::c_void);
    ofn.lpstrFilter = PCWSTR(filter.as_ptr());
    ofn.lpstrFile = PWSTR(buf.as_mut_ptr());
    ofn.nMaxFile = buf.len() as u32;
    ofn.lpstrTitle = PCWSTR(title_w.as_ptr());
    if !ini_w.is_empty() {
        ofn.lpstrInitialDir = PCWSTR(ini_w.as_ptr());
    }
    ofn.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER;

    let ok: BOOL = unsafe { GetOpenFileNameW(&mut ofn) };
    if inited {
        unsafe { CoUninitialize() };
    }
    if ok.as_bool() {
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Ok(String::from_utf16_lossy(&buf[..n]))
    } else {
        /* CommDlgExtendedError()==0 表示用户取消，不是失败。 */
        let err = unsafe { CommDlgExtendedError() };
        if err.0 == 0 {
            Ok(String::new())
        } else {
            Err(format!("原生文件选择器失败：0x{:X}", err.0))
        }
    }
}

#[cfg(not(windows))]
pub fn pick_file(
    _owner: isize,
    _initial: &str,
    _title: &str,
    _label: &str,
    _exts: &[&str],
) -> Result<String, String> {
    Err("这个平台没有原生文件选择器".into())
}

/// 原生「另存为」对话框（配置快照导出等）。用传统 `GetSaveFileNameW`（comdlg32）。
/// 取消回空路径；真正的失败才回 Err。
#[cfg(windows)]
pub fn pick_save(owner: isize, suggested_name: &str, title: &str) -> Result<String, String> {
    use windows58::core::{PCWSTR, PWSTR};
    use windows58::Win32::Foundation::{BOOL, HWND};
    use windows58::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows58::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, GetSaveFileNameW, OPENFILENAMEW, OFN_EXPLORER,
        OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /* 过滤器格式：`显示名\0通配符\0` 以双 null 结尾。默认扩展名由系统补全。 */
    let filter: Vec<u16> = "JSON 配置备份 (*.json)\0*.json\0\0".encode_utf16().collect();
    let title_w = wide(title);
    let def_ext = wide("json");

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let inited = hr.0 == 0;

    let mut buf = vec![0u16; 4096];
    let name = suggested_name.trim();
    if !name.is_empty() {
        for (i, u) in name.encode_utf16().take(buf.len() - 1).enumerate() {
            buf[i] = u;
        }
    }
    let mut ofn: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.hwndOwner = HWND(owner as *mut core::ffi::c_void);
    ofn.lpstrFilter = PCWSTR(filter.as_ptr());
    ofn.lpstrFile = PWSTR(buf.as_mut_ptr());
    ofn.nMaxFile = buf.len() as u32;
    ofn.lpstrTitle = PCWSTR(title_w.as_ptr());
    ofn.lpstrDefExt = PCWSTR(def_ext.as_ptr());
    ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER;

    let ok: BOOL = unsafe { GetSaveFileNameW(&mut ofn) };
    if inited {
        unsafe { CoUninitialize() };
    }
    if ok.as_bool() {
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Ok(String::from_utf16_lossy(&buf[..n]))
    } else {
        let err = unsafe { CommDlgExtendedError() };
        if err.0 == 0 {
            Ok(String::new())
        } else {
            Err(format!("原生保存对话框失败：0x{:X}", err.0))
        }
    }
}

#[cfg(not(windows))]
pub fn pick_save(_owner: isize, _suggested_name: &str, _title: &str) -> Result<String, String> {
    Err("这个平台没有原生保存对话框".into())
}