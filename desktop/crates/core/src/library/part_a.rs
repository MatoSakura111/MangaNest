use super::*;

pub const SKIP_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".cloudpack",
    "__pycache__",
    "node_modules",
    "_internal",
    "$recycle.bin",
    "system volume information",
    ".idea",
    ".vscode",
];

pub const MAX_DEPTH: usize = 6;

pub const MAX_BOOKS: usize = 8000;

pub const MAX_IGNORED: usize = 200;

/// 认得出、但**读不了**的压缩包后缀。
pub const UNSUPPORTED_ARCH: &[&str] = &[".lzh", ".arj", ".z01"];

/// 话/章节标记：`第2話`、`Ch.5`、`EP03`。
///
/// `Option` 而不是 `expect`：这是个字面量正则，编译期不会失败；但万一将来
/// 有人改坏了，**退化行为是"认不出话标记"（不拆卷），而不是整进程崩**。
/// 拆卷是锦上添花，不该因为一条正则让书架打不开。
pub(super) static VOL_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    match Regex::new(
        r"(?i)(第\s*\d+(?:\.\d+)?[^\s/]{0,4}[話话章集回卷]|s\d{1,2}\s*e\d{1,3}|ch(?:apter)?\s*\.?\s*\d+(?:\.\d+)?|ep(?:isode)?\s*\.?\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*[話话章集回卷]|\b(?:sp|ova|oad)\d*\b|特别篇|特別篇)",
    ) {
        Ok(re) => Some(re),
        Err(e) => {
            tracing::error!(error = %e, "VOL_RE 编译失败：卷标记识别降级为关闭");
            None
        }
    }
});

/// 这个目录名是不是"话/章节"标记。
pub(super) fn is_vol(name: &str) -> bool {
    VOL_RE.as_ref().map(|re| re.is_match(name)).unwrap_or(false)
}

/// 一本书。字段名与现版 `_mk()` 的返回逐字一致（camelCase）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub id: u64,
    pub key: String,
    pub title: String,
    pub path: String,
    #[serde(rename = "archiveSrc")]
    pub archive_src: String,
    #[serde(rename = "archiveRange")]
    pub archive_range: Vec<usize>,
    pub folder: String,
    pub category: String,
    pub count: usize,
    pub total_images: usize,
    pub pages: Vec<Value>,
    pub uploaded: usize,
    pub local_exists: bool,
    pub disk_only: bool,
    pub cloud_only: bool,
    pub archive_file: bool,
    pub archive_kind: String,
    pub archive_ext: String,
    pub archive_count: usize,
    pub archive_images: usize,
    pub thumb_source: String,
    pub bytes: u64,
    pub mtime: i64,
}

/// 被跳过的文件（读不了 / 不是书），给书架顶上那条提示用。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ignored {
    pub path: String,
    pub name: String,
    pub ext: String,
    pub bytes: u64,
}

/// 扫描结果。
pub struct ScanResult {
    pub books: Vec<Book>,
    pub ignored: Vec<Ignored>,
}

/// 子目录名 → 卡片上那一小截。
///
/// `001_第2話` → `第2話`（序号丢掉）；`001` → `01`；`Ch.5` → `Ch.5`
pub(super) fn vol_label(name: &str) -> String {
    if let Some(m) = VOL_RE.as_ref().and_then(|re| re.captures(name)) {
        let s = m.get(1).map(|x| x.as_str()).unwrap_or("");
        let compact = s.split_whitespace().collect::<String>();
        if !compact.starts_with('第') {
            if let Some(last) = compact.chars().last() {
                if matches!(last, '話' | '话' | '章' | '集' | '回' | '卷') {
                    let rest = &compact[..compact.len() - last.len_utf8()];
                    if !rest.is_empty()
                        && rest.chars().all(|c| c.is_ascii_digit() || c == '.')
                        && rest.chars().any(|c| c.is_ascii_digit())
                    {
                        return rest.to_string();
                    }
                }
            }
        }
        return compact;
    }
    // ^[\(\[]?(\d{1,3})[\)\]]?[_\-\s.、]*
    let b = name.as_bytes();
    let mut i = 0usize;
    if i < b.len() && (b[i] == b'(' || b[i] == b'[') {
        i += 1;
    }
    let start = i;
    while i < b.len() && b[i].is_ascii_digit() && i - start < 3 {
        i += 1;
    }
    if i > start {
        let num: u32 = name[start..i].parse().unwrap_or(0);
        return format!("{num:02}");
    }
    name.to_string()
}

/// 归档条目 → `[(子目录名, from, to)]`。**少于 2 个话就不拆**（仍当一本书）。
///
/// 必须先剥**公共外层目录**：真实资源常常包两层
/// `书名/001_第1话/000.jpg`。只认第一层就永远只有 1 个目录 → 怎么都不拆。
pub fn split_parts(entries: &[String]) -> Vec<(String, usize, usize)> {
    if entries.is_empty() {
        return Vec::new();
    }
    // ⚠ 必须先落成 owned String：`e.replace()` 是临时值，
    // 直接 `.split()` 攒成 Vec<&str> 会引用它，函数一返回就失效（E0515）。
    let owned: Vec<String> = entries.iter().map(|e| e.replace('\\', "/")).collect();
    let segs: Vec<Vec<&str>> = owned
        .iter()
        .map(|s| {
            s.trim_start_matches("./")
                .trim_start_matches('/')
                .split('/')
                .collect::<Vec<_>>()
        })
        .filter(|x: &Vec<&str>| x.len() >= 2)
        .collect();
    if segs.is_empty() {
        return Vec::new();
    }

    let mut depth = 0usize;
    loop {
        let mut tops = std::collections::BTreeSet::new();
        for x in &segs {
            if x.len() <= depth + 1 {
                // 这一层已经到文件名了，没得再剥
                return Vec::new();
            }
            tops.insert(x[depth]);
        }
        if tops.len() != 1 {
            break;
        }
        depth += 1;
        if depth > 3 {
            return Vec::new();
        }
    }

    let mut spans: Vec<(String, usize, usize)> = Vec::new();
    for (i, x) in segs.iter().enumerate() {
        let d = x[depth].to_string();
        match spans.iter_mut().find(|(k, _, _)| *k == d) {
            Some((_, _, to)) => *to = i,
            None => spans.push((d, i, i)),
        }
    }

    let hits = spans.iter().filter(|(d, _, _)| is_vol(d)).count();
    if hits < 2 {
        return Vec::new();
    }
    spans.into_iter().map(|(d, a, b)| (d, a, b + 1)).collect()
}

/// 目录书：图片字节之和。**不能拿目录项大小**（Windows 上恒 4KB）。
pub(super) fn sum_bytes(files: &[PathBuf]) -> u64 {
    files
        .iter()
        .map(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0))
        .sum()
}

/// 路径的平台原生显示形态。
///
/// ⚠ 必须统一：命令行传进来的根可能是 `F:/x`，而 `join()` 之后变成
/// `F:/x\子目录`（混合分隔符）。路径拼接必须统一用 `\`，
/// 两边对不上就会"65 本全部对不上号"（实测踩过）。
pub(super) fn native(p: &Path) -> String {
    p.components()
        .collect::<PathBuf>()
        .to_string_lossy()
        .to_string()
}

pub(super) fn rel_of(root: &Path, p: &Path) -> String {
    p.strip_prefix(root)
        .map(|r| r.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| p.to_string_lossy().replace('\\', "/"))
}

pub(super) fn book_counts(
    path: &Path,
    is_archive: bool,
    kind: &str,
    entries: Option<&[String]>,
    part: Option<(&str, usize, usize)>,
    folder_count: usize,
) -> (usize, usize, usize) {
    if !is_archive {
        return (folder_count, 0, 0);
    }
    let available = match kind {
        "zip" | "tar" | "rar" | "7z" => entries
            .map(<[String]>::len)
            .unwrap_or_else(|| media::archive_entries(path).len()),
        "pdf" => media::pdf_pages(path),
        _ => 0,
    };
    let total = part.map_or(available, |(_, a, b)| b.saturating_sub(a));
    (total, 1, total)
}

pub(super) fn file_stats(path: &Path, is_archive: bool, folder_bytes: u64) -> (u64, i64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return (0, 0);
    };
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let bytes = if is_archive {
        meta.len()
    } else {
        folder_bytes
    };
    (bytes, modified)
}

/// 构造一本书。`entries` 是扫描时已经列好的归档条目；目录书直接复用扫描阶段从
/// `DirEntry::metadata()` 零额外系统调用算出的 `(folder_count, folder_bytes)`。
pub(super) fn make_book(
    path: &Path,
    root: &Path,
    is_archive: bool,
    entries: Option<&[String]>,
    part: Option<(&str, usize, usize)>,
    folder_info: Option<(usize, u64)>,
) -> Book {
    let raw = native(path);
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let stem = if is_archive {
        let lower = name.to_lowercase();
        let suf = media::arch_suffix(&lower);
        if !suf.is_empty() {
            name[..name.len() - suf.len()].to_string()
        } else {
            name.clone()
        }
    } else {
        name.clone()
    };

    let mut vpath = raw.clone();
    let mut title = stem;
    if let Some((pname, a, b)) = part {
        vpath = format!("{raw}#{pname}");
        title = format!("{title} {}", vol_label(pname));
        let _ = (a, b);
    }

    let folder = path.parent().map(native).unwrap_or_default();
    let rel = rel_of(root, path);
    let segs: Vec<&str> = rel
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    // 深度 >= 2 才算有分类；书直接躺在根下时 segs 只有自己这一层
    let category = if segs.len() >= 2 {
        segs[0].to_string()
    } else {
        String::new()
    };

    let kind = if is_archive {
        media::arch_kind(&raw)
    } else {
        ""
    };

    let (folder_count, folder_bytes) = if is_archive {
        (0, 0)
    } else if let Some(info) = folder_info {
        info
    } else {
        let imgs = media::list_images(path);
        let b = sum_bytes(&imgs);
        (imgs.len(), b)
    };

    let (total, acount, archive_images) =
        book_counts(path, is_archive, kind, entries, part, folder_count);
    let (bytes, mtime) = file_stats(path, is_archive, folder_bytes);

    Book {
        id: crate::book_id(&vpath),
        key: book_key(&vpath, is_archive),
        title,
        path: vpath,
        archive_src: if part.is_some() {
            raw.clone()
        } else {
            String::new()
        },
        archive_range: match part {
            Some((_, a, b)) => vec![a, b],
            None => Vec::new(),
        },
        folder,
        category,
        count: total,
        total_images: total,
        pages: Vec::new(),
        uploaded: 0,
        local_exists: true,
        disk_only: true,
        cloud_only: false,
        archive_file: is_archive,
        archive_kind: kind.to_string(),
        archive_ext: if is_archive {
            media::arch_suffix(&raw.to_lowercase())
                .trim_start_matches('.')
                .to_string()
        } else {
            String::new()
        },
        archive_count: acount,
        archive_images,
        thumb_source: if is_archive {
            "arch".into()
        } else {
            "local".into()
        },
        bytes,
        mtime,
    }
}

/// 扫一遍盘（支持目录，也支持单个归档文件作为独立附加路径）。
pub fn scan(root: &Path) -> ScanResult {
    scan_impl(root, None)
}

/// 带目录级缓存的扫描：根只读一层，未变子目录复用缓存，输出与 `scan` 一致。
pub fn scan_cached(root: &Path, cache: &SubScanCache) -> ScanResult {
    scan_impl(root, Some(cache))
}

fn scan_impl(root: &Path, cache: Option<&SubScanCache>) -> ScanResult {
    // 绝对化：相对根会让 `category`/`path` 全飘（现版同样先 abspath）
    let root_buf = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    let root = root_buf.as_path();
    let mut books: Vec<Book> = Vec::new();
    let mut ignored: Vec<Ignored> = Vec::new();
    if root.is_file() {
        let name = root
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let kind = media::arch_kind(&name);
        if !kind.is_empty() {
            let entries = media::archive_entries(root);
            let parent = root.parent().unwrap_or(root);
            if !entries.is_empty() || kind == "pdf" {
                let parts = split_parts(&entries);
                if parts.len() > 1 {
                    for (pn, a, b) in parts {
                        books.push(make_book(root, parent, true, Some(&entries), Some((&pn, a, b)), None));
                    }
                } else {
                    books.push(make_book(root, parent, true, Some(&entries), None, None));
                }
            }
        }
    } else if let Some(c) = cache {
        walk_root_incremental(root, c, &mut books, &mut ignored);
    } else {
        walk(root, root, 0, &mut books, &mut ignored);
    }
    // 现版：按 (分类, 标题自然序) 排；用 cached_key 避免 O(N log N) 次重复拆词分配
    books.sort_by_cached_key(|b| (b.category.clone(), media::natkey(&b.title)));
    ScanResult { books, ignored }
}

pub(super) fn handle_archives(
    mut archives: Vec<(String, PathBuf, String, u64)>,
    root: &Path,
    books: &mut Vec<Book>,
    ignored: &mut Vec<Ignored>,
) {
    archives.sort_by_cached_key(|(name, _, _, _)| media::natkey(name));
    for (name, full, ext, sz) in archives {
        let kind = media::arch_kind(&name);
        if !kind.is_empty() {
            let entries = media::archive_entries(&full);
            if entries.is_empty() && kind != "pdf" {
                push_ignored(ignored, &full, &name, &ext, sz);
                continue;
            }
            let parts = split_parts(&entries);
            if parts.len() > 1 {
                for (pn, a, b) in parts {
                    books.push(make_book(&full, root, true, Some(&entries), Some((&pn, a, b)), None));
                }
            } else {
                books.push(make_book(&full, root, true, Some(&entries), None, None));
            }
        } else {
            push_ignored(ignored, &full, &name, &ext, sz);
        }
    }
}

pub(super) fn walk_subdirs_parallel(
    subdirs: &[PathBuf],
    root: &Path,
    books: &mut Vec<Book>,
    ignored: &mut Vec<Ignored>,
) {
    let workers = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4)
        .min(subdirs.len());
    let chunk_sz = subdirs.len().div_ceil(workers);
    let chunks: Vec<&[PathBuf]> = subdirs.chunks(chunk_sz).collect();
    let partials: Vec<(Vec<Book>, Vec<Ignored>)> = std::thread::scope(|s| {
        let handles: Vec<_> = chunks
            .into_iter()
            .map(|ch| {
                s.spawn(move || {
                    let mut lb = Vec::new();
                    let mut li = Vec::new();
                    for d in ch {
                        walk(d, root, 1, &mut lb, &mut li);
                    }
                    (lb, li)
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    for (mut lb, li) in partials {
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
}

