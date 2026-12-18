//! Windows 回收站（`SHFileOperationW` + `FOF_ALLOWUNDO`）。
//!
//! 为什么不用 `std::fs::remove_dir_all`：删分类时那是**连书一起删**，
//! 硬删等于把用户的漫画永久抹掉。走系统回收站，用户还能从「回收站」里捞回来
//! （现版 `libbridge._send_to_recycle` 同一口径，2026-10-29 定的）。
//!
//! 为什么不用 `send2trash` 之类：仓库只依赖标准库/官方 crate，不引第三方。

use std::path::Path;

/// 把一个文件/目录丢进 Windows 回收站。成功 = 路径已经不在了。
#[cfg(windows)]
pub fn send_to_recycle(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, SHFILEOPSTRUCTW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI,
        FOF_SILENT, FO_DELETE,
    };

    if !path.exists() {
        return Err("路径本来就不存在".into());
    }
    // SHFileOperationW 不接受正斜杠 '/'，且对 \\?\ 前缀在短路径上可能拒收；
    // 统一规整为标准反斜杠路径再转 UTF-16，最后补双 \0 结尾。
    let raw = path.to_string_lossy().replace('/', "\\");
    let clean = match raw.strip_prefix(r"\\?\") {
        Some(rest) if rest.len() < 260 => rest,
        _ => raw.as_str(),
    };
    let mut wide: Vec<u16> = std::ffi::OsStr::new(clean).encode_wide().collect();
    if wide.contains(&0) {
        return Err("路径里有非法字符".into());
    }
    wide.push(0);
    wide.push(0);

    let mut op = SHFILEOPSTRUCTW::default();
    op.wFunc = FO_DELETE;
    op.pFrom = PCWSTR(wide.as_ptr());
    op.pTo = PCWSTR::null();
    op.fFlags =
        (FOF_ALLOWUNDO.0 | FOF_NOCONFIRMATION.0 | FOF_NOERRORUI.0 | FOF_SILENT.0) as u16;

    let rc = unsafe { SHFileOperationW(&mut op) };
    if rc != 0 {
        return Err(format!("系统回收站拒绝（code {rc}）"));
    }
    if op.fAnyOperationsAborted.as_bool() {
        return Err("操作被系统中止".into());
    }
    if path.exists() {
        // 返回 0 但东西还在：多半被别的进程占着（看图软件/播放器）
        return Err("系统没删掉（文件可能被占用）".into());
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn send_to_recycle(path: &Path) -> Result<(), String> {
    let _ = path;
    Err("只有 Windows 有回收站".into())
}
