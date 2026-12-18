//! telegra.ph 组页：切页、节点、URL（K11 的第一半，纯逻辑）。
//!
//! **这个文件不联网**。它只负责"把 1000 张图切成几页"，联网部分在 P3b。
//!
//! K11 的三条契约：
//!
//! 1. **图不存 telegra.ph**：页面里只有 `<img src="<上传拿到的 URL>">`。
//!    telegra.ph 只当"壳"，图片字节全在 Telegram / S3 上。
//! 2. **双闸门切页**：张数（`maxImagesPerPage`）与字节（`pageBudgetBytes`）同时生效。
//!    只看张数会在 file_id 很长时撞 64 KB 上限；只看字节会把 1000 张塞一页，
//!    手机打开要滚三分钟。
//! 3. **editPage 不改 URL**：补传/重排走 edit，页地址永远不变
//!    （前端存的书签、Telegraph 的分享链接都靠这条）。
//!
//! ⚠ 字节数必须按**现版的口径**算：`json.dumps(..., ensure_ascii=False)` 默认
//! 分隔符是 `", "` / `": "`（**带空格**）。serde_json 的 compact 格式没有空格，
//! 直接比会少算几字节/张，1000 张就差出 3 KB —— 在 64 KB 的边界上刚好翻车。

/// 页面 content 的字节上限（telegra.ph 硬限 64 KB）。
pub const MAX_CONTENT: usize = 64 * 1024;
/// 标题上限。
pub const MAX_TITLE: usize = 256;
/// 默认每页张数。
pub const DEFAULT_MAX_IMAGES: usize = 300;
/// 默认每页字节预算（留 1 KB 余量给 JSON 外壳）。
pub const DEFAULT_BUDGET: usize = 60 * 1024;
/// 字节预算的下限（再小就一页一张，没必要）。
const MIN_BUDGET: usize = 4096;

/// 一张 `figure` 节点除了 `src` 之外的固定字节数。
///
/// 口径：`{"tag": "figure", "children": [{"tag": "img", "attrs": {"src": ""}}]}`
/// 一共 69 字节（按带空格的 JSON 分隔符计）。
/// 标定方法：`figure("x")` 的带空格 JSON 是 70 字节 = 69 + 1。
const FIGURE_OVERHEAD: usize = 69;

/// 一张图的节点字节数（`src = base + file_id`）。
pub fn figure_bytes(file_id: &str, base: &str) -> usize {
    FIGURE_OVERHEAD + base.len() + file_id.len()
}

/// 整页 content 的字节数。
pub fn content_size(pairs: &[(usize, String)], base: &str) -> usize {
    let inner: usize = pairs
        .iter()
        .map(|(_, fid)| figure_bytes(fid, base))
        .sum::<usize>()
        // 节点之间的 ", "（n-1 个），外加外层 "[" "]"
        + pairs.len().saturating_sub(1) * 2
        + 2;
    inner
}

/// 把 `[(页码, file_id)]` 切成若干页。
///
/// 两个闸门同时生效；顺序与现版 `plan_chunks` 完全一致。
pub fn plan_chunks(
    pairs: &[(usize, String)],
    max_images: usize,
    budget: usize,
    base: &str,
) -> Vec<Vec<(usize, String)>> {
    let max_images = max_images.max(1);
    // 现版：`max(4096, min(budget or 61440, MAX_CONTENT - 1024))`
    let budget = budget
        .max(MIN_BUDGET)
        .min(MAX_CONTENT.saturating_sub(1024));

    let mut out: Vec<Vec<(usize, String)>> = Vec::new();
    let mut cur: Vec<(usize, String)> = Vec::new();
    let mut used = 0usize;

    for (n, fid) in pairs {
        // 一张 = 节点字节 + 2（节点间的 ", "）
        let one = figure_bytes(fid, base) + 2;
        if !cur.is_empty() && (cur.len() >= max_images || used + one > budget) {
            out.push(std::mem::take(&mut cur));
            used = 0;
        }
        cur.push((*n, fid.clone()));
        used += one;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// 页码 → 页面 URL。
pub fn page_url(path: &str) -> String {
    format!(
        "https://telegra.ph/{}",
        path.trim_start_matches('/')
    )
}

/// 标题裁剪：空标题给个默认，超长截断。
pub fn clip_title(title: &str) -> String {
    let t = title.trim();
    let t = if t.is_empty() { "MangaNest" } else { t };
    t.chars().take(MAX_TITLE).collect()
}

/// 一张图的 telegra.ph 节点：`<figure><img src=...></figure>`。
///
/// **图不存 telegra.ph**：`src` 指向上传拿到的地址（Worker / 桶的公开地址），
/// 页面只是个壳。所以换 Worker 域名只需重发页面，file_id 不用动。
pub fn figure(file_id: &str, base: &str) -> serde_json::Value {
    serde_json::json!({
        "tag": "figure",
        "children": [{"tag": "img", "attrs": {"src": format!("{base}{file_id}")}}]
    })
}

/// `[(页码, 引用)]` → 页面 content（数组）。
pub fn content_of(pairs: &[(usize, String)], base: &str) -> serde_json::Value {
    serde_json::Value::Array(pairs.iter().map(|(_, fid)| figure(fid, base)).collect())
}

/// 页面署名。用户没填就用频道名，再没有就用 MangaNest —— 别在页面上留空。
pub fn author_of(cfg: &serde_json::Map<String, serde_json::Value>) -> String {
    let s = |k: &str| {
        cfg.get(k)
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let name = s("telegraphAuthor");
    if !name.is_empty() {
        return name;
    }
    let ch = s("tgChannelId");
    let who = if ch.is_empty() {
        "MangaNest".to_string()
    } else {
        format!("MangaNest {}", ch.trim_start_matches('@'))
    };
    who.chars().take(128).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 期望值由标定脚本给出
    #[test]
    fn figure_bytes_match_baseline() {
        // figure("x") 的带空格 JSON 长度 = 70
        assert_eq!(figure_bytes("x", ""), 70);
        // 15 字符的 file_id → 84
        assert_eq!(figure_bytes("BQACAgQAAxkBAAI", ""), 84);
        // base 22 字节 + fid 1 → 92
        assert_eq!(figure_bytes("x", "https://api.example/i/"), 92);
    }

    #[test]
    fn chunk_by_image_count() {
        let pairs: Vec<(usize, String)> = (1..=1000)
            .map(|i| (i, format!("BQACAgQAAxkBAAI{i:02}")))
            .collect();
        let got = plan_chunks(&pairs, 300, 61440, "");
        assert_eq!(got.len(), 4, "1000 张 / 300 每页 = 4 页");
        let sizes: Vec<usize> = got.iter().map(Vec::len).collect();
        assert_eq!(sizes, vec![300, 300, 300, 100]);
        // 一张都不能丢
        let total: usize = sizes.iter().sum();
        assert_eq!(total, 1000);
    }

    #[test]
    fn chunk_by_small_count() {
        let pairs: Vec<(usize, String)> = (1..=10)
            .map(|i| (i, format!("BQACAgQAAxkBAAI{i:02}")))
            .collect();
        let got = plan_chunks(&pairs, 4, 61440, "");
        let sizes: Vec<usize> = got.iter().map(Vec::len).collect();
        assert_eq!(sizes, vec![4, 4, 2]);
    }

    #[test]
    fn chunk_by_byte_budget() {
        // 每张 87+2=89 字节，budget=4096 → 每页 46 张（47 张就超了）
        let pairs: Vec<(usize, String)> = (1..=100)
            .map(|i| (i, format!("BQACAgQAAxkBAAI{i:02}")))
            .collect();
        let got = plan_chunks(&pairs, 300, 4096, "");
        let sizes: Vec<usize> = got.iter().map(Vec::len).collect();
        assert_eq!(sizes, vec![46, 46, 8], "字节闸门：每页 46 张");
        // 每页实际字节都不许超过预算
        for c in &got {
            assert!(
                content_size(c, "") <= 4096,
                "页字节 {} 超预算",
                content_size(c, "")
            );
        }
    }

    #[test]
    fn budget_is_clamped_like_baseline() {
        let pairs: Vec<(usize, String)> = (1..=5).map(|i| (i, format!("f{i}"))).collect();
        // 预算太小 → 抬到 4096
        let tiny = plan_chunks(&pairs, 300, 100, "");
        assert_eq!(tiny.len(), 1, "预算被抬到 4096，5 张小图放得下");
        // 预算太大 → 压到 64KB-1KB
        let huge = plan_chunks(&pairs, 300, 10 * 1024 * 1024, "");
        assert_eq!(huge.len(), 1);
    }

    #[test]
    fn empty_input_gives_no_pages() {
        assert!(plan_chunks(&[], 300, 61440, "").is_empty());
    }

    #[test]
    fn title_rules() {
        assert_eq!(clip_title("  "), "MangaNest");
        assert_eq!(clip_title("  书名  "), "书名");
        let long = "あ".repeat(400);
        assert_eq!(clip_title(&long).chars().count(), MAX_TITLE, "超长要截");
    }

    #[test]
    fn url_join() {
        assert_eq!(page_url("Book-01-23"), "https://telegra.ph/Book-01-23");
        assert_eq!(page_url("/Book-01"), "https://telegra.ph/Book-01");
    }
}

#[cfg(test)]
mod content_tests {
    use super::*;

    #[test]
    fn content_nodes_point_at_uploaded_refs() {
        let pairs = vec![
            (1, "FILE1".to_string()),
            (2, "FILE2".to_string()),
        ];
        let got = content_of(&pairs, "https://w.dev/i/");
        let arr = got.as_array().expect("content 是数组");
        assert_eq!(arr.len(), 2);
        let src = arr[0]["children"][0]["attrs"]["src"]
            .as_str()
            .unwrap_or("");
        assert_eq!(src, "https://w.dev/i/FILE1");
    }

    /// 切页用的是**按标定值**算的字节数，而实际序列化是 compact。
    /// 只要实际字节 ≤ 标定值，就不会撞 telegra.ph 的 64KB 上限。
    #[test]
    fn real_json_is_never_bigger_than_the_calibrated_budget() {
        let pairs: Vec<(usize, String)> = (1..=50)
            .map(|i| (i, format!("BQACAgQAAxkBAAI{i:02}")))
            .collect();
        let base = "https://x.workers.dev/i/";
        let real = serde_json::to_string(&content_of(&pairs, base))
            .unwrap()
            .len();
        let calibrated = content_size(&pairs, base);
        assert!(
            real <= calibrated,
            "实际 {real} 字节 > 标定 {calibrated}，切页会算少"
        );
    }

    #[test]
    fn author_falls_back_to_channel_then_product() {
        let mut cfg = serde_json::Map::new();
        assert_eq!(author_of(&cfg), "MangaNest");
        cfg.insert("tgChannelId".into(), serde_json::json!("@mychan"));
        assert_eq!(author_of(&cfg), "MangaNest mychan");
        cfg.insert("telegraphAuthor".into(), serde_json::json!("某人"));
        assert_eq!(author_of(&cfg), "某人");
    }
}
