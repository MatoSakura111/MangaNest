fn main() {
    // 资源嵌入（图标/清单）走 windres：GNU 工具链下由 PATH 里的 MinGW-w64 提供。
    tauri_build::build()
}
