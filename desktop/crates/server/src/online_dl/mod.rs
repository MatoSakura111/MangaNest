//! 在线漫画一键下载入库：前端逐页拉原图 → 后端校验暂存 → 齐页后原子出 zip。
//!
//! 暂存目录固定拆成 `meta/` 与 `pages/`；zip 只打 `pages/`（`media::zip_dir`），
//! 缺页绝不出包，最终 zip 先写同目录 `.part` 再原子改名。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};

use mh_core::store::s;
use mh_core::{atomic, media};

use crate::library_service::root_of;
use crate::state::AppState;

mod part_a;
mod part_b;
mod subs;
#[cfg(test)]
mod tests;

pub use part_a::*;
pub use part_b::*;
pub use subs::*;

/// 追问新账本文件读写锁：`post_subs` 与手动检查守卫全程串行，避免并发丢更新。
pub(crate) static SUBS_IO_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// 下载任务管理器（挂在 `AppState.online_dl`）。
pub struct OnlineDl {
    data_dir: PathBuf,
    jobs: Mutex<HashMap<String, Job>>,
    seq: AtomicU64,
}

impl OnlineDl {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            jobs: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(1),
        }
    }

    pub(crate) fn tmp_root(&self) -> PathBuf {
        self.data_dir.join("tmp").join("online_dl")
    }

    pub(crate) fn next_id(&self) -> String {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("od{secs}_{n}")
    }
}

#[derive(Clone)]
pub(crate) struct Job {
    pub(crate) id: String,
    pub(crate) source: String,
    pub(crate) comic_id: String,
    pub(crate) comic_title: String,
    pub(crate) chapter_id: String,
    pub(crate) chapter_title: String,
    pub(crate) chapter_index: u64,
    pub(crate) total: usize,
    /// 最终落点目录（已含 `<书名>` 子目录）。
    pub(crate) dest_dir: Option<PathBuf>,
    pub(crate) dir: PathBuf,
    pub(crate) pages: BTreeMap<usize, String>,
    /// running = 正在下载；paused = 暂停/取消保留进度，可续传。
    pub(crate) status: String,
}

impl Job {
    pub(crate) fn target_dir(&self, manga_root: &Path) -> PathBuf {
        match &self.dest_dir {
            Some(d) => d.clone(),
            None => online_root(manga_root, &self.comic_title),
        }
    }

    pub(crate) fn pages_dir(&self) -> PathBuf {
        self.dir.join("pages")
    }

    pub(crate) fn meta_path(&self) -> PathBuf {
        self.dir.join("meta").join("job.json")
    }
}

fn sanitize_raw(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim().trim_end_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        return "未命名".to_string();
    }
    let upper = trimmed.to_ascii_uppercase();
    let reserved = matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    );
    if reserved {
        format!("_{trimmed}")
    } else {
        trimmed
    }
}

/// 文件名净化：去掉 Windows 非法字符与保留名，空名回退「未命名」，上限 60 字（与前端一致）。
pub fn safe_name(raw: &str) -> String {
    sanitize_raw(raw).chars().take(60).collect()
}

fn safe_limit(raw: &str, max: usize) -> String {
    sanitize_raw(raw).chars().take(max).collect()
}

/// 从文本中提取「第N话/回/卷」的话号，返回去前导零的规范数字串。
pub fn chapter_no_in_text(text: &str) -> Option<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '第' {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < chars.len() && chars[j].is_whitespace() {
            j += 1;
        }
        let start = j;
        let mut dot = false;
        while j < chars.len() {
            let c = chars[j];
            if c.is_ascii_digit() {
                j += 1;
            } else if c == '.' && !dot {
                dot = true;
                j += 1;
            } else {
                break;
            }
        }
        let num: String = chars[start..j].iter().collect();
        if num.is_empty() || num == "." {
            i += 1;
            continue;
        }
        while j < chars.len() && chars[j].is_whitespace() {
            j += 1;
        }
        if j < chars.len() && matches!(chars[j], '话' | '話' | '回' | '卷') {
            if let Some(n) = normalize_num_str(&num) {
                return Some(n);
            }
        }
        i += 1;
    }
    None
}

/// 数字串规范化：去掉整数部分前导零，小数尾零去掉，非数字返回 None。
pub fn normalize_num_str(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() || !t.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    if t.matches('.').count() > 1 {
        return None;
    }
    let (int_part, frac_part) = match t.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (t, None),
    };
    if int_part.is_empty() && frac_part.map(|f| f.is_empty()).unwrap_or(true) {
        return None;
    }
    let trimmed_int = int_part.trim_start_matches('0');
    let head = if trimmed_int.is_empty() { "0" } else { trimmed_int };
    match frac_part {
        Some(f) => {
            let f2 = f.trim_end_matches('0');
            if f2.is_empty() {
                Some(head.to_string())
            } else {
                Some(format!("{head}.{f2}"))
            }
        }
        None => Some(head.to_string()),
    }
}

fn nums_equal(a: &str, b: &str) -> bool {
    if let (Some(x), Some(y)) = (normalize_num_str(a), normalize_num_str(b)) {
        if x == y {
            return true;
        }
        if let (Ok(fx), Ok(fy)) = (x.parse::<f64>(), y.parse::<f64>()) {
            return (fx - fy).abs() < 1e-9;
        }
        return false;
    }
    a.trim().eq_ignore_ascii_case(b.trim())
}

fn has_chapter_marker(title: &str) -> bool {
    chapter_no_in_text(title).is_some()
        || (title.starts_with('第') && title.chars().any(|c| matches!(c, '话' | '話' | '回' | '卷')))
}

/// 话标签：标题已含「第N话」就直接用标题，否则补上话号，避免重复拼两个「第…话」。
fn chap_label(index: u64, title: &str) -> String {
    let t = title.trim();
    if t.is_empty() {
        return format!("第{index}话");
    }
    if has_chapter_marker(t) {
        safe_limit(t, 24)
    } else {
        safe_limit(&format!("第{index}话 {t}"), 24)
    }
}

/// 一话 zip 文件名：`<书名 40字> <话标签 24字>.zip`（check/start/finish 共用同一规则）。
pub fn chapter_zip_name(comic_title: &str, index: u64, title: &str) -> String {
    let book = safe_limit(comic_title, 40);
    let label = chap_label(index, title);
    format!("{book} {label}.zip")
}

pub(crate) fn online_root(manga_root: &Path, comic_title: &str) -> PathBuf {
    manga_root.join("在线下载").join(safe_name(comic_title))
}

/// 统一解析最终落点目录：默认 `online_root`；用户选目录则校验白名单后在其下拼
/// `<safe_name(书名)>` 子目录，若最后一级已经是同名则不重复拼。check/start/finish 共用。
pub fn resolve_final_dir(
    cfg: &Map<String, Value>,
    manga_root: &Path,
    raw_dest: &str,
    comic_title: &str,
    data_dir: &Path,
) -> Result<PathBuf, String> {
    let raw = raw_dest.trim();
    if raw.is_empty() {
        return Ok(online_root(manga_root, comic_title));
    }
    let base = validate_dest_dir(cfg, manga_root, raw, data_dir)?;
    let safe = safe_name(comic_title);
    let last = base
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if !last.trim().is_empty() && last.trim().to_lowercase() == safe.to_lowercase() {
        return Ok(base);
    }
    Ok(base.join(safe))
}

/// 解析出的章节键信息（用于在新旧命名里找同一话已有 zip）。
pub(crate) struct ChapInfo<'a> {
    pub(crate) comic_title: &'a str,
    pub(crate) no: Option<&'a str>,
    pub(crate) index: u64,
    pub(crate) title: &'a str,
}

/// 扫描最终目录下属于本书该话的已有 zip：兼容旧格式 `{:04}_话名.zip` 与新格式
/// `<书名> 第N话....zip`，也兼容标题微调（加「精校」）后仍认同一话。
pub(crate) fn find_existing_chapter_zip(dir: &Path, info: &ChapInfo<'_>) -> Option<PathBuf> {
    let expected = chapter_zip_name(info.comic_title, info.index, info.title).to_lowercase();
    let wanted_no = info
        .no
        .and_then(normalize_num_str)
        .or_else(|| chapter_no_in_text(info.title));
    let book_prefix = format!("{} ", safe_limit(info.comic_title, 40).to_lowercase());
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.to_lowercase().ends_with(".zip") {
                continue;
            }
            files.push((name, e.path()));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, path) in &files {
        let lower = name.to_lowercase();
        if lower == expected {
            return Some(path.clone());
        }
        let stem = name.trim_end_matches(".zip").trim_end_matches(".ZIP");
        if let Some((head, _)) = stem.split_once('_') {
            if head.len() == 4 && head.chars().all(|c| c.is_ascii_digit()) {
                let idx_text = head.trim_start_matches('0');
                let idx_norm = if idx_text.is_empty() { "0" } else { idx_text };
                let idx_match = info.index.to_string() == idx_norm;
                let no_match = wanted_no
                    .as_deref()
                    .map(|w| nums_equal(w, idx_norm))
                    .unwrap_or(false);
                if idx_match || no_match {
                    return Some(path.clone());
                }
            }
        }
        if let Some(want) = wanted_no.as_deref() {
            let lower_stem = stem.to_lowercase();
            let tail = if let Some(rest) = lower_stem.strip_prefix(&book_prefix) {
                rest
            } else {
                lower_stem.as_str()
            };
            if let Some(found) = chapter_no_in_text(tail) {
                if nums_equal(&found, want) {
                    return Some(path.clone());
                }
            } else if let Some((_, after_book)) = stem.split_once(' ') {
                if let Some(found) = chapter_no_in_text(after_book) {
                    if nums_equal(&found, want) {
                        return Some(path.clone());
                    }
                }
            }
        }
    }
    None
}
