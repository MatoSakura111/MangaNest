//! 最小 PDF 写入器：**只做一件事** —— 把一堆 JPEG 原样排成一页一页的 PDF。
//!
//! 为什么自己写而不引依赖：漫画 PDF 的 99% 就是"一页一张 JPEG 直塞"
//! （`/DCTDecode`），用 pdfium 那种渲染引擎等于为了写字拖进半个浏览器。
//! 只做「一页一张 JPEG 直塞」这一条路径，不引入渲染引擎。
//!
//! 支持的输入：**已经是 JPEG** 的字节（按通道数给 DeviceGray / DeviceRGB）。
//! 不是 JPEG、或有透明通道的 PNG，调用方要先走 `render::to_jpeg` 重编码 ——
//! PDF 的 `/ColorSpace` 只认 RGB/灰度，带 alpha 直接嵌进去会是黑底。
//!
//! 布局：图片按**像素 1:1** 铺满页面（1px = 1pt）。漫画阅读器全屏显示，
//! 放大率由阅读器算，这里不替它决定。

use std::io::{self, Write};

/// 统计写入字节数。xref 要的是**绝对偏移**，靠它一路上累。
struct Counting<W: Write> {
    inner: W,
    pos: u64,
}

impl<W: Write> Write for Counting<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.pos += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

pub struct PdfWriter<W: Write> {
    w: Counting<W>,
    /// 对象号 → 字节偏移（下标就是对象号；0 是空闲头，恒 0）
    offsets: Vec<u64>,
    /// 每页的 Page 对象号，按加入顺序
    pages: Vec<u64>,
    next: u64,
}

impl<W: Write> PdfWriter<W> {
    /// 开一个新 PDF。对象号 1 = Catalog（现在写），2 = Pages（`finish` 时写）。
    pub fn new(inner: W) -> io::Result<Self> {
        let mut w = Counting { inner, pos: 0 };
        w.write_all(b"%PDF-1.4\n")?;
        // 二进制标记：告诉解析器别当文本处理
        w.write_all(b"%\xE2\xE3\xCF\xD3\n")?;
        let mut me = Self {
            w,
            offsets: vec![0, 0, 0],
            pages: Vec::new(),
            next: 3,
        };
        me.offsets[1] = me.w.pos;
        me.w.write_all(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")?;
        Ok(me)
    }

    /// 加一页。`comps` 是 JPEG 的通道数（1 = 灰度，3 = YCbCr/RGB）。
    ///
    /// 回 `false` 表示这一页**不能**这么塞（通道不对 / 尺寸为 0），调用方要
    /// 先重编码 —— 别把它当成"写失败"。
    pub fn add_jpeg(&mut self, data: &[u8], w: u32, h: u32, comps: u8) -> io::Result<bool> {
        if !matches!(comps, 1 | 3) || w == 0 || h == 0 {
            return Ok(false);
        }
        if !data.starts_with(&[0xff, 0xd8, 0xff]) {
            return Ok(false);
        }
        let page_obj = self.next;
        let img_obj = self.next + 1;
        let cont_obj = self.next + 2;
        self.next += 3;

        let cs = if comps == 1 {
            "/DeviceGray"
        } else {
            "/DeviceRGB"
        };
        // Page：MediaBox 就是图片像素大小，Resources 里挂一张图
        self.begin_obj(page_obj)?;
        write!(
            self.w,
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] \
             /Resources << /XObject << /Im0 {img_obj} 0 R >> >> /Contents {cont_obj} 0 R >>\nendobj\n"
        )?;
        // Image XObject：JPEG 直塞
        self.begin_obj(img_obj)?;
        write!(
            self.w,
            "<< /Type /XObject /Subtype /Image /Width {w} /Height {h} \
             /ColorSpace {cs} /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            data.len()
        )?;
        self.w.write_all(data)?;
        self.w.write_all(b"\nendstream\nendobj\n")?;
        // Contents：铺满页面
        let content = format!("q\n{w} 0 0 {h} 0 0 cm\n/Im0 Do\nQ\n");
        self.begin_obj(cont_obj)?;
        write!(self.w, "<< /Length {} >>\nstream\n", content.len())?;
        self.w.write_all(content.as_bytes())?;
        self.w.write_all(b"endstream\nendobj\n")?;

        self.pages.push(page_obj);
        Ok(true)
    }

    pub fn len(&self) -> usize {
        self.pages.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pages.is_empty()
    }

    /// 收尾：写 Pages 对象 → xref → trailer。
    pub fn finish(mut self) -> io::Result<()> {
        if self.pages.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "一页都没有，不写空 PDF",
            ));
        }
        // 2 = Pages（编号预留，位置放最后；PDF 允许对象号与出现顺序不一致）
        self.offsets[2] = self.w.pos;
        let kids: Vec<String> = self.pages.iter().map(|n| format!("{n} 0 R")).collect();
        self.w.write_all(b"2 0 obj\n")?;
        write!(
            self.w,
            "<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n",
            kids.join(" "),
            self.pages.len()
        )?;

        let xref_off = self.w.pos;
        let n = self.next;
        write!(self.w, "xref\n0 {n}\n")?;
        self.w.write_all(b"0000000000 65535 f \n")?;
        for i in 1..n {
            let off = self.offsets.get(i as usize).copied().unwrap_or(0);
            write!(self.w, "{off:010} 00000 n \n")?;
        }
        write!(
            self.w,
            "trailer\n<< /Size {n} /Root 1 0 R >>\nstartxref\n{xref_off}\n%%EOF\n"
        )?;
        self.w.flush()
    }

    fn begin_obj(&mut self, no: u64) -> io::Result<()> {
        let idx = no as usize;
        if self.offsets.len() <= idx {
            self.offsets.resize(idx + 1, 0);
        }
        self.offsets[idx] = self.w.pos;
        write!(self.w, "{no} 0 obj\n")
    }
}

/// 从 JPEG 的 SOF 段读 `(宽, 高, 通道数)`。读不出回 `None`。
///
/// PDF 的 `/ColorSpace` 必须和 JPEG 的采样对上：3 通道写成 DeviceGray 会花屏。
pub fn jpeg_info(data: &[u8]) -> Option<(u32, u32, u8)> {
    if data.len() < 4 || !data.starts_with(&[0xff, 0xd8]) {
        return None;
    }
    let mut i = 2usize;
    while i + 3 < data.len() {
        if data[i] != 0xff {
            i += 1;
            continue;
        }
        let marker = data[i + 1];
        // 填充字节
        if marker == 0xff {
            i += 1;
            continue;
        }
        // 无长度的标记
        if matches!(marker, 0xd8 | 0xd9 | 0x01 | 0xd0..=0xd7) {
            i += 2;
            continue;
        }
        let len = u16::from_be_bytes([data[i + 2], data[i + 3]]) as usize;
        // SOF0..SOF15（跳过 DHT=C4 / JPG=C8 / DAC=CC）
        let is_sof = (0xc0..=0xcf).contains(&marker) && !matches!(marker, 0xc4 | 0xc8 | 0xcc);
        if is_sof {
            if i + 9 >= data.len() {
                return None;
            }
            let h = u16::from_be_bytes([data[i + 5], data[i + 6]]) as u32;
            let w = u16::from_be_bytes([data[i + 7], data[i + 8]]) as u32;
            let comps = data[i + 9];
            if w == 0 || h == 0 {
                return None;
            }
            return Some((w, h, comps));
        }
        if len < 2 {
            return None;
        }
        i += 2 + len;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一张纯色 JPEG（image crate 编码，标准 JFIF / 3 通道）。
    fn jpeg(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(w, h, image::Rgb(rgb));
        let mut out = Vec::new();
        let mut cur = std::io::Cursor::new(&mut out);
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut cur, image::ImageFormat::Jpeg)
            .unwrap();
        out
    }

    #[test]
    fn jpeg_info_reads_sof() {
        let d = jpeg(7, 5, [10, 20, 30]);
        assert_eq!(jpeg_info(&d), Some((7, 5, 3)));
        assert_eq!(jpeg_info(b"not a jpeg"), None);
        assert_eq!(jpeg_info(&d[..8]), None, "截断的头不该瞎猜");
    }

    #[test]
    fn writes_two_pages_and_our_own_reader_can_scan_them() {
        let a = jpeg(40, 60, [255, 0, 0]);
        let b = jpeg(30, 20, [0, 128, 255]);
        let mut buf = Vec::new();
        {
            let mut w = PdfWriter::new(&mut buf).unwrap();
            assert!(w.add_jpeg(&a, 40, 60, 3).unwrap());
            assert!(w.add_jpeg(&b, 30, 20, 3).unwrap());
            assert_eq!(w.len(), 2);
            w.finish().unwrap();
        }
        let text = String::from_utf8_lossy(&buf);
        assert!(text.starts_with("%PDF-1.4"));
        assert!(text.trim_end().ends_with("%%EOF"));
        assert!(text.contains("/Count 2"));
        assert_eq!(text.matches("/DCTDecode").count(), 2);
        assert!(text.contains("/MediaBox [0 0 40 60]"));
        assert!(text.contains("xref"));

        // 用我们自己的 PDF 扫描器读回来 —— 写得出、也读得回，才算数
        let pages = crate::media::pdf_scan_pages(&buf);
        assert_eq!(pages.len(), 2, "自己写的 PDF 自己扫不出两页");
        assert_eq!(pages[0].len as usize, a.len(), "第一页流长度应等于原 JPEG");
        assert!(!pages[0].flate, "直塞的 JPEG 没有 Flate 包裹");
    }

    #[test]
    fn rejects_non_jpeg_and_odd_channels() {
        let mut buf = Vec::new();
        let mut w = PdfWriter::new(&mut buf).unwrap();
        assert!(!w.add_jpeg(b"\x89PNG\r\n\x1a\n....", 10, 10, 3).unwrap());
        let d = jpeg(4, 4, [0, 0, 0]);
        assert!(!w.add_jpeg(&d, 4, 4, 4).unwrap(), "CMYK 不能硬塞");
        assert!(w.is_empty());
        assert!(w.finish().is_err(), "空 PDF 要明确报错，不写残文件");
    }
}
