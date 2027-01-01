//! 「这本书有哪些页、每页怎么读」—— 目录 / 归档 / PDF 三种来源的统一抽象。
//!
//! 从 `queue.rs` 抽出来的：**上传**（逐页把图推上云）和**下载**（逐页把图落到本地）
//! 必须用同一份页清单，否则同一本书上传 283 页、下载 282 页，用户对着数不上。
//! 阅读器 / 缩略图也吃这一份口径。
//!
//! PDF 单独一支：它没有"条目名"，只有页号 + 文件偏移。`pdf_scan_file` 会
//! **整份读一遍**，所以清单阶段只扫一次，之后每页 `pdf_read_page` 只 seek 读那一段
//! （115MB 的 PDF 翻 200 页不会重读 200 遍）。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use mh_core::library;
use mh_core::media;

/// 一页图的来源。
#[derive(Clone, Debug)]
pub enum Src {
    /// 目录书里的一个文件
    File(PathBuf),
    /// 归档（zip/tar/rar/7z）里的条目名
    Arch(String),
    /// PDF 的一页（偏移已算好，读时只 seek）
    Pdf(Arc<PdfRef>),
}

#[derive(Debug)]
pub struct PdfRef {
    pub path: PathBuf,
    pub page: media::PdfPage,
}

#[derive(Debug)]
pub struct PageRef {
    pub no: usize,
    pub name: String,
    pub src: Src,
}

/// 列出一本书的页清单。`range` 是分话书的 `[起, 止)`；`virtual_path` 带
/// `#<子目录>` 时（旧队列项没带 range）**现算一次** —— 不算的话这一话会把
/// 整个 zip 的 265 页全传一遍。
pub fn page_list(root: &str, range: &[usize], virtual_path: &str) -> Result<Vec<PageRef>, String> {
    let root_p = Path::new(root);
    if root_p.is_dir() {
        return Ok(media::list_images(root_p)
            .into_iter()
            .enumerate()
            .filter_map(|(i, p)| {
                Some(PageRef {
                    no: i + 1,
                    name: p.file_name()?.to_string_lossy().to_string(),
                    src: Src::File(p),
                })
            })
            .collect());
    }
    if !root_p.is_file() {
        return Err(format!("本地文件不在了：{virtual_path}"));
    }

    // PDF：没有条目名，只有页偏移。分话不适用于 PDF（`#` 只切 zip 里的子目录）。
    if media::arch_kind(root) == "pdf" {
        let pages = media::pdf_scan_file(root_p);
        if pages.is_empty() {
            return Err(format!("这个 PDF 里没有可读的图片：{root}"));
        }
        let path = root_p.to_path_buf();
        return Ok(pages
            .into_iter()
            .enumerate()
            .map(|(i, page)| PageRef {
                no: i + 1,
                name: format!("{:04}.jpg", i + 1),
                src: Src::Pdf(Arc::new(PdfRef {
                    path: path.clone(),
                    page,
                })),
            })
            .collect());
    }

    let mut entries = media::archive_entries(root_p);
    if entries.is_empty() {
        return Err(format!("这个归档里没有可读的图片：{root}"));
    }
    let mut rng = range.to_vec();
    if rng.len() != 2 && virtual_path.contains('#') {
        let want = virtual_path.split_once('#').map(|(_, b)| b).unwrap_or("");
        for (name, a, b) in library::split_parts(&entries) {
            if name == want {
                rng = vec![a, b];
                break;
            }
        }
    }
    if rng.len() == 2 && rng[1] > rng[0] {
        entries = entries[rng[0].min(entries.len())..rng[1].min(entries.len())].to_vec();
    }
    Ok(entries
        .into_iter()
        .enumerate()
        .map(|(i, name)| PageRef {
            no: i + 1,
            name: name.clone(),
            src: Src::Arch(name),
        })
        .collect())
}

/// 在 async worker 上执行同步磁盘/归档/PDF 阻塞工作时交回 tokio 的阻塞执行区，
/// 避免长时间占住 worker 线程；非多线程运行时与普通线程直接执行。
pub fn blocking_io<T>(f: impl FnOnce() -> T) -> T {
    match tokio::runtime::Handle::try_current() {
        Ok(h) if h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(f)
        }
        _ => f(),
    }
}

/// 读一页的原始字节。读不出回 `None`（**不报错**：一页坏不该让整本打不开）。
pub fn read_page(root: &str, src: &Src) -> Option<Vec<u8>> {
    blocking_io(|| match src {
        Src::File(p) => std::fs::read(p).ok(),
        Src::Arch(name) => media::archive_read(Path::new(root), name),
        Src::Pdf(r) => media::pdf_read_page(&r.path, &r.page),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-pages-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn folder_lists_images_in_natural_order() {
        let d = tmpdir("dir");
        for n in ["10.jpg", "2.jpg", "1.png", "封面.jpg"] {
            std::fs::write(d.join(n), b"x").unwrap();
        }
        let got = page_list(&d.to_string_lossy(), &[], "").unwrap();
        let names: Vec<&str> = got.iter().map(|p| p.name.as_str()).collect();
        // 口径：非数字开头的名字（"封面"）排在最前 —— 它是封面，不该埋在中间
        assert_eq!(names, vec!["封面.jpg", "1.png", "2.jpg", "10.jpg"]);
        assert_eq!(got[0].no, 1, "页号从 1 开始");
        assert!(matches!(got[0].src, Src::File(_)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn missing_file_says_so_in_plain_words() {
        let e = page_list("F:/nope/没有这本书", &[], "F:/nope/没有这本书").unwrap_err();
        assert!(e.contains("本地文件不在了"), "{e}");
    }

    #[test]
    fn split_range_cuts_the_archive() {
        // 用真 zip 造两话：a/1.jpg..2.jpg、b/1.jpg
        let d = tmpdir("split");
        let z = d.join("book.zip");
        {
            let f = std::fs::File::create(&z).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let o = zip::write::SimpleFileOptions::default();
            for n in ["001_第1話/1.jpg", "001_第1話/2.jpg", "002_第2話/1.jpg"] {
                use std::io::Write;
                w.start_file(n, o).unwrap();
                w.write_all(b"x").unwrap();
            }
            w.finish().unwrap();
        }
        let vp = format!("{}#002_第2話", z.to_string_lossy());
        let got = page_list(&z.to_string_lossy(), &[], &vp).unwrap();
        assert_eq!(
            got.len(),
            1,
            "只这一话：{:?}",
            got.iter().map(|p| &p.name).collect::<Vec<_>>()
        );
        let _ = std::fs::remove_dir_all(&d);
    }
}
