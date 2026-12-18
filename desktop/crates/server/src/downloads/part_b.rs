use super::*;

/// 书名 → 能当文件名用。Windows 还不许结尾带点或空格。
pub(super) fn safe_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if BAD_CHARS.contains(c) || (c as u32) < 32 {
                '_'
            } else {
                c
            }
        })
        .collect();
    let s = s.trim().trim_end_matches(['.', ' ']).to_string();
    // 按字符截，不按字节（中文一个字 3 字节，切字节会切出半个字）
    let s: String = s.chars().take(80).collect();
    if s.is_empty() {
        "未命名".to_string()
    } else {
        s
    }
}

/// 落点已存在时退一步（`书名 (2).zip`），**绝不覆盖**用户盘上已有的东西。
pub(super) fn free_path(base: &Path) -> PathBuf {
    if !base.exists() {
        return base.to_path_buf();
    }
    let stem = base
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let ext = base
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    let dir = base.parent().unwrap_or(Path::new("."));
    for i in 2..1000 {
        let p = dir.join(format!("{stem} ({i}){ext}"));
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{stem} (999){ext}"))
}

/// 页名 → 落盘文件名。zip 里的条目可能带子目录、pdf 的页名没有后缀，
/// 所以统一 basename + 按内容补后缀 + 重名加序号。
pub(super) fn page_name(used: &mut HashSet<String>, name: &str, idx: usize, data: &[u8]) -> String {
    let base = name
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string();
    let base = if base.is_empty() {
        format!("页 {}", idx + 1)
    } else {
        base
    };
    let (stem, ext) = match base.rfind('.') {
        Some(i) if i > 0 => (base[..i].to_string(), base[i..].to_lowercase()),
        _ => (base.clone(), sniff_ext(data).to_string()),
    };
    let mut cand = format!("{stem}{ext}");
    let mut n = 1;
    while !used.insert(cand.to_lowercase()) {
        n += 1;
        cand = format!("{stem} ({n}){ext}");
    }
    cand
}

/// 按内容认后缀（页名没有扩展名时用）。
pub(super) fn sniff_ext(data: &[u8]) -> &'static str {
    if data.starts_with(&[0xff, 0xd8, 0xff]) {
        ".jpg"
    } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        ".png"
    } else if data.starts_with(b"GIF8") {
        ".gif"
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        ".webp"
    } else if data.starts_with(b"BM") {
        ".bmp"
    } else {
        ".bin"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;

    #[test]
    fn safe_name_strips_windows_taboos() {
        assert_eq!(safe_name("Re:0/if"), "Re_0_if");
        assert_eq!(safe_name("结尾有点...  "), "结尾有点");
        assert_eq!(safe_name(""), "未命名");
        // 80 个字符截断（中文按字符，不按字节）
        let long = "漫".repeat(200);
        assert_eq!(safe_name(&long).chars().count(), 80);
    }

    #[test]
    fn free_path_never_overwrites() {
        let d = std::env::temp_dir().join(format!("mh-dl-free-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let a = d.join("书.zip");
        assert_eq!(free_path(&a), a, "不存在就用原名");
        std::fs::write(&a, b"x").unwrap();
        assert_eq!(free_path(&a), d.join("书 (2).zip"));
        std::fs::write(d.join("书 (2).zip"), b"x").unwrap();
        assert_eq!(free_path(&a), d.join("书 (3).zip"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn page_name_adds_suffix_and_dedupes() {
        let mut used = HashSet::new();
        let jpg = b"\xff\xd8\xff\xe0rest";
        assert_eq!(page_name(&mut used, "001", 0, jpg), "001.jpg");
        assert_eq!(page_name(&mut used, "001.jpg", 1, jpg), "001 (2).jpg");
        assert_eq!(page_name(&mut used, "sub/dir/002.png", 2, jpg), "002.png");
        let png = b"\x89PNG\r\n\x1a\n";
        assert_eq!(page_name(&mut used, "003", 3, png), "003.png");
    }

    #[test]
    fn refs_are_sorted_by_page_number() {
        let v = json!({"10": "r10", "2": "r2", "1": "", "3": "r3"});
        let got = refs_of(Some(&v));
        assert_eq!(
            got,
            vec![
                (2, "r2".to_string()),
                (3, "r3".to_string()),
                (10, "r10".to_string())
            ]
        );
    }

    // ---------------- 三种落地方式（真写盘） ----------------

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-dl-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn jpeg(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(w, h, image::Rgb([200, 120, 40]));
        let mut out = Vec::new();
        let mut cur = std::io::Cursor::new(&mut out);
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut cur, image::ImageFormat::Jpeg)
            .unwrap();
        out
    }

    /// 造一本"盘上的图集目录书"（3 页）。
    fn make_book_dir(root: &Path, name: &str) -> PathBuf {
        let d = root.join(name);
        std::fs::create_dir_all(&d).unwrap();
        for i in 1..=3 {
            std::fs::write(d.join(format!("{i:03}.jpg")), jpeg(40, 60)).unwrap();
        }
        d
    }

    fn new_state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let d = tmpdir(tag);
        let cfg = json!({"mangaRoot": "", "stores": []});
        std::fs::write(d.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            d.clone(),
            Arc::new(NullHost),
            Hub::real());
        (st, d)
    }

    async fn wait_done(dl: &Arc<Downloads>) {
        for _ in 0..600 {
            if !dl.snapshot()["running"].as_bool().unwrap_or(false) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("下载 12 秒还没跑完");
    }

    #[tokio::test]
    async fn writes_folder_zip_and_pdf_for_a_local_book() {
        let (state, d) = new_state("three");
        let lib = make_book_dir(&d.join("lib"), "书A");
        let out = d.join("out");
        let book = json!({"id": 7, "title": "书A", "path": lib.to_string_lossy()});

        for fmt in ["folder", "zip", "pdf"] {
            let (n, dup) =
                state
                    .downloads
                    .add(&[book.clone()], &out.to_string_lossy(), fmt, &state.index);
            assert_eq!(n, 1, "{fmt}");
            assert!(dup.is_empty());
            assert!(state.downloads.start(Arc::clone(&state)), "{fmt} 没起来");
            wait_done(&state.downloads).await;
            let snap = state.downloads.snapshot();
            let item = &snap["items"][0];
            assert_eq!(item["status"], "done", "{fmt}: {item}");
            assert_eq!(item["pages"], 3, "{fmt} 页数");
            let produced = PathBuf::from(item["out"].as_str().unwrap());
            assert!(produced.exists(), "{fmt} 没产出 {}", produced.display());

            match fmt {
                "folder" => {
                    let n = std::fs::read_dir(&produced).unwrap().count();
                    assert_eq!(n, 3, "图集目录里应有 3 页");
                }
                "zip" => {
                    let f = std::fs::File::open(&produced).unwrap();
                    let z = zip::ZipArchive::new(f).unwrap();
                    assert_eq!(z.len(), 3, "zip 里应有 3 个条目");
                    drop(z);
                }
                _ => {
                    let bytes = std::fs::read(&produced).unwrap();
                    let pages = mh_core::media::pdf_scan_pages(&bytes);
                    assert_eq!(pages.len(), 3, "PDF 里应有 3 页");
                    for p in &pages {
                        assert_eq!(p.len as usize, jpeg(40, 60).len(), "每页都是原 JPEG 直塞");
                    }
                }
            }
            state.downloads.clear_finished();
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn same_book_twice_is_skipped_not_duplicated() {
        let (state, d) = new_state("dup");
        let lib = make_book_dir(&d.join("lib"), "书B");
        let out = d.join("out");
        let book = json!({"id": 8, "title": "书B", "path": lib.to_string_lossy()});
        let (a, _) = state.downloads.add(
            &[book.clone()],
            &out.to_string_lossy(),
            "folder",
            &state.index,
        );
        assert_eq!(a, 1);
        let (b, dup) = state
            .downloads
            .add(&[book], &out.to_string_lossy(), "folder", &state.index);
        assert_eq!(b, 0, "同一本同一格式还在排队，不该再加一条");
        assert_eq!(dup, vec!["书B".to_string()]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn merged_zip_pdf_folder_combine_selected_books_into_one_output() {
        let (state, d) = new_state("merged");
        let a = make_book_dir(&d.join("lib"), "卷A");
        let b = make_book_dir(&d.join("lib"), "卷B");
        let out = d.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let books = vec![
            json!({"id": 11, "title": "卷A", "path": a.to_string_lossy()}),
            json!({"id": 12, "title": "卷B", "path": b.to_string_lossy()}),
        ];
        for fmt in ["zip", "pdf", "folder"] {
            let (n, dup) = state.downloads.add_merged(
                &books,
                &out.to_string_lossy(),
                fmt,
                &state.index,
                "合订本",
            );
            assert_eq!(n, 1, "{fmt}");
            assert!(dup.is_empty());
            assert!(state.downloads.start(Arc::clone(&state)), "{fmt} 没起来");
            wait_done(&state.downloads).await;
            let snap = state.downloads.snapshot();
            let item = &snap["items"][0];
            assert_eq!(item["status"], "done", "{fmt}: {item}");
            assert_eq!(item["pages"], 6, "{fmt} 页数应为两本之和");
            assert_eq!(item["merged"], true, "{fmt} 应标记为合并任务");
            let produced = PathBuf::from(item["out"].as_str().unwrap());
            assert!(produced.exists(), "{fmt} 没产出 {}", produced.display());
            if fmt == "folder" {
                assert!(produced.is_dir(), "合并 folder 应产出目录 {}", produced.display());
                assert!(produced
                    .to_string_lossy()
                    .ends_with("合订本"));
                let files: Vec<String> = std::fs::read_dir(&produced)
                    .unwrap()
                    .filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect();
                assert_eq!(files.len(), 6, "合并目录应有 6 页（两本各 3 页）：{files:?}");
                assert!(files.iter().any(|f| f.starts_with("00001")), "应连续编号：{files:?}");
                assert!(files.iter().any(|f| f.starts_with("00006")), "应连续编号：{files:?}");
            } else {
                assert!(produced
                    .to_string_lossy()
                    .ends_with(&format!("合订本.{fmt}")));
                if fmt == "zip" {
                    let z = zip::ZipArchive::new(std::fs::File::open(&produced).unwrap()).unwrap();
                    assert_eq!(z.len(), 6, "合并 zip 应有 6 页（两本各 3 页）");
                } else {
                    let bytes = std::fs::read(&produced).unwrap();
                    assert_eq!(
                        mh_core::media::pdf_scan_pages(&bytes).len(),
                        6,
                        "合并 PDF 应有 6 页"
                    );
                }
            }
            state.downloads.clear_finished();
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}

