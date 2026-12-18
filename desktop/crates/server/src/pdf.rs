//! PDF 页索引缓存：扫一次文件，之后每页只 seek 读那一段。
//!
//! 一本 115MB 的 PDF 有 199 页；如果每翻一页都整份读一遍，翻到后面必然卡。
//! 索引按 `路径|mtime` 缓存，文件重下（mtime 变了）会自动重扫。

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use mh_core::media::{self, PdfPage};

#[derive(Default)]
pub struct PdfCache {
    map: Mutex<HashMap<String, Arc<Vec<PdfPage>>>>,
}

impl PdfCache {
    pub fn new() -> Self {
        Self::default()
    }

    fn key(path: &Path) -> String {
        let mtime = std::fs::metadata(path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        format!("{}|{mtime}", path.to_string_lossy())
    }

    /// 页索引（**阻塞**：首次要整份扫一遍，调用方放 spawn_blocking 里）。
    pub fn pages(&self, path: &Path) -> Arc<Vec<PdfPage>> {
        let key = Self::key(path);
        if let Some(hit) = self.map.lock().ok().and_then(|g| g.get(&key).cloned()) {
            return hit;
        }
        let got = Arc::new(media::pdf_scan_file(path));
        if let Ok(mut g) = self.map.lock() {
            g.insert(key, Arc::clone(&got));
        }
        got
    }

    pub fn count(&self, path: &Path) -> usize {
        self.pages(path).len()
    }

    pub fn page(&self, path: &Path, idx: usize) -> Option<Vec<u8>> {
        let pages = self.pages(path);
        let pg = pages.get(idx)?;
        media::pdf_read_page(path, pg)
    }

    pub fn first(&self, path: &Path) -> Option<Vec<u8>> {
        self.page(path, 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_pdf() -> (std::path::PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("mh-pdfcache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.pdf");
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe0];
        jpeg.extend(vec![7u8; 300]);
        let mut pdf = b"%PDF-1.4\n1 0 obj\n<< /Subtype /Image /Filter /DCTDecode /Length 304 >>\nstream\n".to_vec();
        pdf.extend_from_slice(&jpeg);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        std::fs::write(&p, &pdf).unwrap();
        (p, dir)
    }

    #[test]
    fn caches_index_and_reads_page() {
        let (p, dir) = fake_pdf();
        let c = PdfCache::new();
        assert_eq!(c.count(&p), 1);
        let pg = c.page(&p, 0).expect("第一页要读得出来");
        assert!(pg.starts_with(&[0xff, 0xd8, 0xff]));
        assert!(c.page(&p, 9).is_none(), "越界回 None，不 panic");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
