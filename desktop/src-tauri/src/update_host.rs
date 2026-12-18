//! 更新与安装相关的宿主方法（`mh_update_*` / `mh_install_info`）。
//!
//! 为什么放在壳这一层而不是 HTTP 层：
//! 1. **启动安装包要 ShellExecute**，那是宿主的事（HTTP 层不碰 shell）；
//! 2. **装完必须退出本进程** —— 不退出的话 NSIS 会撞上「exe 被占用」，
//!    而"退出进程"只有壳知道怎么干净地做（先停播放器、再退事件循环）。
//!
//! 三条口径：
//! 1. 便携版（exe 旁边没有 `uninstall.exe`）**不尝试自替换** —— 目录可能在
//!    只读盘、也可能正被别的实例占用；只打开 Release 页面让用户自己下。
//! 2. 安装包路径只认 `%TEMP%\MangaNest-update\*.exe`。这条通道能被页面调用，
//!    放行任意路径等于开一个「执行任意 exe」的口子。
//! 3. 启动安装包后**先返回、再退出**：直接在调用里 exit 会让前端拿不到响应，
//!    页面就会卡在「正在安装…」上。

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use mh_server::host::{arg_str, HostResult};

use crate::host_impl::TauriHost;

/// 安装包只允许从这个目录来（与 `crates/server/src/update_api.rs` 的落盘目录一致）。
fn update_dir() -> PathBuf {
    std::env::temp_dir().join("MangaNest-update")
}

/// 当前 exe 所在目录。
fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 安装形态：exe 旁边有 `uninstall.exe` 就是 NSIS 装的，否则是便携版。
///
/// 为什么不查注册表：便携用户可能把整个目录搬走，注册表里的旧路径就失效了；
/// 而 `uninstall.exe` 是"这个目录是不是被安装器管的"最直接证据，搬走后仍然成立。
fn install_kind() -> (&'static str, String) {
    let dir = exe_dir();
    let installed = dir.join("uninstall.exe").is_file();
    (if installed { "installer" } else { "portable" }, dir.to_string_lossy().to_string())
}

/// 用系统默认方式打开 URL。
///
/// 与 `misc_api::post_openurl` 同一个入口（rundll32 的 FileProtocolHandler）：
/// `explorer.exe` 是文件管理器、不是协议处理器，把 URL 丢给它常常只唤起资源管理器。
fn open_url(url: &str) -> Result<(), String> {
    std::process::Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// 启动安装包（`/P` = passive：进度条 + 免交互 + 装完自动重启）。
///
/// `cmd /c start "" "<path>"` 而不是 `Command::new(path)`：
/// 安装包会请求提升 / 独立进程，直接 spawn 会让本进程变成它的父进程，
/// 我们退出时可能把它一起带走。`start` 交给 shell 后就与我们无关了。
fn run_installer(path: &Path) -> Result<(), String> {
    std::process::Command::new("cmd")
        .arg("/c")
        .arg("start")
        .arg("")
        .arg(path.as_os_str())
        .arg("/P")
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

impl TauriHost {
    /// `mh_install_info` —— 前端据此决定按钮是「立即更新」还是「打开发布页」。
    pub(crate) fn install_info(&self) -> HostResult {
        let (kind, dir) = install_kind();
        Ok(json!({ "ok": true, "kind": kind, "installDir": dir }))
    }

    /// `mh_update_install` —— 启动已下好的安装包，然后退出本进程。
    ///
    /// 路径必须在 `%TEMP%\MangaNest-update\` 下（见模块头的第 2 条口径）。
    pub(crate) fn update_install(&self, args: &[Value]) -> HostResult {
        let raw = arg_str(args, 0).unwrap_or("").to_string();
        if raw.is_empty() {
            return Err("没有下载好的安装包".into());
        }
        let path = PathBuf::from(&raw);
        let allowed = update_dir();
        // 规范化后比前缀：`..` 与相对路径都要挡住。
        let canon = path.canonicalize().map_err(|e| format!("安装包不存在：{e}"))?;
        let base = allowed.canonicalize().unwrap_or(allowed.clone());
        if !canon.starts_with(&base) {
            return Err("安装包不在下载目录里，已拒绝执行".into());
        }
        if canon.extension().and_then(|s| s.to_str()) != Some("exe") {
            return Err("只接受 .exe 安装包".into());
        }
        run_installer(&canon)?;

        // 先让 HTTP 响应回到页面（800ms 足够），再干净退出。
        // 不退出的话 NSIS 装不动：MangaNest.exe 与 vendor\libmpv\*.dll 都被占着。
        let app = self.app_handle();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(800));
            app.exit(0);
        });
        Ok(json!({ "ok": true }))
    }

    /// `mh_update_open_page` —— 打开发布页（便携版与「手动下载」都用这条）。
    pub(crate) fn update_open_page(&self, args: &[Value]) -> HostResult {
        let url = arg_str(args, 0).unwrap_or("").to_string();
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err("只支持 http/https 链接".into());
        }
        open_url(&url)?;
        Ok(json!({ "ok": true }))
    }
}
