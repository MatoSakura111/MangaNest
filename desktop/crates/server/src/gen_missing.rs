//! `POST /api/library/gen_missing` —— 「生成缺失链接」。
//!
//! 场景：图**已经全传上去了**，只差 telegra.ph 页面（上传中途关了窗口、
//! 或者页面被删过）。这时重跑普通上传会在频道/桶里多出一整套图 —— 撤不回来，
//! 所以这条路的口径固定为「**一张都不重传**」：只拿账本里已有的引用拼页面。
//!
//! 前端挑「`full === true` 且还没有阅读页 `url`」的书调它（`lib-view/render.js` 的 `missingBooks()`），
//! 但入参不可信：混进没传完的书要退回完整模式（已传的页会跳过，只补缺的），
//! 而不是硬按"只建页"跑出一本页数为 0 的书。
//!
//! 现版 `api_books.h_gen_missing` 就三个字段：`books / queued / skipped`。

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use mh_core::paths::norm_path;

use crate::state::AppState;

use mh_core::store::s;

/// 一次「生成缺失链接」的分配结果。
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Plan {
    /// 图已经全在云端 → `mode=link`：只建页，一张都不重传
    pub link: Vec<Pick>,
    /// 还有页没传 → 退回 `mode=pages`：补传 + 建页
    pub upload: Vec<Pick>,
    /// 已经有阅读页 / 不在书库里
    pub skipped: usize,
}

/// 一本要排队的书 + 它该进哪个库。
///
/// **库必须从账本来**：一本书的页不能一半在 A 库、一半在 B 库（引用只在各自库里
/// 有效），队列发现有旧引用钉在别的库会直接判失败。现版 `jobs.add(linkable, mode="link")`
/// 不带 store，多库用户（默认库 ≠ 书的库）点「生成缺失链接」会全数报
/// 「这本书的图已经在『x』库里了」—— 真机验过，这里按账本分组入队才对。
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Pick {
    pub path: String,
    /// 空 = 还没传过 / 老记录没写库 → 交给 `store_for_path` 的路径规则
    pub store: String,
    /// 书名：入队时必须传给 `titles`，否则队列会拿路径尾段当书名
    /// （纯云端 `cloud:/<库>/<id>` 路径会把一串数字 ID 写成 Telegraph 页标题）。
    pub title: String,
}

/// 按书架合成结果分配每一本怎么跑。**纯函数**，对着现版口径写测试。
///
/// 判断"有没有链接"看合成后的 `pages`（`catalog::apply_rec` 直接摊平的账本字段），
/// 不另取一次账本 —— 两处口径分叉就会出"界面说有链接、这里说没有"。
pub(crate) fn plan(books: &[Value], folders: &[String]) -> Plan {
    let mut by_key: HashMap<String, &Value> = HashMap::new();
    for b in books {
        by_key.insert(norm_path(&s(b.get("path"))), b);
    }
    let mut out = Plan::default();
    for raw in folders {
        let Some(b) = by_key.get(&norm_path(raw)) else {
            out.skipped += 1; // 不在书库（删了、改名了、前端拿着旧列表）
            continue;
        };
        let path = s(b.get("path"));
        let has_pages = b
            .get("pages")
            .and_then(Value::as_array)
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        if path.is_empty() || has_pages {
            out.skipped += 1; // 已经有阅读页，再建就是重复页面
            continue;
        }
        let title = {
            let t = s(b.get("title")).trim().to_string();
            if !t.is_empty()
                && !t.starts_with("cloud:")
                && !t.chars().all(|ch| ch.is_ascii_digit())
            {
                t
            } else {
                path
                    .split('#')
                    .next()
                    .unwrap_or(&path)
                    .rsplit(|c| c == '/' || c == '\\')
                    .next()
                    .filter(|x| !x.is_empty() && !x.chars().all(|ch| ch.is_ascii_digit()))
                    .unwrap_or("云端上传记录")
                    .to_string()
            }
        };
        let pick = Pick {
            path,
            store: s(b.get("store")),
            title,
        };
        if b.get("full").and_then(Value::as_bool).unwrap_or(false) {
            out.link.push(pick);
        } else {
            out.upload.push(pick);
        }
    }
    out
}

/// 按「库 + 模式」分组入队。返回真正进队列的本数（已在队列里的不算）。
///
/// 分组而不是逐本 add：`Queue::add` 本身按路径去重、按批落盘，一次一个库
/// 也省得同一本重复计算 store。
pub(crate) fn enqueue(state: &AppState, cfg: &Map<String, Value>, plan: &Plan) -> usize {
    let mut titles = Map::new();
    for it in plan.link.iter().chain(plan.upload.iter()) {
        if !it.title.is_empty() {
            titles.insert(it.path.clone(), json!(it.title));
        }
    }
    let mut n = 0;
    for (mode, picks) in [("link", &plan.link), ("pages", &plan.upload)] {
        let mut by_store: std::collections::BTreeMap<String, Vec<String>> =
            std::collections::BTreeMap::new();
        for it in picks {
            by_store
                .entry(it.store.clone())
                .or_default()
                .push(it.path.clone());
        }
        for (store, paths) in by_store {
            n += state
                .queue
                .add(&paths, &titles, mode, &store, &Map::new(), cfg);
        }
    }
    n
}

/// 前端传的是 `book.path`；历史上误传过 `folder`（父目录），那会把整个分类
/// 当成一本书 —— 这里只认非空字符串，不替它猜。
fn folders_of(body: &Map<String, Value>) -> Vec<String> {
    body.get("folders")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub async fn post_gen_missing(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let folders = folders_of(&body);
    if folders.is_empty() {
        return axum::Json(json!({
            "ok": false, "error": "没给 folders（要 book.path，不是 folder）"
        }))
        .into_response();
    }

    let cfg = state.config();
    let books = crate::library_api::shelf(&state, &cfg).await;
    let p = plan(&books, &folders);
    if p.link.is_empty() && p.upload.is_empty() {
        return axum::Json(json!({
            "ok": false, "books": 0, "skipped": p.skipped,
            "error": "这些书要么已经有链接、要么不在书库里"
        }))
        .into_response();
    }

    // 队列里不许出现重复路径：这一批是"图已经传过"的书，重复点一次不该再排一遍
    let n = enqueue(&state, &cfg, &p);
    if n == 0 {
        // 现版这时也回上面那句"要么已经有链接"，但其实书是有链接的 ——
        // 一行都没进队列只可能是**已经在队列里**，照实说。
        return axum::Json(json!({
            "ok": false, "books": 0, "skipped": p.skipped,
            "error": "这些书已经在队列里了"
        }))
        .into_response();
    }

    let started = state.queue.start(Arc::clone(&state));
    // 现版不带 queue；这里带上（`/api/queue/*` 的统一约定），前端不读也无害
    axum::Json(json!({
        "ok": true,
        "books": n,
        "queued": n,
        "skipped": p.skipped,
        "started": started,
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use std::path::PathBuf;

    fn book(path: &str, full: bool, pages: Value) -> Value {
        json!({"path": path, "full": full, "pages": pages, "title": "x"})
    }

    fn paths(v: &[Pick]) -> Vec<String> {
        v.iter().map(|p| p.path.clone()).collect()
    }

    #[test]
    fn plan_splits_link_upload_and_skip() {
        let books = vec![
            book("F:/lib/已传完", true, json!([])),
            book("F:/lib/没传完", false, json!([])),
            book(
                "F:/lib/已有链接",
                true,
                json!([{"url": "https://telegra.ph/x"}]),
            ),
        ];
        let folders = vec![
            "F:/lib/已传完".to_string(),
            "F:/lib/没传完".to_string(),
            "F:/lib/已有链接".to_string(),
            "F:/lib/不在书架".to_string(),
        ];
        let got = plan(&books, &folders);
        assert_eq!(paths(&got.link), vec!["F:/lib/已传完".to_string()]);
        assert_eq!(paths(&got.upload), vec!["F:/lib/没传完".to_string()]);
        assert_eq!(got.skipped, 2, "有链接 + 不在书架都要跳过");
    }

    #[test]
    fn plan_matches_path_across_separators() {
        // 前端从 localStorage 里可能拿回反斜杠路径 —— 归一化后必须是同一本
        let books = vec![book("F:/lib/A", true, json!([]))];
        let got = plan(&books, &["F:\\lib\\A".to_string()]);
        assert_eq!(paths(&got.link), vec!["F:/lib/A".to_string()]);
        assert_eq!(got.skipped, 0);
    }

    #[test]
    fn plan_falls_back_to_folder_name_when_title_missing_or_cloud_path() {
        let books = vec![json!({
            "path": "F:/2077/manga/Screenshots", "full": true, "pages": [],
            "store": "main", "title": ""
        })];
        let got = plan(&books, &["F:/2077/manga/Screenshots".to_string()]);
        assert_eq!(got.link[0].title, "Screenshots");

        let books2 = vec![json!({
            "path": "cloud:/main/47729198387849", "full": true, "pages": [],
            "store": "main", "title": "47729198387849"
        })];
        let got2 = plan(&books2, &["cloud:/main/47729198387849".to_string()]);
        assert_eq!(got2.link[0].title, "云端上传记录", "纯数字 ID 不许直接当 Telegraph 页标题");
    }

    #[test]
    fn plan_uses_book_path_not_the_raw_input() {
        // 入参可能是 `F:\lib\A`，入队要用书架上那份规范路径（账本键就是它）
        let books = vec![book("F:/lib/A", true, json!([]))];
        let got = plan(&books, &["f:/lib//A/".to_string()]);
        assert_eq!(paths(&got.link), vec!["F:/lib/A".to_string()]);
    }

    #[test]
    fn plan_carries_the_store_from_the_ledger() {
        // 多库用户：默认库是 main，「这本书的图在 cloud」必须原样带下去，
        // 否则队列的跨库检查会判整本失败（现版就是这么挂的）
        let books = vec![json!({
            "path": "F:/lib/A", "full": true, "pages": [],
            "store": "cloud", "title": "x"
        })];
        let got = plan(&books, &["F:/lib/A".to_string()]);
        assert_eq!(got.link[0].store, "cloud");
    }

    /// 多库分组：同一批书分属两个库 → 队列项的 store 各归各位。
    /// 少了这一步，队列的跨库检查会把整本判失败（真机撞过）。
    #[test]
    fn enqueue_splits_by_ledger_store() {
        let dir = std::env::temp_dir().join(format!("mh-genenq-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = json!({
            "stores": [
                {"key": "main", "label": "Telegram", "provider": "telegram",
                 "botToken": "1:x", "chatId": "-1001"},
                {"key": "cloud", "label": "R2", "provider": "s3",
                 "endpoint": "https://d.example.com", "bucket": "b",
                 "accessKey": "b".repeat(32), "secretKey": "t", "prefix": "mh",
                 "publicBase": "https://pub.example.com"}
            ],
            "defaultStore": "main"
        });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            Hub::real());
        let cfg = state.config();

        let p = Plan {
            link: vec![
                Pick {
                    path: "F:/lib/A".into(),
                    store: "cloud".into(),
                    title: "纯云端补链接测试书名".into(),
                },
                Pick {
                    path: "F:/lib/B".into(),
                    store: "main".into(),
                    title: "B".into(),
                },
            ],
            upload: vec![Pick {
                path: "F:/lib/C".into(),
                store: String::new(),
                title: "C".into(),
            }],
            skipped: 0,
        };
        assert_eq!(enqueue(&state, &cfg, &p), 3);

        let snap = state.queue.snapshot();
        let items = snap
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let find = |n: &str| {
            items
                .iter()
                .find(|i| i.get("name").and_then(Value::as_str) == Some(n))
                .cloned()
                .unwrap_or(Value::Null)
        };
        assert_eq!(find("A")["store"], "cloud");
        assert_eq!(find("A")["mode"], "link");
        assert_eq!(find("A")["title"], "纯云端补链接测试书名", "入队书名必须走 titles，不能退化成路径尾段");
        assert_eq!(find("B")["store"], "main");
        assert_eq!(find("B")["mode"], "link");
        // 没写库（还没传过的书）→ 走路径规则，落到默认库
        assert_eq!(find("C")["store"], "main");
        assert_eq!(find("C")["mode"], "pages");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 直接打 handler：参数校验与"全跳"分支走真路由那一份代码。
    #[tokio::test]
    async fn handler_rejects_empty_and_all_skipped() {
        let dir = std::env::temp_dir().join(format!("mh-genmiss-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = json!({"mangaRoot": "", "stores": []});
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            Hub::real());

        let call = |body: Value| {
            let st = Arc::clone(&state);
            async move {
                let map = body.as_object().cloned().unwrap_or_default();
                let resp = post_gen_missing(axum::extract::State(st), axum::Json(map)).await;
                let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
                    .await
                    .unwrap();
                serde_json::from_slice::<Value>(&bytes).unwrap()
            }
        };

        let r = call(json!({"folders": []})).await;
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap_or("").contains("folders"));

        // 没配漫画库 → 书架是空的，任何路径都"不在书库里"，不能假装开始
        let r = call(json!({"folders": ["F:/lib/A"]})).await;
        assert_eq!(r["ok"], false);
        assert_eq!(r["books"], 0);
        assert_eq!(r["skipped"], 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
