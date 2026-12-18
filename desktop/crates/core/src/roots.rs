//! 根目录校验（`backend/api_common.py::root_reject_reason` 的 Rust 版）。
//!
//! **为什么必须挡，而不是"选了就认"**：
//! `mangaRoot` 的语义是"这台设备上放漫画的那一层"。扫描器会把它的每个一级
//! 子目录当成分类、每个带图的目录当成一本书。指到 `C:\` 上，界面看到的是
//! 几百本"书"，真正想看的那几本淹在里面 —— 比报错更糟，因为它看着像成功了。
//!
//! ⚠ 只挡"明显是根"的那几个，**不猜他想选哪个子目录**（读不到就说不知道，
//! 不替用户改写路径）。

/// 设备/系统级的"根"。桌面上主要命中前两条，其余是安卓的（手机端同一份后端）。
const DEVICE_ROOTS: &[&str] = &[
    "/",
    "/storage",
    "/storage/emulated",
    "/storage/emulated/0",
    "/sdcard",
    "/mnt",
    "/mnt/sdcard",
    "/data",
    "/system",
    "/private",
];

/// 路径比较用的归一化：分隔符统一、去掉结尾的 `/`、转小写。
pub fn path_key(p: &str) -> String {
    let mut s = p.trim().replace('\\', "/");
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s.to_lowercase()
}

/// 能当根目录就回 `None`，不能就回一句人话。
pub fn reject_reason(path: &str) -> Option<String> {
    let raw = path.trim();
    if raw.is_empty() {
        return None;
    }
    let abs = std::path::absolute(raw).unwrap_or_else(|_| std::path::PathBuf::from(raw));

    // `C:\` 或 `/`：绝对路径没有父目录
    if abs.parent().is_none() {
        return Some("这是整个磁盘的根".into());
    }

    let key = path_key(&abs.to_string_lossy());
    if DEVICE_ROOTS.iter().any(|r| *r == key) {
        return Some("这是设备存储的根目录（里面装着相册、下载、其他应用的私有数据）".into());
    }

    if let Some(home) = home_dir() {
        if !home.is_empty() && key == home {
            return Some("这是用户主目录（桌面、下载、文档都在里面）".into());
        }
    }
    None
}

fn home_dir() -> Option<String> {
    std::env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("HOME").ok().filter(|s| !s.trim().is_empty()))
        .map(|s| path_key(&s))
}

/// `cacheRoot` 不许放在库目录里 —— 否则扫描器会把 `cache/manga/thumbs` 当成书。
///
/// 返回 `Err(原因)` 表示拒绝。
pub fn cache_root_conflict(cache: &str, library_roots: &[String]) -> Option<String> {
    let cache = cache.trim();
    if cache.is_empty() {
        return None;
    }
    let c = std::path::absolute(cache).ok()?;
    let c_key = path_key(&c.to_string_lossy());
    for r in library_roots {
        if r.trim().is_empty() {
            continue;
        }
        let Ok(rp) = std::path::absolute(r) else {
            continue;
        };
        let r_key = path_key(&rp.to_string_lossy());
        if r_key.is_empty() {
            continue;
        }
        // 前缀 + 段边界（不同盘符时 starts_with 自然是 false）
        let mut with_sep = r_key.clone();
        if !with_sep.ends_with('/') {
            with_sep.push('/');
        }
        if c_key == r_key || c_key.starts_with(&with_sep) {
            return Some(format!("缓存位置不能放在库目录里面（会被扫描器当成内容）：{r}"));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn rejects_disk_root() {
        let why = reject_reason("C:\\").expect("盘符根必须被拒");
        assert!(why.contains("整个磁盘的根"), "{why}");
    }

    #[test]
    fn allows_normal_folder() {
        assert!(reject_reason("F:/manga").is_none());
        assert!(reject_reason("D:\\books\\comics").is_none());
        assert!(reject_reason("").is_none(), "空值不拦（表示'不改'）");
    }

    #[test]
    fn path_key_is_comparable() {
        assert_eq!(path_key("F:\\Manga\\"), "f:/manga");
        assert_eq!(path_key("f:/manga"), "f:/manga");
        assert_eq!(path_key("/"), "/");
    }

    #[test]
    fn cache_inside_library_is_rejected() {
        let libs = vec!["F:/manga".to_string()];
        assert!(cache_root_conflict("F:/manga/cache", &libs).is_some());
        assert!(cache_root_conflict("F:/manga", &libs).is_some());
        assert!(cache_root_conflict("F:/other/cache", &libs).is_none());
        // 前缀相近但不是子目录
        assert!(cache_root_conflict("F:/manga2/cache", &libs).is_none());
    }

    #[test]
    fn root_itself_has_no_parent() {
        // Windows 上 `C:\` 的 parent 是 None（这正是"盘符根"的判据）
        assert!(Path::new("C:\\").parent().is_none());
        assert!(Path::new("C:\\foo").parent().is_some());
    }
}
