//! 只读探针：PDF 里能抽出多少页 JPEG、第一页多大。**不写任何文件**。
//!
//! `cargo run -p mh-core --example pdf_probe -- "F:/path/book.pdf"`

use std::path::PathBuf;

use mh_core::media;

fn main() {
    for a in std::env::args().skip(1) {
        let p = PathBuf::from(&a);
        let pages = media::pdf_scan_file(&p);
        let first = pages.first().and_then(|pg| media::pdf_read_page(&p, pg));
        println!(
            "{} 页（Flate 包裹 {} 页）| 第一页 {} | {}",
            pages.len(),
            pages.iter().filter(|p| p.flate).count(),
            first.map(|b| format!("{} 字节", b.len())).unwrap_or_else(|| "读不出".into()),
            a
        );
    }
}
