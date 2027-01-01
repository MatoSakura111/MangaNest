use super::*;

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Mutex;

/// Windows reparse point（junction/挂载点等）；其它平台视为 false。
#[cfg(windows)]
pub(super) fn is_reparse(e: &std::fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    e.metadata()
        .map(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
        .unwrap_or(false)
}

#[cfg(not(windows))]
pub(super) fn is_reparse(_e: &std::fs::DirEntry) -> bool {
    false
}

/// 递归累计若干子目录里的图片数与字节（跳过隐藏项、SKIP_DIRS、符号链接/reparse）。
fn count_images_tree(dirs: &[PathBuf], depth: usize) -> (usize, u64) {
    if depth > MAX_DEPTH {
        return (0, 0);
    }
    let mut count = 0usize;
    let mut bytes = 0u64;
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else {
            continue;
        };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else {
                continue;
            };
            if ft.is_symlink() || is_reparse(&e) {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let low = name.to_lowercase();
            if SKIP_DIRS.contains(&low.as_str()) {
                continue;
            }
            if ft.is_dir() {
                let (c, b) = count_images_tree(&[e.path()], depth + 1);
                count += c;
                bytes += b;
                continue;
            }
            let ext = match low.rfind('.') {
                Some(i) => &low[i..],
                None => "",
            };
            if media::IMAGE_EXTS.contains(&ext) {
                count += 1;
                bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    (count, bytes)
}

/// 单层目录的分类结果。
pub(super) struct DirListing {
    pub subdirs: Vec<PathBuf>,
    pub archives: Vec<(String, PathBuf, String, u64)>,
    pub img_count: usize,
    pub img_bytes: u64,
}

/// 读一层目录并按扫描规则分流（隐藏项 / SKIP_DIRS / 链接与 reparse 跳过）。
pub(super) fn read_dir_listing(folder: &Path) -> Option<DirListing> {
    let rd = std::fs::read_dir(folder).ok()?;
    let mut subdirs: Vec<PathBuf> = Vec::new();
    let mut archives: Vec<(String, PathBuf, String, u64)> = Vec::new();
    let mut img_count: usize = 0;
    let mut img_bytes: u64 = 0;

    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else {
            continue;
        };
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let low = name.to_lowercase();
        if SKIP_DIRS.contains(&low.as_str()) {
            continue;
        }
        if ft.is_symlink() || is_reparse(&e) {
            continue;
        }
        let full = e.path();
        if ft.is_dir() {
            subdirs.push(full);
            continue;
        }

        let ext = match low.rfind('.') {
            Some(i) => &low[i..],
            None => "",
        };
        if media::IMAGE_EXTS.contains(&ext) {
            img_count += 1;
            // Windows 上 DirEntry::metadata() 直接复用 FindNextFileW 缓冲，零额外 syscall。
            img_bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
            continue;
        }

        let kind = media::arch_kind(&name);
        if !kind.is_empty() || UNSUPPORTED_ARCH.contains(&ext) {
            let sz = e.metadata().map(|m| m.len()).unwrap_or(0);
            archives.push((name, full, ext.to_string(), sz));
        }
    }

    Some(DirListing {
        subdirs,
        archives,
        img_count,
        img_bytes,
    })
}

/// 本目录直接有图 → 它就是一本，**不再往下走**；
/// 例外：仅 1 张直接图（疑封面）且存在卷子目录 → 把子卷图片递归并入这本统计。
fn emit_folder_book(
    folder: &Path,
    root: &Path,
    img_count: usize,
    img_bytes: u64,
    subdirs: &[PathBuf],
    books: &mut Vec<Book>,
) {
    let has_vol_sub = img_count == 1
        && subdirs.iter().any(|d| {
            let name = d
                .file_name()
                .map(|x| x.to_string_lossy().to_string())
                .unwrap_or_default();
            is_vol(&name)
        });
    if has_vol_sub {
        let (dc, db) = count_images_tree(subdirs, 1);
        books.push(make_book(
            folder,
            root,
            false,
            None,
            None,
            Some((img_count + dc, img_bytes + db)),
        ));
        return;
    }
    books.push(make_book(folder, root, false, None, None, Some((img_count, img_bytes))));
}

/// `walk` 的迭代主体：单次 `read_dir` 复用 `DirEntry::metadata()` 直接累加图片数与字节数，
/// 消除旧实现「二次 read_dir + 二次自然序排序 + N 次独立 metadata 系统调用」的瓶颈；
/// 顶层多子目录并发扫描以充分打满 SSD/多核。
pub(super) fn walk(
    folder: &Path,
    root: &Path,
    depth: usize,
    books: &mut Vec<Book>,
    ignored: &mut Vec<Ignored>,
) {
    if depth > MAX_DEPTH || books.len() >= MAX_BOOKS {
        return;
    }
    let Some(DirListing {
        subdirs,
        archives,
        img_count,
        img_bytes,
    }) = read_dir_listing(folder)
    else {
        return;
    };

    if !archives.is_empty() {
        handle_archives(archives, root, books, ignored);
    }
    if img_count > 0 {
        emit_folder_book(folder, root, img_count, img_bytes, &subdirs, books);
        return;
    }
    if depth == 0 && subdirs.len() >= 4 {
        walk_subdirs_parallel(&subdirs, root, books, ignored);
        return;
    }
    for d in subdirs {
        walk(&d, root, depth + 1, books, ignored);
    }
}

/// 子目录扫描缓存上限（按目录条目数计，满后 LRU 淘汰）。
pub const SUB_SCAN_CACHE_CAP: usize = 1024;

struct SubScanEntry {
    fp: u64,
    books: Vec<Book>,
    ignored: Vec<Ignored>,
    used: u64,
}

#[derive(Default)]
struct SubScanInner {
    map: std::collections::HashMap<String, SubScanEntry>,
    tick: u64,
    hits: u64,
    misses: u64,
}

/// 线程安全、有界的子目录扫描结果缓存：键含根与子目录归一化路径，值绑定目录指纹。
#[derive(Default)]
pub struct SubScanCache {
    inner: Mutex<SubScanInner>,
}

impl SubScanCache {
    pub fn new() -> Self {
        Self::default()
    }

    fn tick_up(g: &mut SubScanInner) -> u64 {
        g.tick = g.tick.wrapping_add(1);
        g.tick
    }

    fn lookup(&self, key: &str, fp: u64) -> Option<(Vec<Book>, Vec<Ignored>)> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let hit = match g.map.get(key) {
            Some(e) if e.fp == fp => Some((e.books.clone(), e.ignored.clone())),
            _ => None,
        };
        if let Some(found) = hit {
            let t = Self::tick_up(&mut g);
            if let Some(e) = g.map.get_mut(key) {
                e.used = t;
            }
            g.hits += 1;
            return Some(found);
        }
        g.misses += 1;
        None
    }

    fn store(&self, key: String, fp: u64, books: Vec<Book>, ignored: Vec<Ignored>) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let t = Self::tick_up(&mut g);
        if !g.map.contains_key(&key) && g.map.len() >= SUB_SCAN_CACHE_CAP {
            let oldest = g
                .map
                .iter()
                .min_by_key(|(_, e)| e.used)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                g.map.remove(&k);
            }
        }
        g.map.insert(
            key,
            SubScanEntry {
                fp,
                books,
                ignored,
                used: t,
            },
        );
    }

    pub fn len(&self) -> usize {
        match self.inner.lock() {
            Ok(g) => g.map.len(),
            Err(e) => e.into_inner().map.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// `(hits, misses)`，给诊断与测试用。
    pub fn stats(&self) -> (u64, u64) {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (g.hits, g.misses)
    }

    pub fn clear(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.map.clear();
    }
}

/// 递归目录指纹：路径名 + 类型 + 大小 + 修改时间（含直接项 mtime 与嵌套内容变化）。
fn hash_path_meta(h: &mut DefaultHasher, path: &Path, depth: usize) {
    path.to_string_lossy().replace('\\', "/").hash(h);
    let Ok(meta) = std::fs::metadata(path) else {
        0u8.hash(h);
        return;
    };
    meta.is_dir().hash(h);
    meta.len().hash(h);
    match meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
    {
        Some(d) => {
            1u8.hash(h);
            d.as_secs().hash(h);
            d.subsec_nanos().hash(h);
        }
        None => 0u8.hash(h),
    }
    if !meta.is_dir() || depth > MAX_DEPTH {
        return;
    }
    let Ok(rd) = std::fs::read_dir(path) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().to_string();
        let low = name.to_lowercase();
        if name.starts_with('.') || SKIP_DIRS.contains(&low.as_str()) {
            continue;
        }
        let Ok(ft) = e.file_type() else {
            continue;
        };
        if ft.is_symlink() || is_reparse(&e) {
            continue;
        }
        hash_path_meta(h, &e.path(), depth + 1);
    }
}

fn subtree_fingerprint(path: &Path, depth: usize) -> u64 {
    let mut h = DefaultHasher::new();
    hash_path_meta(&mut h, path, depth);
    h.finish()
}

fn merge_cached_sub(
    books: &mut Vec<Book>,
    ignored: &mut Vec<Ignored>,
    mut lb: Vec<Book>,
    li: Vec<Ignored>,
) {
    let rem = MAX_BOOKS.saturating_sub(books.len());
    if rem > 0 {
        lb.truncate(rem);
        books.extend(lb);
    }
    for ig in li {
        if ignored.len() >= MAX_IGNORED {
            break;
        }
        ignored.push(ig);
    }
}

/// 根级增量扫描：根目录只读一层并比对直接子项指纹，未变子目录直接复用缓存结果。
pub(super) fn walk_root_incremental(
    root: &Path,
    cache: &SubScanCache,
    books: &mut Vec<Book>,
    ignored: &mut Vec<Ignored>,
) {
    if books.len() >= MAX_BOOKS {
        return;
    }
    let Some(DirListing {
        subdirs,
        archives,
        img_count,
        img_bytes,
    }) = read_dir_listing(root)
    else {
        return;
    };
    if !archives.is_empty() {
        handle_archives(archives, root, books, ignored);
    }
    if img_count > 0 {
        emit_folder_book(root, root, img_count, img_bytes, &subdirs, books);
        return;
    }
    let root_key = norm_path(&root.to_string_lossy());
    for d in subdirs {
        if books.len() >= MAX_BOOKS {
            break;
        }
        let dir_key = norm_path(&d.to_string_lossy());
        let key = format!("{root_key}\u{1f}{dir_key}");
        let fp = subtree_fingerprint(&d, 1);
        if let Some((lb, li)) = cache.lookup(&key, fp) {
            merge_cached_sub(books, ignored, lb, li);
            continue;
        }
        let mut lb = Vec::new();
        let mut li = Vec::new();
        walk(&d, root, 1, &mut lb, &mut li);
        cache.store(key, fp, lb.clone(), li.clone());
        merge_cached_sub(books, ignored, lb, li);
    }
}

pub(super) fn push_ignored(ignored: &mut Vec<Ignored>, full: &Path, name: &str, ext: &str, bytes: u64) {
    if ignored.len() >= MAX_IGNORED {
        return;
    }
    ignored.push(Ignored {
        path: native(full),
        name: name.to_string(),
        ext: ext.trim_start_matches('.').to_string(),
        bytes,
    });
}

/// 按 id 找书。`query` 可以是十进制字符串（前端传的就是这个）。
pub fn find<'a>(books: &'a [Book], query: &str) -> Option<&'a Book> {
    let q = query.trim();
    if q.is_empty() {
        return None;
    }
    // 先按 id 精确匹配（绝大多数情况）
    if let Ok(id) = q.parse::<u64>() {
        if let Some(b) = books.iter().find(|b| b.id == id) {
            return Some(b);
        }
    }
    // 兼容按路径查（现版 find 也支持）
    let nk = norm_path(q);
    books.iter().find(|b| norm_path(&b.path) == nk)
}

/// 哪些目录里的东西算「书」：`mangaRoot` + `sources`。
///
/// ⚠ **不含 `downloadRoot`**。2026-10-29 的幽灵书就是这么来的：扫的时候用了
/// 所有可读根，而下载落点是桌面 —— 于是桌面本身成了一本书（根上有张截图），
/// 桌面上那个文档 zip 又成一本归档书。「这两玩意咋混进来的？」。
/// 落点和缓存都是**写**的目标，不是书的来源。
pub fn scan_roots(cfg: &serde_json::Map<String, serde_json::Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(r) = cfg.get("mangaRoot").and_then(|v| v.as_str()).map(str::trim) {
        if !r.is_empty() {
            out.push(r.to_string());
        }
    }
    if let Some(serde_json::Value::Array(items)) = cfg.get("sources") {
        for it in items {
            match it {
                serde_json::Value::Object(m) => {
                    if let Some(p) = m.get("path").and_then(|v| v.as_str()) {
                        if !p.trim().is_empty() {
                            out.push(p.trim().to_string());
                        }
                    }
                }
                serde_json::Value::String(p) if !p.trim().is_empty() => {
                    out.push(p.trim().to_string());
                }
                _ => {}
            }
        }
    }
    out
}

/// 漫画库根目录下的**一级子目录名**（包括还是空的那几个）。
///
/// 为什么要单独给：分类在这套东西里就是目录层级，而"新建分类"建出来的是**空目录** ——
/// 只从书单里推分类的话，刚建好的那个永远不出现，用户会以为按钮没生效。
/// 只列一层、只列目录、跳过构建产物和隐藏目录（与扫描器同一套 SKIP_DIRS）。
pub fn cats(root: &Path) -> Vec<String> {
    let Ok(rd) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false) && !is_reparse(e))
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| !n.starts_with('.') && !SKIP_DIRS.contains(&n.to_lowercase().as_str()))
        .collect();
    out.sort_by(|a, b| media::natural_cmp(a, b));
    out
}

/// 书库根的归一化键（给缓存文件名用）。
pub fn cache_key(root: &Path) -> String {
    norm_path(&root.to_string_lossy())
}

/// 分类名合法性。**新建 / 改名 / 删除共用一套口径**，别三处各写一遍。
pub fn cat_name_error(name: &str) -> Option<String> {
    let n = name.trim();
    if n.is_empty() {
        return Some("分类名不能为空".into());
    }
    if n == "." || n == ".." {
        return Some("这个分类名不能用（不能是 . 或 ..）".into());
    }
    if n.chars()
        .any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
    {
        return Some("这个分类名不能用（不能带 \\ / : * ? \" < > |，也不要太长）".into());
    }
    if n.chars().count() > 60 {
        return Some("这个分类名不能用（不能带 \\ / : * ? \" < > |，也不要太长）".into());
    }
    None
}

/// 同名不覆盖：`书名 (2).zip`。
///
/// 搬分类时两边的书重名，直接覆盖等于把另一本删了。
pub fn unique_path(dst_dir: &Path, name: &str) -> PathBuf {
    let cand = dst_dir.join(name);
    if !cand.exists() {
        return cand;
    }
    let p = Path::new(name);
    let stem = p
        .file_stem()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|| name.to_string());
    let ext = p
        .extension()
        .map(|x| format!(".{}", x.to_string_lossy()))
        .unwrap_or_default();
    let mut i = 2u32;
    loop {
        let cand = dst_dir.join(format!("{stem} ({i}){ext}"));
        if !cand.exists() {
            return cand;
        }
        i += 1;
    }
}

/// 单路径 → 书列表（`/api/scan-one`）。
///
/// 归档文件按一个包算（含拆卷）；目录先按"它自己是一本"判，
/// 不像书再往下扫（外部目录可能装着好几本）。
pub fn scan_target(path: &Path) -> Vec<Book> {
    let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    if abs.is_file() {
        let name = abs
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let kind = media::arch_kind(&name);
        if kind.is_empty() {
            return Vec::new();
        }
        let entries = media::archive_entries(&abs);
        if entries.is_empty() && kind != "pdf" {
            return Vec::new();
        }
        let root = abs.parent().unwrap_or(Path::new(""));
        let parts = split_parts(&entries);
        if parts.len() > 1 {
            return parts
                .iter()
                .map(|(pn, a, b)| make_book(&abs, root, true, Some(&entries), Some((pn, *a, *b)), None))
                .collect();
        }
        return vec![make_book(&abs, root, true, Some(&entries), None, None)];
    }
    if !abs.is_dir() {
        return Vec::new();
    }
    // 目录里直接有图 → 它自己就是一本（和 walk 同一条判据）
    if has_direct_images(&abs) {
        return vec![make_book(&abs, &abs, false, None, None, None)];
    }
    scan(&abs).books
}

/// 这一层目录里有没有图片（不递归）。
pub(super) fn has_direct_images(dir: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return false;
    };
    for e in rd.flatten() {
        if e.file_type().map(|t| !t.is_dir()).unwrap_or(false) {
            let n = e.file_name().to_string_lossy().to_lowercase();
            if let Some(i) = n.rfind('.') {
                if media::IMAGE_EXTS.contains(&&n[i..]) {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let id = N.fetch_add(1, Ordering::SeqCst);
        let d = std::env::temp_dir().join(format!("mh-lib-{}-{}-{}", tag, std::process::id(), id));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// 一个能被 image_head_size 认出的最小 PNG（3×2）
    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut v = b"\x89PNG\r\n\x1a\n".to_vec();
        v.extend_from_slice(&[0, 0, 0, 13]);
        v.extend_from_slice(b"IHDR");
        v.extend_from_slice(&w.to_be_bytes());
        v.extend_from_slice(&h.to_be_bytes());
        v.extend_from_slice(&[8, 2, 0, 0, 0]);
        v
    }

    #[test]
    fn folder_with_images_is_one_book_and_stops_descending() {
        let root = tmp("book");
        let book = root.join("分类甲").join("作品一");
        fs::create_dir_all(book.join("第1话")).unwrap();
        fs::write(book.join("01.png"), png(3, 2)).unwrap();
        fs::write(book.join("02.png"), png(3, 2)).unwrap();
        // 子目录里的图不该被算进这本书，也不该被拆成另一本
        fs::write(book.join("第1话").join("x.png"), png(3, 2)).unwrap();

        let r = scan(&root);
        assert_eq!(
            r.books.len(),
            1,
            "应当只有一本：{:?}",
            r.books.iter().map(|b| &b.title).collect::<Vec<_>>()
        );
        let b = &r.books[0];
        assert_eq!(b.title, "作品一");
        assert_eq!(b.category, "分类甲");
        assert_eq!(b.total_images, 2, "只算直接子文件");
        assert_eq!(b.thumb_source, "local");
        assert!(!b.archive_file);
        assert_eq!(
            b.bytes,
            (png(3, 2).len() * 2) as u64,
            "目录书按图片字节求和"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn skip_dirs_are_ignored() {
        let root = tmp("skip");
        fs::create_dir_all(root.join("__pycache__")).unwrap();
        fs::write(root.join("__pycache__").join("a.png"), png(1, 1)).unwrap();
        let book = root.join("真书");
        fs::create_dir_all(&book).unwrap();
        fs::write(book.join("1.png"), png(1, 1)).unwrap();
        let r = scan(&root);
        assert_eq!(r.books.len(), 1);
        assert_eq!(r.books[0].title, "真书");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn book_at_root_has_empty_category() {
        let root = tmp("rootbook");
        fs::write(root.join("1.png"), png(1, 1)).unwrap();
        let r = scan(&root);
        assert_eq!(r.books.len(), 1);
        assert_eq!(r.books[0].category, "", "根下的书没有分类");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn vol_label_rules() {
        assert_eq!(vol_label("001_第2話"), "第2話");
        assert_eq!(vol_label("001"), "01");
        assert_eq!(vol_label("Ch.5"), "Ch.5");
        assert_eq!(vol_label("EP03"), "EP03");
        assert_eq!(vol_label("随便一个名字"), "随便一个名字");
    }

    #[test]
    fn split_parts_strips_common_outer_dir() {
        // 两层包装：书名/001_第1话/000.jpg
        let entries: Vec<String> = vec![
            "书名/001_第1話/000.jpg".into(),
            "书名/001_第1話/001.jpg".into(),
            "书名/002_第2話/000.jpg".into(),
            "书名/002_第2話/001.jpg".into(),
        ];
        let parts = split_parts(&entries);
        assert_eq!(parts.len(), 2, "应当拆成两话：{parts:?}");
        assert_eq!(parts[0].0, "001_第1話");
        assert_eq!(parts[0].1, 0);
        assert_eq!(parts[0].2, 2);
        assert_eq!(parts[1].1, 2);
        assert_eq!(parts[1].2, 4);
    }

    #[test]
    fn split_parts_keeps_single_vol_as_one_book() {
        let entries: Vec<String> = vec!["a/000.jpg".into(), "a/001.jpg".into()];
        assert!(split_parts(&entries).is_empty(), "只有一话就不拆");
        // 平铺的条目（没有子目录）也不拆
        let flat: Vec<String> = vec!["000.jpg".into(), "001.jpg".into()];
        assert!(split_parts(&flat).is_empty());
    }

    #[test]
    fn cached_scan_matches_full_scan_and_reuses_unchanged_subdirs() {
        let root = tmp("cached");
        for (cat, book) in [("分类甲", "书一"), ("分类乙", "书二")] {
            let d = root.join(cat).join(book);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("1.png"), png(1, 1)).unwrap();
        }
        let cache = SubScanCache::new();
        let r1 = scan_cached(&root, &cache);
        let r2 = scan_cached(&root, &cache);
        let full = scan(&root);
        assert_eq!(
            serde_json::to_value(&r1.books).unwrap(),
            serde_json::to_value(&full.books).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&r2.books).unwrap(),
            serde_json::to_value(&full.books).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&r1.ignored).unwrap(),
            serde_json::to_value(&full.ignored).unwrap()
        );
        assert_eq!(cache.stats(), (2, 2), "第二次扫描两个子目录均复用");

        let extra = root.join("分类甲").join("书一").join("2.png");
        fs::write(&extra, png(1, 1)).unwrap();
        let r3 = scan_cached(&root, &cache);
        assert_eq!(cache.stats(), (3, 3), "仅变化子目录重扫");
        let b = r3.books.iter().find(|b| b.title == "书一").unwrap();
        assert_eq!(b.total_images, 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sub_scan_cache_is_bounded() {
        let cache = SubScanCache::new();
        for i in 0..(SUB_SCAN_CACHE_CAP + 5) {
            cache.store(format!("k{i}"), i as u64, Vec::new(), Vec::new());
        }
        assert_eq!(cache.len(), SUB_SCAN_CACHE_CAP, "缓存容量必须封顶");
        assert!(!cache.is_empty());
        cache.clear();
        assert!(cache.is_empty());
    }
}

