//! 书库快照服务：带 TTL 的扫描缓存。
//!
//! 现版是 `library._cache[root] = (ts, books)` + 后台线程刷新（SWR）。
//! P2b 先做**同步 + TTL**（真实库扫描 2 秒，release 更快），
//! 后台刷新等 `/api/library` 稳定后再加 —— 先保证"对"，再谈"快"。
//!
//! ⚠ 缓存键必须用**归一化路径**：`F:/x` 与 `F:\x` 是同一个库，否则一次
//! 配置改动就会留下两份缓存、两份扫描线程。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use mh_core::library::{self, Book, Ignored};
use mh_core::paths::norm_path;

/// 与现版 `CACHE_TTL = 5.0` 一致。
pub const TTL: Duration = Duration::from_secs(5);

struct Cached {
    at: Instant,
    books: Arc<Vec<Book>>,
    by_id: Arc<HashMap<u64, usize>>,
    ignored: Arc<Vec<Ignored>>,
}

/// 一次书架快照。
pub struct Snapshot {
    pub books: Arc<Vec<Book>>,
    pub by_id: Arc<HashMap<u64, usize>>,
    pub ignored: Arc<Vec<Ignored>>,
    /// 这份书单是旧的（后台正在重扫）——P2b 恒为 false（同步扫）
    pub stale: bool,
    pub refresh_error: String,
}

impl Snapshot {
    /// O(1) 按 book id 查书；非数字路径兼容回落线性路径查找。
    pub fn find_by_id(&self, query: &str) -> Option<&Book> {
        let q = query.trim();
        if q.is_empty() {
            return None;
        }
        if let Ok(id) = q.parse::<u64>() {
            if let Some(&idx) = self.by_id.get(&id) {
                return self.books.get(idx);
            }
        }
        library::find(&self.books, q)
    }
}

#[derive(Default, Clone)]
pub struct LibraryService {
    cache: Arc<RwLock<HashMap<String, Cached>>>,
    inflight: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    refreshing: Arc<Mutex<HashSet<String>>>,
    epoch: Arc<AtomicU64>,
    /// 按直接子项指纹复用未变子目录扫描结果（跨 TTL / bust 保留，容量有界）。
    subcache: Arc<library::SubScanCache>,
}

impl LibraryService {
    pub fn new() -> Self {
        Self::default()
    }

    fn scan_and_store(&self, root: &Path, key: &str) -> Snapshot {
        let gate = {
            let mut g = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            g.entry(key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _single = gate.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = self.lookup(key, TTL, false) {
            return s;
        }
        let epoch0 = self.epoch.load(Ordering::SeqCst);
        let t0 = Instant::now();
        let r = library::scan_cached(root, &self.subcache);
        let ms = t0.elapsed().as_millis();
        tracing::info!(root = %root.display(), books = r.books.len(), ms, "扫描完成");

        let mut id_map = HashMap::with_capacity(r.books.len());
        for (idx, b) in r.books.iter().enumerate() {
            id_map.entry(b.id).or_insert(idx);
        }
        let books = Arc::new(r.books);
        let by_id = Arc::new(id_map);
        let ignored = Arc::new(r.ignored);
        if self.epoch.load(Ordering::SeqCst) == epoch0 {
            if let Ok(mut g) = self.cache.write() {
                g.insert(
                    key.to_string(),
                    Cached {
                        at: Instant::now(),
                        books: books.clone(),
                        by_id: by_id.clone(),
                        ignored: ignored.clone(),
                    },
                );
            }
        } else {
            tracing::info!(root = %root.display(), key = %key, "扫描结果已被 bust，丢弃回写");
        }
        Snapshot {
            books,
            by_id,
            ignored,
            stale: false,
            refresh_error: String::new(),
        }
    }

    /// 拿一份书单。`allow_stale=true`（前端 `?swr=1`）时过期也先给旧的并后台异步刷新。
    ///
    /// 这是**阻塞**调用：扫描会开归档、读图片头。调用方必须在 blocking 线程里跑。
    pub fn snapshot(&self, root: &Path, allow_stale: bool) -> Snapshot {
        let key = norm_path(&root.to_string_lossy());

        // 命中且不过期
        if let Some(s) = self.lookup(&key, TTL, false) {
            return s;
        }
        // 过期但允许旧书单：先给旧的，标记 stale，并在后台触发异步刷新（真 SWR）
        if allow_stale {
            if let Some(mut s) = self.lookup(&key, Duration::from_secs(3600), true) {
                s.stale = true;
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    let should_spawn = {
                        let mut rf = self.refreshing.lock().unwrap_or_else(|e| e.into_inner());
                        rf.insert(key.clone())
                    };
                    if should_spawn {
                        let svc = self.clone();
                        let root_p = root.to_path_buf();
                        let key_s = key.clone();
                        handle.spawn_blocking(move || {
                            let _ = svc.scan_and_store(&root_p, &key_s);
                            if let Ok(mut rf) = svc.refreshing.lock() {
                                rf.remove(&key_s);
                            }
                        });
                    }
                }
                return s;
            }
        }

        self.scan_and_store(root, &key)
    }

    fn lookup(&self, key: &str, max_age: Duration, any_age: bool) -> Option<Snapshot> {
        let g = self.cache.read().ok()?;
        let c = g.get(key)?;
        if !any_age && c.at.elapsed() > max_age {
            return None;
        }
        Some(Snapshot {
            books: c.books.clone(),
            by_id: c.by_id.clone(),
            ignored: c.ignored.clone(),
            stale: false,
            refresh_error: String::new(),
        })
    }

    /// **只读缓存**：有就用（哪怕过期），没有就回 None —— 绝不触发扫描。
    ///
    /// 给"自检/诊断"这类接口用：它们只想报个数，不该顺手把机械盘扫一遍
    /// （实测在 65 本的库上要 6.7 秒，用户正在打游戏时尤其不能这么干）。
    pub fn cached(&self, root: &Path) -> Option<Snapshot> {
        let key = norm_path(&root.to_string_lossy());
        self.lookup(&key, Duration::from_secs(0), true)
    }

    /// 分类或书目变动后清空扫描缓存，避免下一次刷新命中 5s 内的旧快照。
    pub fn invalidate_all(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut g) = self.cache.write() {
            g.clear();
        }
        crate::thumb_api::invalidate_all();
    }

    /// 盘上刚改过（删除/改名/搬分类）→ 下一次必须重扫。
    pub fn bust(&self, root: Option<&Path>) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        match root {
            Some(r) => {
                let key = norm_path(&r.to_string_lossy());
                if let Ok(mut g) = self.cache.write() {
                    g.remove(&key);
                }
            }
            None => {
                if let Ok(mut g) = self.cache.write() {
                    g.clear();
                }
            }
        }
    }

    pub fn cache_len(&self) -> usize {
        self.cache.read().map(|g| g.len()).unwrap_or(0)
    }

    /// 测试专用：把某个根的缓存时间调旧，模拟 TTL 过期（不触发扫描）。
    #[cfg(test)]
    pub fn backdate_for_test(&self, root: &Path, age: Duration) {
        let key = norm_path(&root.to_string_lossy());
        let now = Instant::now();
        let at = now.checked_sub(age).unwrap_or(now);
        if let Ok(mut g) = self.cache.write() {
            if let Some(c) = g.get_mut(&key) {
                c.at = at;
            }
        }
    }
}

/// 给测试用的库根构造。
pub fn root_of(cfg: &serde_json::Map<String, serde_json::Value>) -> Option<PathBuf> {
    cfg.get("mangaRoot")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-libsvc-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn png() -> Vec<u8> {
        let mut v = b"\x89PNG\r\n\x1a\n".to_vec();
        v.extend_from_slice(&[0, 0, 0, 13]);
        v.extend_from_slice(b"IHDR");
        v.extend_from_slice(&1u32.to_be_bytes());
        v.extend_from_slice(&1u32.to_be_bytes());
        v.extend_from_slice(&[8, 2, 0, 0, 0]);
        v
    }

    #[test]
    fn caches_then_busts() {
        let root = tmp("a");
        let book = root.join("书一");
        fs::create_dir_all(&book).unwrap();
        fs::write(book.join("1.png"), png()).unwrap();

        let svc = LibraryService::new();
        let s1 = svc.snapshot(&root, false);
        assert_eq!(s1.books.len(), 1);
        // 再拿一次走缓存（同一份 Arc，不是重新扫）
        let s2 = svc.snapshot(&root, false);
        assert!(Arc::ptr_eq(&s1.books, &s2.books), "5 秒内应当命中缓存");

        // 盘上新增一本，bust 之后必须能看见
        let book2 = root.join("书二");
        fs::create_dir_all(&book2).unwrap();
        fs::write(book2.join("1.png"), png()).unwrap();
        svc.bust(Some(&root));
        let s3 = svc.snapshot(&root, false);
        assert_eq!(s3.books.len(), 2, "bust 之后必须重扫");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn slash_variants_share_one_cache_entry() {
        let root = tmp("b");
        fs::create_dir_all(root.join("x")).unwrap();
        fs::write(root.join("x").join("1.png"), png()).unwrap();
        let svc = LibraryService::new();
        let _ = svc.snapshot(&root, false);
        // 同一路径的另一种写法不该产生第二份缓存
        let alt = PathBuf::from(root.to_string_lossy().replace('\\', "/"));
        let _ = svc.snapshot(&alt, false);
        assert_eq!(svc.cache_len(), 1, "归一化后应当只有一条缓存");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_snapshot_returns_old_without_sync_scan() {
        let root = tmp("c");
        let book = root.join("书一");
        fs::create_dir_all(&book).unwrap();
        fs::write(book.join("1.png"), png()).unwrap();

        let svc = LibraryService::new();
        let s1 = svc.snapshot(&root, false);
        assert_eq!(s1.books.len(), 1);

        // 盘上新增一本，并把缓存调旧到 TTL 之外
        let book2 = root.join("书二");
        fs::create_dir_all(&book2).unwrap();
        fs::write(book2.join("1.png"), png()).unwrap();
        svc.backdate_for_test(&root, TTL + Duration::from_secs(1));

        // 只读缓存：任意年龄都直接命中，不扫盘
        let c = svc.cached(&root).expect("过期缓存仍应可只读命中");
        assert_eq!(c.books.len(), 1, "cached 绝不能触发扫描");
        assert!(Arc::ptr_eq(&s1.books, &c.books));

        // allow_stale=true：先回旧快照并标 stale，不做同步扫描
        let s2 = svc.snapshot(&root, true);
        assert!(s2.stale, "过期后应当返回 stale 旧快照");
        assert_eq!(s2.books.len(), 1, "过期路径不得同步重扫整个库");
        assert!(Arc::ptr_eq(&s1.books, &s2.books));

        let _ = fs::remove_dir_all(&root);
    }

    fn seed_two_books(tag: &str) -> PathBuf {
        let root = tmp(tag);
        for name in ["书一", "书二"] {
            let d = root.join(name);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("1.png"), png()).unwrap();
        }
        root
    }

    #[test]
    fn unchanged_subdirs_reused_across_ttl() {
        let root = seed_two_books("reuse");
        let svc = LibraryService::new();
        let s1 = svc.snapshot(&root, false);
        assert_eq!(s1.books.len(), 2);
        assert_eq!(svc.subcache.stats(), (0, 2), "首次扫描两个子目录都未命中");

        svc.backdate_for_test(&root, TTL + Duration::from_secs(1));
        let s2 = svc.snapshot(&root, false);
        assert_eq!(s2.books.len(), 2);
        assert_eq!(
            svc.subcache.stats(),
            (2, 2),
            "未变子目录应直接复用缓存，不再重扫"
        );
        assert!(!Arc::ptr_eq(&s1.books, &s2.books), "根快照仍按 TTL 重建");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn changed_subdir_mtime_rescans_only_changed() {
        let root = seed_two_books("mtime");
        let svc = LibraryService::new();
        assert_eq!(svc.snapshot(&root, false).books.len(), 2);
        assert_eq!(svc.subcache.stats(), (0, 2));

        // 只改动 书一 目录项（创建后删除临时文件），内容不变但 mtime 变化
        let touch = root.join("书一").join("临时.tmp");
        fs::write(&touch, b"x").unwrap();
        fs::remove_file(&touch).unwrap();
        svc.backdate_for_test(&root, TTL + Duration::from_secs(1));
        let s2 = svc.snapshot(&root, false);
        assert_eq!(s2.books.len(), 2);
        assert_eq!(
            svc.subcache.stats(),
            (1, 3),
            "仅 mtime 变化的子目录重扫，另一未变子目录复用"
        );

        // 修改图片内容（大小变化）也必须让该子目录失效重扫
        let p = root.join("书一").join("1.png");
        let mut bigger = png();
        bigger.extend_from_slice(&[0u8; 16]);
        fs::write(&p, &bigger).unwrap();
        svc.backdate_for_test(&root, TTL + Duration::from_secs(1));
        let s3 = svc.snapshot(&root, false);
        assert_eq!(svc.subcache.stats(), (2, 4));
        let b1 = s3.books.iter().find(|b| b.title == "书一").unwrap();
        assert_eq!(b1.bytes, bigger.len() as u64, "修改后的图片字节数应生效");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn deleted_and_added_books_reflect_in_snapshot() {
        let root = seed_two_books("addremove");
        let svc = LibraryService::new();
        assert_eq!(svc.snapshot(&root, false).books.len(), 2);

        fs::remove_dir_all(root.join("书二")).unwrap();
        let extra = root.join("书三");
        fs::create_dir_all(&extra).unwrap();
        fs::write(extra.join("1.png"), png()).unwrap();
        svc.backdate_for_test(&root, TTL + Duration::from_secs(1));
        let s = svc.snapshot(&root, false);
        let titles: Vec<_> = s.books.iter().map(|b| b.title.as_str()).collect();
        assert_eq!(titles, vec!["书一", "书三"], "删除书移除、新增书加入");
        assert_eq!(svc.subcache.stats(), (1, 3), "未变的书一复用，新增书三扫描");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn incremental_root_matches_full_scan() {
        let root = tmp("parity");
        for (cat, book, pages) in [
            ("分类甲", "作品一", 1),
            ("分类甲", "作品二", 2),
            ("分类乙", "作品三", 1),
        ] {
            let d = root.join(cat).join(book);
            fs::create_dir_all(&d).unwrap();
            for i in 0..pages {
                fs::write(d.join(format!("{i}.png")), png()).unwrap();
            }
        }
        fs::write(root.join("无法识别.lzh"), b"not-archive").unwrap();

        let svc = LibraryService::new();
        let s = svc.snapshot(&root, false);
        let full = library::scan(&root);
        assert_eq!(
            serde_json::to_value(&*s.books).unwrap(),
            serde_json::to_value(&full.books).unwrap(),
            "增量扫描书目须与全量 scan 逐字段一致"
        );
        assert_eq!(
            serde_json::to_value(&*s.ignored).unwrap(),
            serde_json::to_value(&full.ignored).unwrap(),
            "ignored 列表也须一致"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
