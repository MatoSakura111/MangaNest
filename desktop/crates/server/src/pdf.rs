//! PDF 页索引缓存：扫一次文件，之后每页只 seek 读那一段。
//!
//! 一本 115MB 的 PDF 有 199 页；如果每翻一页都整份读一遍，翻到后面必然卡。
//! 索引按 `路径|mtime` 缓存，文件重下（mtime 变了）会自动重扫。
//!
//! 缓存按 LRU 限量（`MAX_ENTRIES`，03 §C3.4）：超限只淘汰最久未用项，
//! 不再整表清空造成下一批请求集中重扫的 `clear` 抖动。

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use mh_core::media::{self, PdfPage};

/// 同时保留的 PDF 页索引上限（低频路径，只防无限增长）。
const MAX_ENTRIES: usize = 16;

struct Entry {
    pages: Arc<Vec<PdfPage>>,
    used: u64,
}

#[derive(Default)]
struct Inner {
    map: HashMap<String, Entry>,
    tick: u64,
}

impl Inner {
    fn get(&mut self, key: &str) -> Option<Arc<Vec<PdfPage>>> {
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        let e = self.map.get_mut(key)?;
        e.used = tick;
        Some(Arc::clone(&e.pages))
    }

    fn insert(&mut self, key: String, pages: Arc<Vec<PdfPage>>) {
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        if let Some(e) = self.map.get_mut(&key) {
            e.pages = pages;
            e.used = tick;
            return;
        }
        if self.map.len() >= MAX_ENTRIES {
            if let Some(old_key) = self
                .map
                .iter()
                .min_by_key(|(_, e)| e.used)
                .map(|(k, _)| k.clone())
            {
                self.map.remove(&old_key);
            }
        }
        self.map.insert(key, Entry { pages, used: tick });
    }
}

#[derive(Default)]
pub struct PdfCache {
    inner: Mutex<Inner>,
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
        if let Ok(mut g) = self.inner.lock() {
            if let Some(hit) = g.get(&key) {
                return hit;
            }
        }
        let got = Arc::new(media::pdf_scan_file(path));
        if let Ok(mut g) = self.inner.lock() {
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

    /// 当前缓存条目数（诊断/测试用）。
    pub fn len(&self) -> usize {
        self.inner.lock().map(|g| g.map.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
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
        assert_eq!(c.len(), 1, "同一文件命中复用，不重复插入");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// MEM-06：PDF 缓存有 LRU 上限，超限淘汰最久未用项、热点保留、不清空全表。
    #[test]
    fn lru_evicts_oldest_and_keeps_hot_entries() {
        let mut inner = Inner::default();
        for i in 0..MAX_ENTRIES {
            inner.insert(format!("k{i}"), Arc::new(Vec::new()));
        }
        assert_eq!(inner.map.len(), MAX_ENTRIES);
        // 触碰 k0 使其成为热点（最近使用）
        assert!(inner.get("k0").is_some());
        // 再插一项：应淘汰 k1（最久未用），而不是清空全表
        inner.insert("k-new".to_string(), Arc::new(Vec::new()));
        assert_eq!(inner.map.len(), MAX_ENTRIES, "容量受上限约束，不整表清空");
        assert!(inner.get("k0").is_some(), "热点应保留");
        assert!(inner.map.contains_key("k-new"));
        assert!(!inner.map.contains_key("k1"), "应只淘汰最久未用的 k1");
        assert!(inner.map.contains_key("k2"), "其余项不受影响");
    }
}
