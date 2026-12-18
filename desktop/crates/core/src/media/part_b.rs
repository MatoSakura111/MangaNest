use super::*;

/// 逐页扫出 PDF 里所有内嵌 JPEG。
///
/// 漫画 PDF 绝大多数是"一页一张 JPEG 直塞"（`/DCTDecode`），不引渲染引擎也能读；
/// 扫描一次拿到索引，之后每页只 seek 读那一段（115MB 的 PDF 翻页不用整份重读）。
///
/// **不认** JPX / CCITT / JBIG2：那些要真渲染引擎，宁可明说读不了。
pub fn pdf_scan_pages(data: &[u8]) -> Vec<PdfPage> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while let Some(off) = find_from(data, at, b"/DCTDecode") {
        at = off + 10;
        let Some(stream_at) = find_from(data, at, b"stream") else {
            break;
        };
        // "endstream" 里也含 "stream"：前一个字符是 'd' 就跳过
        if stream_at > 0 && data[stream_at - 1] == b'd' {
            at = stream_at + 6;
            continue;
        }
        // `/Filter [/FlateDecode /DCTDecode]` 里的 Flate 在 DCTDecode **之前**，
        // 所以要看**整个对象**的字典。但字典里可能有嵌套的 `<<`（DecodeParms），
        // 不能取最后一个 `<<` —— 用最近一个 `obj` 作为对象起点。
        let lo = off.saturating_sub(8192);
        let seg = &data[lo..stream_at];
        let start = seg
            .windows(3)
            .rposition(|w| w == b"obj")
            .map(|i| lo + i + 3)
            .unwrap_or(off);
        let dict = &data[start.min(off)..stream_at];
        let flate = find_from(dict, 0, b"/FlateDecode").is_some();
        let direct = pdf_direct_length(dict);
        let mut p = stream_at + b"stream".len();
        if data.get(p) == Some(&b'\r') {
            p += 1;
        }
        if data.get(p) == Some(&b'\n') {
            p += 1;
        }
        let Some(end) = find_from(data, p, b"endstream") else {
            break;
        };
        let mut e = end;
        while e > p && matches!(data[e - 1], b'\r' | b'\n') {
            e -= 1;
        }
        // `/Length` 是直接数字就用它（比 endstream 回退更准）；间接引用只能靠 endstream
        let len = direct
            .filter(|n| *n > 128 && (p + *n) <= data.len())
            .map(|n| n as usize)
            .unwrap_or(e - p);
        if len > 128 {
            let head = &data[p..p + 3.min(len)];
            // 非 Flate 的流必须直接是 JPEG；Flate 的读出来再验
            if flate || head == [0xff, 0xd8, 0xff] {
                out.push(PdfPage {
                    off: p as u64,
                    len: len as u64,
                    flate,
                });
            }
        }
        at = end + 9;
    }
    out
}

/// 对象字典里的 `/Length <数字>`（间接引用 `12 0 R` 回 `None`）。
pub(super) fn pdf_direct_length(dict: &[u8]) -> Option<usize> {
    let i = dict
        .windows(b"/Length".len())
        .rposition(|w| w == b"/Length")?;
    let rest = &dict[i + b"/Length".len()..];
    let s: Vec<u8> = rest
        .iter()
        .skip_while(|c| c.is_ascii_whitespace())
        .copied()
        .collect();
    let num: String = s
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .map(|b| *b as char)
        .collect();
    if num.is_empty() {
        return None;
    }
    let after: Vec<u8> = s[num.len()..]
        .iter()
        .skip_while(|c| c.is_ascii_whitespace())
        .copied()
        .collect();
    if after.first() == Some(&b'R') {
        return None; // 间接引用：长度在别处，交给 endstream
    }
    num.parse().ok()
}

/// 读文件并扫一遍（一本书扫一次就够；调用方应缓存结果）。
pub fn pdf_scan_file(path: &Path) -> Vec<PdfPage> {
    match std::fs::read(path) {
        Ok(data) => pdf_scan_pages(&data),
        Err(_) => Vec::new(),
    }
}

/// 按索引读出一页 JPEG（只读这一段，不整份加载）。
pub fn pdf_read_page(path: &Path, page: &PdfPage) -> Option<Vec<u8>> {
    use std::io::Read;
    use std::io::{Seek, SeekFrom};
    if page.len == 0 || page.len > 512 * 1024 * 1024 {
        return None;
    }
    let mut f = std::fs::File::open(path).ok()?;
    f.seek(SeekFrom::Start(page.off)).ok()?;
    let mut raw = vec![0u8; page.len as usize];
    f.read_exact(&mut raw).ok()?;
    let blob = if page.flate {
        let mut out = Vec::new();
        flate2::read::ZlibDecoder::new(&raw[..])
            .take(256 * 1024 * 1024)
            .read_to_end(&mut out)
            .ok()?;
        out
    } else {
        raw
    };
    if blob.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(blob)
    } else {
        None
    }
}

pub(super) fn find_from(hay: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if from >= hay.len() || needle.is_empty() {
        return None;
    }
    hay[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|i| from + i)
}

/// 把一个目录**直接子文件里的图片**打成一个 zip（整包上传用）。
///
/// 返回写了多少张。目录书在云端只有一个对象，页数由整包里的图片数决定。
/// 顺序走 `list_images` 的自然序 —— 与阅读器、逐页上传同一份口径。
pub fn zip_dir(src: &Path, dest: &Path) -> std::io::Result<usize> {
    use std::io::Write;
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = std::fs::File::create(dest)?;
    let mut zw = zip::ZipWriter::new(file);
    let stored_opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored);
    let deflate_opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let mut n = 0usize;
    for p in list_images(src) {
        let Some(name) = p.file_name().map(|s| s.to_string_lossy().to_string()) else {
            continue;
        };
        let low = name.to_ascii_lowercase();
        let opts = if low.ends_with(".jpg")
            || low.ends_with(".jpeg")
            || low.ends_with(".png")
            || low.ends_with(".webp")
            || low.ends_with(".gif")
        {
            stored_opts
        } else {
            deflate_opts
        };
        let data = std::fs::read(&p)?;
        zw.start_file(name, opts)
            .map_err(|e| std::io::Error::other(e.to_string()))?;
        zw.write_all(&data)?;
        n += 1;
    }
    zw.finish()
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_suffix_wins() {
        // 现版的坑：`.tar.gz` 用 splitext 只给 `gz`，整本书就消失了
        assert_eq!(arch_suffix("a/b.tar.gz"), ".tar.gz");
        assert_eq!(arch_kind("a/b.tar.gz"), "tar");
        assert_eq!(arch_kind("x.CBZ"), "zip");
        assert_eq!(arch_kind("x.pdf"), "pdf");
        assert_eq!(arch_kind("x.jpg"), "");
        assert!(!is_archive("x.jpg"));
    }

    #[test]
    fn natural_order_puts_numbers_right() {
        let mut v = vec!["10.jpg", "1.jpg", "2.jpg", "02.jpg"];
        v.sort_by(|a, b| natural_cmp(a, b));
        // 1 和 01/02 的次序按数值；10 必须在 2 后面
        let pos10 = v.iter().position(|x| x.starts_with("10")).unwrap();
        let pos2 = v.iter().position(|x| x.starts_with('2')).unwrap();
        assert!(pos2 < pos10, "2 必须排在 10 前面：{v:?}");
    }

    #[test]
    fn digits_sort_after_text() {
        // natkey 返回 (0,0,text) / (1,num,"")，元组比较里 1>0，
        // 所以纯数字名排在字母名**后面**
        assert_eq!(natural_cmp("1", "a"), Ordering::Greater);
        assert_eq!(natural_cmp("a", "1"), Ordering::Less);
        // 同类型内部仍按自然序
        assert_eq!(natural_cmp("2", "10"), Ordering::Less);
        assert_eq!(natural_cmp("a2", "a10"), Ordering::Less);
    }

    #[test]
    fn image_name_detection() {
        assert!(is_image_name("001.JPG"));
        assert!(is_image_name("x.webp"));
        // 只判后缀；隐藏文件由 `list_images` 负责过滤（职责分开）
        assert!(is_image_name(".hidden.jpg"));
        assert!(!is_image_name("readme.txt"));
        assert!(!is_image_name("jpg"), "光有后缀名不算");
    }

    #[test]
    fn pdf_page_count_matches_naive_rule() {
        let dir = std::env::temp_dir().join(format!("mh-pdf-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let f = dir.join("t.pdf");
        let body = b"%PDF-1.4\n1 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n\
2 0 obj\n<< /Type /Pages /Count 2 >>\nendobj\n\
3 0 obj\n<< /Type /Page >>\nendobj\n";
        std::fs::write(&f, body).unwrap();
        // `/Type /Pages` 不该被算进去
        assert_eq!(pdf_pages(&f), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod zip_tests {
    use super::*;

    #[test]
    fn zip_dir_packs_only_direct_images() {
        let dir = std::env::temp_dir().join(format!("mh-zipdir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("001.jpg"), b"a").unwrap();
        std::fs::write(dir.join("002.jpg"), b"b").unwrap();
        std::fs::write(dir.join("sub").join("003.jpg"), b"c").unwrap();
        let out = dir.join("out.zip");
        let n = zip_dir(&dir, &out).expect("应当打得出来");
        assert_eq!(n, 2, "子目录不算页（与阅读器同一口径）");
        let entries = archive_entries(&out);
        assert_eq!(entries, vec!["001.jpg".to_string(), "002.jpg".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod pack_cover_tests {
    use super::*;

    #[test]
    fn pdf_finds_the_first_embedded_jpeg() {
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe0];
        jpeg.extend_from_slice(&[0u8; 200]);
        let mut pdf = b"%PDF-1.4\n4 0 obj\n<< /Subtype /Image /Filter /DCTDecode /Length 204 >>\nstream\r\n".to_vec();
        pdf.extend_from_slice(&jpeg);
        pdf.extend_from_slice(b"\r\nendstream\nendobj\n");
        let got = pdf_first_jpeg(&pdf).expect("应当抠得到");
        assert!(got.starts_with(&[0xff, 0xd8, 0xff]));
        assert!(got.len() >= 200);
    }

    #[test]
    fn pdf_scan_finds_every_jpeg_page() {
        // 两个图像对象：第一个 /Length 是间接引用（12 0 R），第二个是直接值
        let j1 = {
            let mut v = vec![0xff, 0xd8, 0xff, 0xe0];
            v.extend(vec![0u8; 300]);
            v
        };
        let j2 = {
            let mut v = vec![0xff, 0xd8, 0xff, 0xe1];
            v.extend(vec![1u8; 400]);
            v
        };
        let mut pdf = b"%PDF-1.4\n".to_vec();
        pdf.extend_from_slice(
            b"1 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length 12 0 R >>\nstream\r\n",
        );
        pdf.extend_from_slice(&j1);
        pdf.extend_from_slice(b"\r\nendstream\nendobj\n");
        pdf.extend_from_slice(
            format!(
                "2 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length {} >>\nstream\n",
                j2.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&j2);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");

        let pages = pdf_scan_pages(&pdf);
        assert_eq!(pages.len(), 2, "两页都要扫到（endstream 不能被误当 stream）");
        assert_eq!(pages[0].flate, false);
        assert_eq!(&pdf[pages[0].off as usize..][..j1.len()], &j1[..]);
        assert_eq!(&pdf[pages[1].off as usize..][..j2.len()], &j2[..]);

        // 落盘后按页读，内容必须一字不差
        let dir = std::env::temp_dir().join(format!("mh-pdfscan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("t.pdf");
        std::fs::write(&f, &pdf).unwrap();
        let got = pdf_read_page(&f, &pages[1]).expect("第二页要读得出来");
        assert_eq!(got, j2);
        // 长度离谱的对象：不许 panic，回 None
        let bad = PdfPage { off: 0, len: u64::MAX, flate: false };
        assert!(pdf_read_page(&f, &bad).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdf_scan_ignores_non_jpeg_streams() {
        // Flate 编码的图：扫不出页，调用方会明说读不了
        let pdf = b"%PDF-1.4\n<< /Filter /FlateDecode /Length 10 >>\nstream\nabcdefghij\nendstream\n";
        assert!(pdf_scan_pages(pdf).is_empty());
    }

    #[test]
    fn pdf_without_dct_is_none() {
        let pdf = b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n";
        assert!(pdf_first_jpeg(pdf).is_none());
        assert!(pdf_first_jpeg(b"").is_none());
        assert!(pdf_first_jpeg(b"/DCTDecode").is_none(), "半个流不能崩");
    }

    #[test]
    fn zip_first_image_is_natural_sorted() {
        use std::io::Write;
        let mut buf: Vec<u8> = Vec::new();
        {
            let mut zw = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            let opts = zip::write::SimpleFileOptions::default();
            for (name, body) in [("p10.jpg", b"ten".as_slice()), ("p2.jpg", b"two".as_slice())] {
                zw.start_file(name, opts).unwrap();
                zw.write_all(body).unwrap();
            }
            zw.finish().unwrap();
        }
        let (name, data) = archive_first_image(&buf).expect("应当取到");
        assert_eq!(name, "p2.jpg", "自然序：p2 在 p10 前面");
        assert_eq!(data, b"two");
    }

    #[test]
    fn garbage_zip_is_none_not_panic() {
        assert!(archive_first_image(b"not a zip").is_none());
        assert!(archive_first_image(b"").is_none());
    }
}

#[cfg(test)]
mod zip_local_tests {
    use super::*;
    use std::io::Write;

    fn make_zip(name: &str, body: &[u8], deflate: bool) -> Vec<u8> {
        let mut buf: Vec<u8> = Vec::new();
        {
            let mut zw = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            let opts = if deflate {
                zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated)
            } else {
                zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Stored)
            };
            zw.start_file(name, opts).unwrap();
            zw.write_all(body).unwrap();
            zw.finish().unwrap();
        }
        buf
    }

    #[test]
    fn parses_stored_first_entry() {
        let body = b"hello world".repeat(10);
        let zip = make_zip("p0001.jpg", &body, false);
        let got = zip_first_local(&zip).expect("应当解析出来");
        assert_eq!(got.name, "p0001.jpg");
        assert_eq!(got.method, 0);
        assert_eq!(&zip[got.data_start..got.data_start + got.compressed], &body[..]);
    }

    #[test]
    fn parses_deflated_first_entry_and_inflates() {
        let body = b"abcdef".repeat(100);
        let zip = make_zip("p0001.jpg", &body, true);
        let got = zip_first_local(&zip).expect("应当解析出来");
        assert_eq!(got.method, 8);
        assert!(got.compressed < body.len(), "deflate 应当变小");
        let raw = &zip[got.data_start..got.data_start + got.compressed];
        assert_eq!(inflate_raw(raw).unwrap(), body);
    }

    #[test]
    fn rejects_zip64_or_descriptor_flags() {
        // 手工造一个 flags bit3 = 1 的头
        let mut head = vec![0u8; 30];
        head[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
        head[6..8].copy_from_slice(&0x0008u16.to_le_bytes());
        assert!(zip_first_local(&head).is_none());
        assert!(zip_first_local(b"not a zip").is_none());
        assert!(zip_first_local(b"").is_none());
    }
}

