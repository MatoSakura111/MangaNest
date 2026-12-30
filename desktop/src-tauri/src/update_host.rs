//! 更新与安装相关的宿主方法（`mh_update_*` / `mh_install_info`）。
//!
//! 为什么放在壳这一层而不是 HTTP 层：
//! 1. **启动安装包要 ShellExecute**，那是宿主的事（HTTP 层不碰 shell）；
//! 2. **装完必须退出本进程** —— 不退出的话 NSIS 会撞上「exe 被占用」，
//!    而"退出进程"只有壳知道怎么干净地做（先停播放器、再退事件循环）。
//!
//! 口径（UPD-01/03/04/05）：
//! 1. 便携版/自用版（无 `uninstall.exe`，或 `BUILD.txt` edition=自用版，或注册表
//!    `InstallLocation` 与当前 exe 目录不一致）**不走一键安装**：只打开发布页
//!    并提示下载同款自用版包替换本目录，避免 NSIS 装到 `%LOCALAPPDATA%` 产生第二份。
//! 2. 安装包路径只认 `%TEMP%\MangaNest-update\*.exe`。这条通道能被页面调用，
//!    放行任意路径等于开一个「执行任意 exe」的口子；执行前还要过 WinVerifyTrust
//!    签名校验（未签名/失败一律拒绝）。
//! 3. 启动安装包后**等待安装器退出码**并写 `%TEMP%\MangaNest-update\update.log`；
//!    真失败会把错误回传给页面以便复位按钮，而不是 800ms 后无条件退出。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use mh_server::host::{arg_str, HostResult};

use crate::host_impl::TauriHost;

/// 安装包只允许从这个目录来（与 `crates/server/src/update_api.rs` 的落盘目录一致）。
fn update_dir() -> PathBuf {
    std::env::temp_dir().join("MangaNest-update")
}

fn installer_log_path() -> PathBuf {
    update_dir().join("update.log")
}

fn append_update_log(msg: &str) {
    let _ = std::fs::create_dir_all(update_dir());
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(installer_log_path())
    {
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

/// 当前 exe 所在目录。
fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 读取 exe 旁 `BUILD.txt` 的 `edition=` 行（如 `自用版` / `clean`）。
fn read_build_edition(dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(dir.join("BUILD.txt")).ok()?;
    for line in raw.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("edition=") {
            let v = v.trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn norm_dir(raw: &str) -> String {
    raw.trim()
        .trim_matches('"')
        .trim_end_matches(['\\', '/'])
        .replace('/', "\\")
        .to_ascii_lowercase()
}

#[cfg(windows)]
fn read_registry_install_location() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("reg")
        .args(["query", r"HKCU\Software\MangaNest", "/v", "InstallLocation"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        if let Some(idx) = line.find("REG_SZ") {
            let v = line[idx + "REG_SZ".len()..].trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn read_registry_install_location() -> Option<String> {
    None
}

/// 判定安装形态（UPD-01/UPD-05）：
/// - `BUILD.txt` edition 含「自用」→ portable（即使残留 uninstall.exe 也不算安装版）；
/// - 有 `uninstall.exe` 且注册表 `HKCU\Software\MangaNest\InstallLocation` 等于当前
///   exe 目录 → installer；
/// - 其余（含注册表缺失/不一致、无 uninstall.exe）→ portable，拒绝一键安装。
fn install_kind_for(dir: &Path, registry_location: Option<&str>) -> &'static str {
    if let Some(ed) = read_build_edition(dir) {
        if ed.contains("自用") || ed.to_ascii_lowercase().contains("portable") {
            return "portable";
        }
    }
    if !dir.join("uninstall.exe").is_file() {
        return "portable";
    }
    match registry_location {
        Some(loc) if norm_dir(loc) == norm_dir(&dir.to_string_lossy()) => "installer",
        _ => "portable",
    }
}

fn install_kind() -> (&'static str, String) {
    let dir = exe_dir();
    let reg = read_registry_install_location();
    let kind = install_kind_for(&dir, reg.as_deref());
    (kind, dir.to_string_lossy().to_string())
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

// ---- Authenticode 签名校验（UPD-02） ----

#[cfg(windows)]
mod wintrust {
    use std::ffi::c_void;

    #[repr(C)]
    pub(super) struct Guid {
        pub data1: u32,
        pub data2: u16,
        pub data3: u16,
        pub data4: [u8; 8],
    }

    #[repr(C)]
    pub(super) struct FileInfo {
        pub cb_struct: u32,
        pub file_path: *const u16,
        pub h_file: *mut c_void,
        pub known_subject: *const Guid,
    }

    #[repr(C)]
    pub(super) struct TrustData {
        pub cb_struct: u32,
        pub policy_callback_data: *mut c_void,
        pub sip_client_data: *mut c_void,
        pub ui_choice: u32,
        pub revocation_checks: u32,
        pub union_choice: u32,
        pub file: *mut FileInfo,
        pub state_action: u32,
        pub state_data: *mut c_void,
        pub url_reference: *const u16,
        pub prov_flags: u32,
        pub ui_context: u32,
        pub signature_settings: *mut c_void,
    }

    #[link(name = "wintrust")]
    extern "system" {
        pub fn WinVerifyTrust(hwnd: *mut c_void, action_id: *mut Guid, data: *mut c_void) -> i32;
    }
}

/// 校验安装包 Authenticode 签名（WinVerifyTrust，校验证书链）。
/// 未签名 / 签名损坏 / 证书不受信任 / 非 Windows 一律返回 Err（fail-closed）。
#[cfg(windows)]
fn verify_authenticode(path: &Path) -> Result<(), String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use wintrust::{FileInfo, Guid, TrustData};

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut file_info = FileInfo {
        cb_struct: std::mem::size_of::<FileInfo>() as u32,
        file_path: wide.as_ptr(),
        h_file: std::ptr::null_mut(),
        known_subject: std::ptr::null(),
    };
    let mut data = TrustData {
        cb_struct: std::mem::size_of::<TrustData>() as u32,
        policy_callback_data: std::ptr::null_mut(),
        sip_client_data: std::ptr::null_mut(),
        ui_choice: 2,       // WTD_UI_NONE
        revocation_checks: 0, // WTD_REVOKE_NONE
        union_choice: 1,    // WTD_CHOICE_FILE
        file: &mut file_info,
        state_action: 1, // WTD_STATEACTION_VERIFY
        state_data: std::ptr::null_mut(),
        url_reference: std::ptr::null(),
        prov_flags: 0x1000, // WTD_CACHE_ONLY_URL_RETRIEVAL（避免安装包校验依赖联网吊销）
        ui_context: 0,
        signature_settings: std::ptr::null_mut(),
    };
    let mut action = Guid {
        data1: 0x00aa_c56b,
        data2: 0xcd44,
        data3: 0x11d0,
        data4: [0x8c, 0xc2, 0x00, 0xc0, 0x4f, 0xc2, 0x95, 0xee],
    };
    let rc = unsafe {
        wintrust::WinVerifyTrust(
            std::ptr::null_mut(),
            &mut action,
            &mut data as *mut TrustData as *mut c_void,
        )
    };
    // WTD_STATEACTION_CLOSE：释放状态句柄
    data.state_action = 2;
    let _ = unsafe {
        wintrust::WinVerifyTrust(
            std::ptr::null_mut(),
            &mut action,
            &mut data as *mut TrustData as *mut c_void,
        )
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("WinVerifyTrust 校验失败（0x{:08X}）", rc as u32))
    }
}

#[cfg(not(windows))]
fn verify_authenticode(_path: &Path) -> Result<(), String> {
    Err("当前平台不支持校验安装包 Authenticode 签名".into())
}

/// 等待安装器退出并回传真实结果（UPD-03）。
///
/// 正常安装时 NSIS 的 PREINSTALL 会结束本进程（taskkill 全部 MangaNest* 变体），
/// 这里通常走不到返回；只有安装器提前失败/退出码非 0 时才会返回 Err 给前端复位按钮。
fn run_installer(path: &Path) -> Result<(), String> {
    append_update_log(&format!("spawn installer {}", path.display()));
    let mut child = std::process::Command::new(path)
        .arg("/P")
        .spawn()
        .map_err(|e| format!("启动安装器失败：{e}"))?;
    append_update_log(&format!("installer pid={}", child.id()));
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let code = status.code().unwrap_or(-1);
                append_update_log(&format!("installer exited code={code}"));
                if status.success() {
                    return Ok(());
                }
                return Err(format!(
                    "安装器退出码 {code}，安装未完成（日志：{}）",
                    installer_log_path().display()
                ));
            }
            Ok(None) => {
                if start.elapsed() > Duration::from_secs(900) {
                    append_update_log("installer timeout after 900s");
                    let _ = child.kill();
                    return Err("安装器超时未退出，已中止（日志见 update.log）".into());
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => return Err(format!("等待安装器退出失败：{e}")),
        }
    }
}

// ---- 旧进程清理（UPD-04） ----

/// 校验镜像名只允许 MangaNest* 家族，杜绝把任意进程名传进 taskkill。
fn kill_target_for(exe_name: &str) -> Option<String> {
    let t = exe_name.trim();
    let low = t.to_ascii_lowercase();
    if !low.starts_with("manganest") || !low.ends_with(".exe") || t.len() > 96 {
        return None;
    }
    if !t
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return None;
    }
    Some(t.to_string())
}

/// 纯函数：组装 taskkill 参数，排除自身 PID。
fn taskkill_args_for(exe_name: &str, self_pid: u32) -> Option<Vec<String>> {
    let name = kill_target_for(exe_name)?;
    Some(vec![
        "/F".to_string(),
        "/T".to_string(),
        "/IM".to_string(),
        name,
        "/FI".to_string(),
        format!("PID ne {self_pid}"),
    ])
}

/// 纯函数：需要清理的镜像名列表（当前 exe 名 + 已知两种安装形态变体）。
fn variant_image_names(current_exe: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if kill_target_for(current_exe).is_none() {
        return out;
    }
    for cand in [current_exe, "MangaNest.exe", "MangaNest-自用版.exe"] {
        if let Some(name) = kill_target_for(cand) {
            if !out.iter().any(|x| x.eq_ignore_ascii_case(&name)) {
                out.push(name);
            }
        }
    }
    out
}

fn kill_images_for(exe_name: &str, self_pid: u32) -> bool {
    let Some(args) = taskkill_args_for(exe_name, self_pid) else {
        return false;
    };
    let mut cmd = std::process::Command::new("taskkill");
    cmd.args(&args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.output() {
        Ok(out) => out.status.success(),
        Err(_) => false,
    }
}

/// 启动前结束旧 MangaNest* 进程（含旧便携 `MangaNest-自用版.exe`），避免
/// 单实例插件把新进程聚焦回旧版本"像没更新"。自身 PID 被排除。
pub(crate) fn kill_stale_instances() {
    let self_pid = std::process::id();
    let current = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .unwrap_or_default();
    for name in variant_image_names(&current) {
        if kill_images_for(&name, self_pid) {
            append_update_log(&format!("killed stale image {name}"));
        }
    }
    std::thread::sleep(Duration::from_millis(400));
}

/// 纯函数：命令行参数提取（供测试与上浮日志）。
#[allow(dead_code)]
fn installer_cmd_args(path: &Path) -> Vec<String> {
    vec![path.to_string_lossy().to_string(), "/P".to_string()]
}

impl TauriHost {
    /// `mh_install_info` —— 前端据此决定按钮是「立即更新」还是「打开发布页」。
    pub(crate) fn install_info(&self) -> HostResult {
        let dir = exe_dir();
        let reg = read_registry_install_location();
        let kind = install_kind_for(&dir, reg.as_deref());
        let edition = read_build_edition(&dir).unwrap_or_else(|| "clean".to_string());
        Ok(json!({
            "ok": true,
            "kind": kind,
            "edition": edition,
            "installDir": dir.to_string_lossy(),
            "registryLocation": reg,
            "canOneClickInstall": kind == "installer",
        }))
    }

    /// `mh_update_install` —— 启动已下好的安装包，等待结果并回传。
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
        let base = allowed.canonicalize().unwrap_or_else(|_| allowed.clone());
        if !canon.starts_with(&base) {
            return Err("安装包不在下载目录里，已拒绝执行".into());
        }
        if canon.extension().and_then(|s| s.to_str()) != Some("exe") {
            return Err("只接受 .exe 安装包".into());
        }
        let (kind, dir) = install_kind();
        if kind != "installer" {
            return Err(format!(
                "当前程序目录（{dir}）是便携版/自用版或安装记录不一致，不支持一键安装；请下载同款自用版包并替换本目录（数据不会丢），不要装到第二份目录"
            ));
        }
        verify_authenticode(&canon)
            .map_err(|e| format!("安装包签名校验失败，已拒绝执行：{e}"))?;
        append_update_log(&format!("authenticode ok: {}", canon.display()));
        run_installer(&canon)?;

        // 只有安装器成功退出才走到这里（正常安装会被 NSIS PREINSTALL 先结束本进程）。
        // 延迟退出让 HTTP/桥响应先把结果送回页面，再干净退出。
        let app = self.app_handle();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            app.exit(0);
        });
        Ok(json!({ "ok": true, "log": installer_log_path().to_string_lossy() }))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("mh-upd-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::create_dir_all(&p);
        p
    }

    #[test]
    fn install_kind_prefers_portable_marker_and_requires_registry_match() {
        let dir = tmp_dir("kind");
        let d = dir.to_string_lossy().to_string();
        assert_eq!(install_kind_for(&dir, Some(&d)), "portable");
        std::fs::write(dir.join("uninstall.exe"), b"x").unwrap_or_default();
        assert_eq!(install_kind_for(&dir, None), "portable");
        assert_eq!(install_kind_for(&dir, Some(r"D:\Other")), "portable");
        assert_eq!(install_kind_for(&dir, Some(&d)), "installer");
        std::fs::write(dir.join("BUILD.txt"), "edition=自用版\n").unwrap_or_default();
        assert_eq!(install_kind_for(&dir, Some(&d)), "portable");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn taskkill_only_targets_manganest_variants_and_excludes_self() {
        assert!(taskkill_args_for("notepad.exe", 1).is_none());
        assert!(taskkill_args_for("MangaNest.exe; calc", 1).is_none());
        let a = taskkill_args_for("MangaNest-自用版.exe", 42).unwrap_or_default();
        assert_eq!(a, vec!["/F", "/T", "/IM", "MangaNest-自用版.exe", "/FI", "PID ne 42"]);
        assert!(variant_image_names("notepad.exe").is_empty());
        assert_eq!(
            variant_image_names("MangaNest.exe"),
            vec!["MangaNest.exe", "MangaNest-自用版.exe"]
        );
    }

    #[test]
    fn installer_cmd_args_always_passive() {
        assert_eq!(
            installer_cmd_args(Path::new(r"C:\Temp\MangaNest-setup.exe")),
            vec![r"C:\Temp\MangaNest-setup.exe".to_string(), "/P".to_string()]
        );
    }

    #[cfg(windows)]
    #[test]
    fn authenticode_rejects_unsigned_file() {
        let dir = tmp_dir("sig");
        let f = dir.join("unsigned.exe");
        std::fs::write(&f, b"MZ not really signed").unwrap_or_default();
        assert!(verify_authenticode(&f).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
