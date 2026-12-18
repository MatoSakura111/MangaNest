//! 扫描探针：把 `library::scan()` 的结果打成 JSON，用于逐本核对。
//!
//! ```text
//! cargo run -p mh-core --example scan_probe -- "F:/some/library"
//! ```
//!
//! 只读，不写任何东西（用户真实库上跑也安全）。

use std::path::Path;

fn main() {
    let Some(root) = std::env::args().nth(1) else {
        eprintln!("用法: scan_probe <库根目录>");
        std::process::exit(2);
    };
    let t0 = std::time::Instant::now();
    let r = mh_core::library::scan(Path::new(&root));
    let ms = t0.elapsed().as_millis();

    let out = serde_json::json!({
        "books": r.books,
        "ignored": r.ignored,
        "ms": ms,
    });
    println!(
        "{}",
        serde_json::to_string(&out).unwrap_or_else(|e| format!("{{\"error\":\"{e}\"}}"))
    );
}
