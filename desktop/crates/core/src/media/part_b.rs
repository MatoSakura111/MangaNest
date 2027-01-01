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
///
/// 流式扫描：`File` 分块读 + `seek` 定位，不再把整份 PDF 读进内存；
/// 结果语义与 [`pdf_scan_pages`] 逐页一致。
pub fn pdf_scan_file(path: &Path) -> Vec<PdfPage> {
    match PdfScanFile::open(path) {
        Some(mut scan) => scan.scan_pages(),
        None => Vec::new(),
    }
}

const PDF_SCAN_CHUNK: usize = 64 * 1024;

/// 只持有文件句柄与长度，按绝对偏移分块读写，不缓存整份文件。
struct PdfScanFile {
    file: std::fs::File,
    len: u64,
}

impl PdfScanFile {
    fn open(path: &Path) -> Option<Self> {
        let file = std::fs::File::open(path).ok()?;
        let len = file.metadata().ok()?.len();
        Some(Self { file, len })
    }

    fn read_at(&mut self, pos: u64, buf: &mut [u8]) -> usize {
        use std::io::{Read, Seek, SeekFrom};
        if buf.is_empty() || pos >= self.len {
            return 0;
        }
        if self.file.seek(SeekFrom::Start(pos)).is_err() {
            return 0;
        }
        let want = (self.len - pos).min(buf.len() as u64) as usize;
        let mut got = 0usize;
        while got < want {
            match self.file.read(&mut buf[got..want]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        got
    }

    fn byte_at(&mut self, pos: u64) -> Option<u8> {
        let mut b = [0u8; 1];
        (self.read_at(pos, &mut b) == 1).then_some(b[0])
    }

    fn head3(&mut self, pos: u64) -> Option<[u8; 3]> {
        let mut b = [0u8; 3];
        (self.read_at(pos, &mut b) == 3).then_some(b)
    }

    fn find_from(&mut self, from: u64, needle: &[u8]) -> Option<u64> {
        self.find_in_range(from, self.len, needle)
    }

    /// 在 `[from, end)` 里找第一次出现的位置（跨块命中不丢）。
    fn find_in_range(&mut self, from: u64, end: u64, needle: &[u8]) -> Option<u64> {
        let nlen = needle.len();
        let end = end.min(self.len);
        if nlen == 0 || from >= end || end - from < nlen as u64 {
            return None;
        }
        let chunk = PDF_SCAN_CHUNK.max(nlen);
        let mut buf = vec![0u8; chunk + nlen - 1];
        let mut carry = 0usize;
        let mut pos = from;
        let mut buf_start = from;
        loop {
            let want = (end - pos).min(chunk as u64) as usize;
            let n = if want == 0 {
                0
            } else {
                self.read_at(pos, &mut buf[carry..carry + want])
            };
            let total = carry + n;
            if total >= nlen {
                if let Some(i) = buf[..total].windows(nlen).position(|w| w == needle) {
                    return Some(buf_start + i as u64);
                }
            }
            if n == 0 || n < want || pos + n as u64 >= end {
                break;
            }
            pos += n as u64;
            let keep = (nlen - 1).min(total);
            buf.copy_within(total - keep..total, 0);
            buf_start = pos - keep as u64;
            carry = keep;
        }
        None
    }

    /// 在 `[start, end)` 里找最后一次出现的位置（从尾往前分块，带跨块重叠）。
    fn rfind_in_range(&mut self, start: u64, end: u64, needle: &[u8]) -> Option<u64> {
        let nlen = needle.len();
        let end = end.min(self.len);
        if nlen == 0 || end < start.saturating_add(nlen as u64) {
            return None;
        }
        let chunk = PDF_SCAN_CHUNK.max(nlen);
        let overlap = nlen - 1;
        let mut buf = vec![0u8; chunk];
        let mut hi = end;
        loop {
            let lo = hi.saturating_sub(chunk as u64).max(start);
            let size = (hi - lo) as usize;
            let n = self.read_at(lo, &mut buf[..size]);
            if n >= nlen {
                if let Some(i) = buf[..n].windows(nlen).rposition(|w| w == needle) {
                    return Some(lo + i as u64);
                }
            }
            if lo <= start {
                break;
            }
            let next_hi = lo + overlap as u64;
            if next_hi >= hi {
                break;
            }
            hi = next_hi;
        }
        None
    }

    /// 与 [`pdf_direct_length`] 同一口径，只读 `/Length` 后面的有限字节。
    fn direct_length_at(&mut self, from: u64, end: u64) -> Option<usize> {
        let mut cur = PdfByteCursor::new(self, from, end);
        let first = loop {
            match cur.next_byte() {
                Some(b) if b.is_ascii_whitespace() => continue,
                Some(b) => break b,
                None => return None,
            }
        };
        if !first.is_ascii_digit() {
            return None;
        }
        let mut num = String::new();
        num.push(first as char);
        let mut after_digits = None;
        while let Some(b) = cur.next_byte() {
            if b.is_ascii_digit() {
                num.push(b as char);
            } else if b.is_ascii_whitespace() {
                loop {
                    match cur.next_byte() {
                        Some(x) if x.is_ascii_whitespace() => continue,
                        Some(x) => {
                            after_digits = Some(x);
                            break;
                        }
                        None => break,
                    }
                }
                break;
            } else {
                after_digits = Some(b);
                break;
            }
        }
        if after_digits == Some(b'R') {
            return None;
        }
        num.parse().ok()
    }

    fn scan_pages(&mut self) -> Vec<PdfPage> {
        let mut out = Vec::new();
        let mut at = 0u64;
        while let Some(off) = self.find_from(at, b"/DCTDecode") {
            at = off + 10;
            let Some(stream_at) = self.find_from(at, b"stream") else {
                break;
            };
            if stream_at > 0 && self.byte_at(stream_at - 1) == Some(b'd') {
                at = stream_at + 6;
                continue;
            }
            let lo = off.saturating_sub(8192);
            let start = self
                .rfind_in_range(lo, stream_at, b"obj")
                .map(|i| i + 3)
                .unwrap_or(off);
            let dict_start = start.min(off);
            let flate = self
                .find_in_range(dict_start, stream_at, b"/FlateDecode")
                .is_some();
            let direct = self
                .rfind_in_range(dict_start, stream_at, b"/Length")
                .and_then(|i| self.direct_length_at(i + 7, stream_at));
            let mut p = stream_at + 6;
            if self.byte_at(p) == Some(b'\r') {
                p += 1;
            }
            if self.byte_at(p) == Some(b'\n') {
                p += 1;
            }
            let Some(end) = self.find_from(p, b"endstream") else {
                break;
            };
            let mut e = end;
            while e > p {
                match self.byte_at(e - 1) {
                    Some(b'\r') | Some(b'\n') => e -= 1,
                    _ => break,
                }
            }
            let len = match direct {
                Some(n)
                    if n > 128
                        && p.checked_add(n as u64)
                            .is_some_and(|stream_end| stream_end <= self.len) =>
                {
                    n as u64
                }
                _ => e - p,
            };
            if len > 128 {
                let head = self.head3(p);
                if flate || head == Some([0xff, 0xd8, 0xff]) {
                    out.push(PdfPage { off: p, len, flate });
                }
            }
            at = end + 9;
        }
        out
    }
}

/// 顺序读取文件一小段字节（供 `/Length` 解析用，不把字典整段读入内存）。
struct PdfByteCursor<'a> {
    scan: &'a mut PdfScanFile,
    pos: u64,
    end: u64,
    buf: [u8; 256],
    at: usize,
    fill: usize,
}

impl<'a> PdfByteCursor<'a> {
    fn new(scan: &'a mut PdfScanFile, from: u64, end: u64) -> Self {
        Self { scan, pos: from, end, buf: [0u8; 256], at: 0, fill: 0 }
    }

    fn next_byte(&mut self) -> Option<u8> {
        if self.at >= self.fill {
            if self.pos >= self.end {
                return None;
            }
            let want = (self.end - self.pos).min(self.buf.len() as u64) as usize;
            let n = self.scan.read_at(self.pos, &mut self.buf[..want]);
            if n == 0 {
                return None;
            }
            self.pos += n as u64;
            self.at = 0;
            self.fill = n;
        }
        let b = self.buf[self.at];
        self.at += 1;
        Some(b)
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
        assert_eq!(pdf_scan_file(&f), pages, "流式扫文件要与内存扫描一致");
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

#[cfg(test)]
mod pdf_stream_tests {
    use super::*;
    use std::io::Write;

    fn temp_pdf_path(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("mh-pdfstream-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("t.pdf")
    }

    fn jpeg_stream(seed: u8, len: usize) -> Vec<u8> {
        let mut v = vec![0xff, 0xd8, 0xff, 0xe0];
        for i in 0..len {
            v.push(seed.wrapping_add((i * 37 % 251) as u8));
        }
        v
    }

    fn zlib(raw: &[u8]) -> Vec<u8> {
        let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(raw).unwrap();
        enc.finish().unwrap()
    }

    /// 混合合成 PDF：直塞 JPEG（间接/直接 /Length）+ Flate 包 JPEG + 干扰流。
    fn mixed_pdf() -> (Vec<u8>, Vec<Vec<u8>>) {
        let j1 = jpeg_stream(1, 300);
        let j2 = jpeg_stream(17, 400);
        let j3 = zlib(&jpeg_stream(33, 900));
        let j4 = zlib(&jpeg_stream(99, 700));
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
        pdf.extend_from_slice(
            format!(
                "3 0 obj\n<< /Type /XObject /Subtype /Image /Filter [/FlateDecode /DCTDecode] /Length {} >>\nstream\r\n",
                j3.len()
            )
            .as_bytes(),
        );
        pdf.extend_from_slice(&j3);
        pdf.extend_from_slice(b"\r\nendstream\nendobj\n");
        pdf.extend_from_slice(
            b"4 0 obj\n<< /Type /XObject /Subtype /Image /Filter [/FlateDecode /DCTDecode] /Length 15 0 R >>\nstream\n",
        );
        pdf.extend_from_slice(&j4);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        pdf.extend_from_slice(
            b"5 0 obj\n<< /Filter /FlateDecode /Length 10 >>\nstream\nabcdefghij\nendstream\nendobj\n",
        );
        let junk = vec![0x42u8; 200];
        pdf.extend_from_slice(
            format!("6 0 obj\n<< /Filter /DCTDecode /Length {} >>\nstream\n", junk.len()).as_bytes(),
        );
        pdf.extend_from_slice(&junk);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        (pdf, vec![j1, j2, j3, j4])
    }

    #[test]
    fn pdf_scan_file_streams_same_result_as_in_memory() {
        let (pdf, streams) = mixed_pdf();
        let path = temp_pdf_path("mixed");
        std::fs::write(&path, &pdf).unwrap();
        let expected = pdf_scan_pages(&pdf);
        let got = pdf_scan_file(&path);
        assert_eq!(got.len(), 4, "4 张图页；Flate-only 与非 JPEG 的 DCT 流都要按旧口径过滤");
        assert_eq!(got, expected, "流式结果必须与内存参考实现逐页一致");
        assert!(!got[0].flate && !got[1].flate && got[2].flate && got[3].flate);
        for (idx, page) in got.iter().enumerate() {
            let start = page.off as usize;
            let end = start + page.len as usize;
            assert_eq!(&pdf[start..end], &streams[idx][..], "第 {idx} 页偏移/长度要指向原流");
        }
        let decoded = pdf_read_page(&path, &got[2]).expect("Flate 页要能解出来");
        assert_eq!(decoded, jpeg_stream(33, 900));
        // 不存在的文件与空文件：返回空，不崩
        assert!(pdf_scan_file(&path.with_file_name("missing.pdf")).is_empty());
        std::fs::write(&path, b"").unwrap();
        assert_eq!(pdf_scan_file(&path), pdf_scan_pages(b""));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn pdf_scan_file_handles_leading_garbage_and_chunk_boundary() {
        let (pdf, _) = mixed_pdf();
        let first_dct = find_from(&pdf, 0, b"/DCTDecode").unwrap();
        let first_stream = find_from(&pdf, first_dct + 10, b"stream").unwrap();
        let mut prefixes = vec![
            0usize,
            100,
            PDF_SCAN_CHUNK - first_dct - 3,
            PDF_SCAN_CHUNK - first_stream - 2,
            PDF_SCAN_CHUNK * 2 + 3,
        ];
        prefixes.sort_unstable();
        prefixes.dedup();
        let path = temp_pdf_path("garbage");
        for prefix_len in prefixes {
            let mut data = vec![b'X'; prefix_len];
            for (i, b) in data.iter_mut().enumerate() {
                *b = b'A' + (i % 26) as u8;
            }
            data.extend_from_slice(&pdf);
            std::fs::write(&path, &data).unwrap();
            let got = pdf_scan_file(&path);
            let expected = pdf_scan_pages(&data);
            assert_eq!(got, expected, "prefix_len={prefix_len} 时流式与内存结果不一致");
            assert_eq!(got.len(), 4);
            assert_eq!(got[0].off, expected[0].off, "偏移必须包含前置垃圾字节");
            assert!(got[0].off as usize >= prefix_len);
            let start = got[0].off as usize;
            assert_eq!(&data[start..start + 3], &[0xff, 0xd8, 0xff]);
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn pdf_scan_file_truncated_matches_reference_without_panic() {
        let (pdf, _) = mixed_pdf();
        let path = temp_pdf_path("trunc");
        let mut cuts: Vec<usize> = (0..=pdf.len()).step_by(5).collect();
        for needle in [
            b"/DCTDecode".as_slice(),
            b"stream".as_slice(),
            b"endstream".as_slice(),
            b"/Length".as_slice(),
        ] {
            let mut at = 0usize;
            while let Some(pos) = find_from(&pdf, at, needle) {
                for d in 0..=12 {
                    cuts.push((pos + d).min(pdf.len()));
                }
                cuts.push(pos.saturating_sub(1));
                at = pos + 1;
            }
        }
        cuts.sort_unstable();
        cuts.dedup();
        for cut in cuts {
            let truncated = &pdf[..cut];
            std::fs::write(&path, truncated).unwrap();
            let got = pdf_scan_file(&path);
            let expected = pdf_scan_pages(truncated);
            assert_eq!(got, expected, "截断到 {cut} 字节时流式结果应与内存参考一致");
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

