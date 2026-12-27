use super::*;

/// 落盘保留的字段。`pages`（telegra.ph 链接）**不存** —— 一整本几百条，
/// 重传后是新的，存了反而让人以为"上次建的页还在"。
pub(super) const KEEP: &[&str] = &[
    "path", "name", "title", "status", "error", "stage", "note", "count", "uploaded", "store",
    "mode", "move", "archiveFile", "archiveImages", "seconds", "range",
];

#[derive(Clone, Debug, Default)]
pub struct Item {
    pub id: u64,
    pub path: String,
    pub name: String,
    pub title: String,
    pub status: String,
    pub error: String,
    pub stage: String,
    pub note: String,
    pub count: usize,
    pub uploaded: usize,
    pub pages: Vec<String>,
    pub file_id: String,
    pub size: u64,
    pub archive_file: bool,
    pub archive_images: usize,
    pub seconds: f64,
    pub store: String,
    pub mode: String,
    pub range: Vec<usize>,
    pub mv: bool,
}

pub(super) static NEXT_ITEM_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

impl Item {
    pub(super) fn new(path: &str, title: &str) -> Self {
        let name = Path::new(path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| path.to_string());
        Self {
            id: NEXT_ITEM_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            path: path.to_string(),
            name,
            title: title.to_string(),
            status: "pending".to_string(),
            ..Default::default()
        }
    }

    pub(super) fn to_json(&self) -> Value {
        json!({
            "path": self.path,
            "name": self.name,
            "title": self.title,
            "status": self.status,
            "error": self.error,
            "stage": self.stage,
            "note": self.note,
            "count": self.count,
            "uploaded": self.uploaded,
            "pages": self.pages,
            "fileId": self.file_id,
            "size": self.size,
            "archiveFile": self.archive_file,
            "archiveImages": self.archive_images,
            "seconds": self.seconds,
            "store": self.store,
            "mode": self.mode,
            "range": self.range,
            "current": "",
            "move": self.mv,
        })
    }

    pub(super) fn to_disk(&self) -> Value {
        let mut m = Map::new();
        let all = self.to_json();
        for k in KEEP {
            if let Some(v) = all.get(*k) {
                let v = if *k == "status" && self.status == "running" {
                    json!("pending") // 重启后没有"正在跑"这回事
                } else {
                    v.clone()
                };
                m.insert((*k).to_string(), v);
            }
        }
        Value::Object(m)
    }
}

#[derive(Default)]
pub(super) struct Flags {
    pub(super) running: AtomicBool,
    pub(super) paused: AtomicBool,
    pub(super) cancel: AtomicBool,
}

pub(super) struct Progress {
    pub(super) root: String,
    pub(super) link_only: bool,
    pub(super) refs: Vec<PageRef>,
    pub(super) pf: BTreeMap<usize, String>,
    pub(super) names: BTreeMap<usize, String>,
    pub(super) pm: BTreeMap<usize, u64>,
    pub(super) total: usize,
    /// 进度暂存在 `moveFiles/moveNames/moveMsgIds`（搬家，或跨库重传还没提交）
    pub(super) staged: bool,
    /// 这是「搬家」：完成后要删源库
    pub(super) mv: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Done,
    Failed,
    Paused,
    Cancelled,
}
