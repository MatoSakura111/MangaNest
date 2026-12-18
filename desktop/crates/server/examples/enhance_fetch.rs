//! 命令行装插帧包（排障 / 离线部署用）。
//!
//! ```text
//! cargo run -p mh-server --example enhance_fetch -- https://example.com/enhance [ncnn|ov|auto]
//! cargo run -p mh-server --example enhance_fetch -- D:\dist-enhance [ncnn|ov|auto]
//! ```
//!
//! 和设置页走的是**同一套代码**：清单校验、断点续传、逐文件 SHA256、
//! 解压到临时目录校验通过后才换名成 `current/`。

fn main() {
    let Some(base) = std::env::args().nth(1) else {
        eprintln!("用法：enhance_fetch <下载源 URL 或离线目录> [ncnn|ov|auto]");
        std::process::exit(2);
    };
    let backend = std::env::args().nth(2).unwrap_or_else(|| "auto".into());
    match mh_server::anime_enhance::install_sync_with_backend(&base, &backend) {
        Ok(v) => println!("装好了：{v}（{}）", mh_core::enhance::root_dir().display()),
        Err(e) => {
            eprintln!("失败：{e}");
            std::process::exit(1);
        }
    }
}
