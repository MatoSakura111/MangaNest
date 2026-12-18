fn main() {
    // 资源嵌入（图标/清单）走 windres：GNU 工具链下由 PATH 里的 MinGW-w64 提供。
    // 清单固定为 requireAdministrator：exe 以管理员身份启动（双击直接可用）。
    let windows = tauri_build::WindowsAttributes::new()
        .app_manifest(include_str!("app.manifest"));
    let attrs = tauri_build::Attributes::new().windows_attributes(windows);
    tauri_build::try_build(attrs).expect("failed to run tauri-build");
}
