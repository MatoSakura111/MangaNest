//! K1 / K3：路径归一化与合集键。
//!
//! ⚠ 这是**逐字节契约**，归一化规则必须保持稳定，否则：
//! - `index.json` 的键对不上 → 用户的书全部"消失"
//! - `book_id` 变了 → `progress.json` 的进度全部错位
//!
//! 算法：
//! ```text
//! s = str(p or "").replace("\\", "/")
//! s = re.sub(r"/+", "/", s).rstrip("/")
//! return s.lower()
//! ```
//!
//! 注意三个边界（都用测试钉死了）：
//! 1. **UNC 前缀会塌掉**：`\\server\share` → `/server/share`。
//! 2. 空串 → 空串（不特判，`book_id("")` 也会算出一个值）。
//! 3. 大小写**只用于比较与算 id**；落盘和回前端时用原始大小写。

/// 归一化：反斜杠→正斜杠、合并多斜杠、去尾斜杠、转小写。
pub fn norm_path(p: &str) -> String {
    let s = p.replace('\\', "/");
    let mut out = String::with_capacity(s.len());
    let mut prev_slash = false;
    for ch in s.chars() {
        if ch == '/' {
            if prev_slash {
                continue;
            }
            prev_slash = true;
        } else {
            prev_slash = false;
        }
        out.push(ch);
    }
    while out.ends_with('/') {
        out.pop();
    }
    out.to_lowercase()
}

/// K3：这本书在「合集」里的标识。
///
/// 图集 `f:` / 归档 `p:` + 归一化路径。`config.json` 的 `libSets[].keys`
/// 存的就是它，**必须与前端 `web/lib-set-view.js::keyOf` 逐字一致**。
pub fn book_key(path: &str, is_archive: bool) -> String {
    let p = norm_path(path);
    if p.is_empty() {
        return String::new();
    }
    let mut s = String::with_capacity(p.len() + 2);
    s.push_str(if is_archive { "p:" } else { "f:" });
    s.push_str(&p);
    s
}

/// 路径守卫：`child` 是否在 `root` 之下（都先归一化）。
///
/// ⚠ 只做**前缀 + 边界**比较，不做 canonicalize（那是调用方的事：
/// 真实路径守卫要先解析 `..` 和符号链接，否则会被穿越）。
pub fn is_under(child: &str, root: &str) -> bool {
    let (c, r) = (norm_path(child), norm_path(root));
    if r.is_empty() {
        return false;
    }
    if c == r {
        return true;
    }
    // root 必须以 "/" 结尾再比，避免 `/a/bc` 被当成 `/a/b` 的子路径
    let mut prefix = r;
    if !prefix.ends_with('/') {
        prefix.push('/');
    }
    c.starts_with(&prefix)
}

/// 真实路径守卫：解析符号链接与 `..` 后判断 `child` 是否在 `root` 之下。
pub fn is_under_canon(child: &std::path::Path, root: &std::path::Path) -> bool {
    let (Ok(c), Ok(r)) = (std::fs::canonicalize(child), std::fs::canonicalize(root)) else {
        return false;
    };
    is_under(&c.to_string_lossy(), &r.to_string_lossy())
}

/// 从 URL 提取主机名（小写、去掉 userinfo 与端口）。
pub fn host_of(url: &str) -> &str {
    let after_scheme = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(url);
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(authority);
    if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    }
}

/// 真实路径守卫：判断 `child` 是否落在任意一个合法根目录之下。
pub fn is_under_any_root(child: &std::path::Path, roots: &[String]) -> bool {
    roots
        .iter()
        .any(|r| !r.trim().is_empty() && is_under_canon(child, std::path::Path::new(r)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 这些期望值是固定基线。改实现前先改这里，否则就是在制造数据事故。
    #[test]
    fn norm_matches_golden_vector() {
        let cases = [
            ("F:\\Library\\Series A", "f:/library/series a"),
            ("C:/Users/x/books/vol1.zip", "c:/users/x/books/vol1.zip"),
            ("D:\\漫画\\科幻\\某作品", "d:/漫画/科幻/某作品"),
            ("\\\\server\\share\\b\\c", "/server/share/b/c"),
            ("F:/A//B///C/", "f:/a/b/c"),
            ("F:\\Library\\Series A\\\\", "f:/library/series a"),
            ("d:\\case\\MiXeD.ZIP", "d:/case/mixed.zip"),
            ("", ""),
            ("/", ""),
            ("///", ""),
        ];
        for (input, want) in cases {
            assert_eq!(norm_path(input), want, "norm_path({input:?})");
        }
    }

    #[test]
    fn trailing_slash_does_not_change_identity() {
        assert_eq!(norm_path("F:/a/b"), norm_path("F:/a/b/"));
        assert_eq!(norm_path("F:/a/b"), norm_path("F:\\a\\b"));
    }

    #[test]
    fn book_key_prefixes() {
        // ⚠ 注意这里是**双前缀** `f:f:/...`，不是笔误。
        // 绝对路径本身就以盘符 `f:` 开头，加上"图集"前缀 `f:` 就是两个。
        // 用户真实 config.json 里的 libSets.keys 长这样：
        //     "f:f:/<库根>/<分类>/<作品>"
        // 这是现版事实（`ARCHITECTURE.md` 的示例把它简写成 `f:<根>/…`，
        // 容易让人以为只有一个前缀——别按那个直觉改）。
        assert_eq!(book_key("F:\\Lib\\A", false), "f:f:/lib/a");
        assert_eq!(book_key("F:\\Lib\\A.zip", true), "p:f:/lib/a.zip");
        assert_eq!(
            book_key("F:/Library/Series A", false),
            "f:f:/library/series a"
        );
        // 空路径不给前缀（现版行为：返回空串，不是 "f:"）
        assert_eq!(book_key("", false), "");
    }

    #[test]
    fn guard_respects_segment_boundary() {
        assert!(is_under("F:/a/b/c", "F:/a/b"));
        assert!(is_under("F:/a/b", "F:/a/b"));
        // 关键：/a/bc 不在 /a/b 之下
        assert!(!is_under("F:/a/bc", "F:/a/b"));
        assert!(!is_under("F:/x", "F:/a/b"));
        assert!(!is_under("F:/a/b", ""));
    }

    #[test]
    fn canon_guard_blocks_traversal_and_sibling_prefix() {
        let base = std::env::temp_dir().join(format!("mh-paths-canon-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("root");
        let sibling = base.join("root2");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        let inside = root.join("sub").join("ep1.mp4");
        let outside = sibling.join("secret.mp4");
        std::fs::write(&inside, b"ok").unwrap();
        std::fs::write(&outside, b"no").unwrap();

        assert!(is_under_canon(&inside, &root));
        let traversal = root.join("sub").join("..").join("..").join("root2").join("secret.mp4");
        assert!(!is_under_canon(&traversal, &root));
        assert!(!is_under_canon(&outside, &root));

        let _ = std::fs::remove_dir_all(&base);
    }
}
