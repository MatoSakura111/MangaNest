//! 极小 XML 取值器，只服务 S3 的回包。
//!
//! 为什么不用 `quick-xml`：我们只需要「取某个标签的文本」和「取某个标签包住的块」
//! 两件事，而 S3 的回包是机器生成的、结构极浅。引一个 XML 库要拖一棵依赖树，
//! 收益为零。
//!
//! **必须按本地名匹配**：S3 的回包带
//! `xmlns="http://s3.amazonaws.com/doc/2006-03-01/"`，很多客户端按字面量找
//! `Contents` 会一个都找不到 —— 现版 `s3.py` 的注释记着这个坑：
//! 桶里 1882 个对象，列表回 0，界面上写成「云端 0 本」。
//! 所以这里的比较一律先把 `ns:` 前缀切掉。
//!
//! 解不开就回空，**不 panic**：调用方会把「空」当成「列不出来」，
//! 而不是当成「桶里没有」—— 这两件事必须分开。

/// 从 `from` 开始找字节 `b`。
fn find_byte(hay: &[u8], from: usize, b: u8) -> Option<usize> {
    hay.get(from..)?.iter().position(|&x| x == b).map(|i| from + i)
}

/// 标签名（去掉命名空间前缀）。
fn local_name(raw: &[u8]) -> String {
    let s = String::from_utf8_lossy(raw);
    match s.rsplit_once(':') {
        Some((_, tail)) => tail.to_string(),
        None => s.to_string(),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Open,
    Close,
    Empty,
}

struct Tag {
    kind: Kind,
    local: String,
    /// 标签结束之后的位置（内容起点）。
    after: usize,
}

/// 解析 `at` 处的标签。不是标签（`<?` / `<!` / `</` 已处理）时回 None。
fn tag_at(xml: &[u8], at: usize) -> Option<Tag> {
    if xml.get(at) != Some(&b'<') {
        return None;
    }
    let mut i = at + 1;
    let close = xml.get(i) == Some(&b'/');
    if close {
        i += 1;
    }
    let name_start = i;
    while i < xml.len() {
        match xml[i] {
            b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n' => break,
            _ => i += 1,
        }
    }
    if i == name_start {
        return None;
    }
    let local = local_name(&xml[name_start..i]);
    // 跳过属性，找到 '>'（属性值里的 '>' 在 S3 回包里不存在）
    let gt = find_byte(xml, i, b'>')?;
    let self_closing = xml.get(gt.wrapping_sub(1)) == Some(&b'/');
    let kind = if close {
        Kind::Close
    } else if self_closing {
        Kind::Empty
    } else {
        Kind::Open
    };
    Some(Tag {
        kind,
        local,
        after: gt + 1,
    })
}

/// 处理 `<?xml ...?>` 与 `<!DOCTYPE ...>` 这类声明，返回声明之后的位置。
fn skip_decl(xml: &[u8], at: usize) -> Option<usize> {
    let second = *xml.get(at + 1)?;
    if second != b'?' && second != b'!' {
        return None;
    }
    if second == b'!' && xml.get(at + 2) == Some(&b'-') {
        // 注释：找到 -->
        let mut i = at + 4;
        while i + 2 < xml.len() {
            if xml.get(i..i + 3) == Some(&b"-->"[..]) {
                return Some(i + 3);
            }
            i += 1;
        }
        return Some(xml.len());
    }
    let end = find_byte(xml, at, b'>')?;
    Some(end + 1)
}

/// 所有 `<name>…</name>` 的内容切片（不含标签本身）。按文档顺序。
pub fn blocks<'a>(xml: &'a [u8], name: &str) -> Vec<&'a [u8]> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < xml.len() {
        if let Some(next) = skip_decl(xml, i) {
            i = next;
            continue;
        }
        let Some(tag) = tag_at(xml, i) else {
            match find_byte(xml, i + 1, b'<') {
                Some(n) => i = n,
                None => break,
            }
            continue;
        };
        if tag.kind != Kind::Open || tag.local != name {
            i = tag.after.max(i + 1);
            continue;
        }
        // 找配对的闭标签；同名嵌套要计数（S3 里没有，但别写成脆弱实现）
        let mut depth = 1usize;
        let mut j = tag.after;
        let mut inner_end = None;
        while j < xml.len() {
            let Some(t) = tag_at(xml, j) else {
                match find_byte(xml, j + 1, b'<') {
                    Some(n) => j = n,
                    None => break,
                }
                continue;
            };
            if t.local == name {
                match t.kind {
                    Kind::Open => depth += 1,
                    Kind::Close => {
                        depth -= 1;
                        if depth == 0 {
                            inner_end = Some(j);
                            j = t.after;
                            break;
                        }
                    }
                    Kind::Empty => {}
                }
            }
            j = t.after.max(j + 1);
        }
        let Some(end) = inner_end else { break };
        out.push(&xml[tag.after..end]);
        i = j;
    }
    out
}

/// XML 实体还原。S3 的 Key 里 `&` 是 `&amp;`，不还原就会去桶里找一个不存在的键。
pub fn unescape(raw: &[u8]) -> String {
    let s = String::from_utf8_lossy(raw);
    if !s.contains('&') {
        return s.trim().to_string();
    }
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'&' {
            // 按 UTF-8 边界推进
            let ch_len = utf8_len(bytes[i]);
            let end = (i + ch_len).min(bytes.len());
            out.push_str(&s[i..end]);
            i = end;
            continue;
        }
        let semi = match bytes[i..].iter().position(|&b| b == b';') {
            Some(off) if off <= 10 => i + off,
            _ => {
                out.push('&');
                i += 1;
                continue;
            }
        };
        let ent = &s[i + 1..semi];
        let rep = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => {
                if let Some(hex) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                    u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
                } else if let Some(dec) = ent.strip_prefix('#') {
                    dec.parse::<u32>().ok().and_then(char::from_u32)
                } else {
                    None
                }
            }
        };
        match rep {
            Some(c) => {
                out.push(c);
                i = semi + 1;
            }
            None => {
                out.push('&');
                i += 1;
            }
        }
    }
    out.trim().to_string()
}

fn utf8_len(b: u8) -> usize {
    if b < 0x80 {
        1
    } else if b >> 5 == 0b110 {
        2
    } else if b >> 4 == 0b1110 {
        3
    } else if b >> 3 == 0b11110 {
        4
    } else {
        1
    }
}

/// 取块内某个子标签的文本；没有就回空串。
pub fn text_of(block: &[u8], name: &str) -> String {
    blocks(block, name)
        .first()
        .map(|b| unescape(b))
        .unwrap_or_default()
}

/// 取文档里某个标签的文本（顶层用）。
pub fn text(xml: &[u8], name: &str) -> String {
    text_of(xml, name)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>mybucket</Name>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok+1/abc=</NextContinuationToken>
  <Contents>
    <Key>mh/123/p0001.jpg</Key>
    <Size>86016</Size>
  </Contents>
  <Contents>
    <Key>mh/123/a&amp;b.jpg</Key>
    <Size>7</Size>
  </Contents>
</ListBucketResult>"#;

    #[test]
    fn finds_blocks_despite_namespace() {
        let contents = blocks(LIST.as_bytes(), "Contents");
        assert_eq!(contents.len(), 2, "带 xmlns 也必须找得到 Contents");
        assert_eq!(text_of(contents[0], "Key"), "mh/123/p0001.jpg");
        assert_eq!(text_of(contents[0], "Size"), "86016");
    }

    #[test]
    fn unescapes_entities_in_keys() {
        let contents = blocks(LIST.as_bytes(), "Contents");
        assert_eq!(text_of(contents[1], "Key"), "mh/123/a&b.jpg");
    }

    #[test]
    fn reads_top_level_flags() {
        assert_eq!(text(LIST.as_bytes(), "IsTruncated"), "true");
        assert_eq!(text(LIST.as_bytes(), "NextContinuationToken"), "tok+1/abc=");
        assert_eq!(text(LIST.as_bytes(), "Nope"), "");
    }

    #[test]
    fn error_document() {
        let xml = br#"<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match</Message></Error>"#;
        assert_eq!(text(xml, "Code"), "SignatureDoesNotMatch");
    }

    #[test]
    fn handles_prefix_and_nesting() {
        let xml = b"<r><s3:Contents><s3:Key>a</s3:Key></s3:Contents></r>";
        let got = blocks(xml, "Contents");
        assert_eq!(got.len(), 1);
        assert_eq!(text_of(got[0], "Key"), "a");
    }

    #[test]
    fn malformed_never_panics() {
        for bad in [
            &b""[..],
            b"<Contents>",
            b"<Contents><Key>x</Key>",
            b"<<<>>>",
            b"<Contents/>",
            b"</Contents>",
        ] {
            let _ = blocks(bad, "Contents");
            let _ = text(bad, "Key");
        }
    }

    #[test]
    fn numeric_entities() {
        assert_eq!(unescape(b"&#65;&#x42;"), "AB");
        assert_eq!(unescape(b"a & b"), "a & b");
    }
}
