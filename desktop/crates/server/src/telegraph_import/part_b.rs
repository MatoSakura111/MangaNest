use super::*;

/// 三路并发搬页；返回 `(页号, 对象键)`，按页号排序。
pub(super) async fn copy_pages(
    state: &Arc<AppState>,
    drv: &Arc<dyn crate::cloud::Driver>,
    job: &str,
    bid: &str,
    srcs: Vec<String>,
) -> Vec<(usize, String)> {
    let total = srcs.len();
    let next = Arc::new(AtomicUsize::new(0));
    let okmap: Arc<Mutex<Vec<(usize, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let fails = Arc::new(AtomicUsize::new(0));
    let workers = 3.min(total.max(1));
    let mut hs = Vec::new();
    for _ in 0..workers {
        let st = Arc::clone(state);
        let dv = drv.clone();
        let jb = job.to_string();
        let b = bid.to_string();
        let list = srcs.clone();
        let nx = Arc::clone(&next);
        let ok = Arc::clone(&okmap);
        let bad = Arc::clone(&fails);
        hs.push(tokio::spawn(async move {
            loop {
                let i = nx.fetch_add(1, Ordering::SeqCst);
                if i >= list.len() {
                    break;
                }
                match fetch_one(&st, &dv, &list[i], &b, i + 1).await {
                    Ok(key) => ok
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push((i, key)),
                    Err(e) => {
                        bad.fetch_add(1, Ordering::SeqCst);
                        job_update(&jb, |o| {
                            o.insert(
                                "note".into(),
                                json!(e.chars().take(90).collect::<String>()),
                            );
                        });
                    }
                }
                let (done, good, fail) = {
                    let g = ok.lock().unwrap_or_else(|e| e.into_inner());
                    (
                        g.len() + bad.load(Ordering::SeqCst),
                        g.len(),
                        bad.load(Ordering::SeqCst),
                    )
                };
                job_update(&jb, |o| {
                    o.insert("done".into(), json!(done));
                    o.insert("ok".into(), json!(good));
                    o.insert("failed".into(), json!(fail));
                });
            }
        }));
    }
    for h in hs {
        let _ = h.await;
    }
    let mut v = okmap
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    v.sort_by_key(|(i, _)| *i);
    v
}

pub(super) async fn fetch_one(
    state: &Arc<AppState>,
    drv: &Arc<dyn crate::cloud::Driver>,
    url: &str,
    bid: &str,
    page: usize,
) -> Result<String, String> {
    let cfg = state.config();
    let tr = state.cloud.transport(&cfg, 40).await;
    let resp = tr
        .send(crate::cloud::HttpRequest {
            method: "GET".into(),
            url: url.to_string(),
            headers: vec![
                (
                    "user-agent".into(),
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                     (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
                        .into(),
                ),
                ("referer".into(), "https://telegra.ph/".into()),
                ("accept".into(), "image/avif,image/webp,image/*,*/*;q=0.8".into()),
            ],
            body: Vec::new(),
        })
        .await
        .map_err(|e| e.to_string())?;
    if !resp.ok() {
        return Err(format!("HTTP {}", resp.status));
    }
    if resp.body.is_empty() {
        return Err("空响应".into());
    }
    let jpg = mh_core::render::to_jpeg(&resp.body, 2560, 92)
        .ok_or_else(|| "转不了 JPEG".to_string())?;
    drv.put_page(jpg, bid, page, "").await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_paths() {
        assert_eq!(
            path_of_link("https://telegra.ph/Some-Book-11-23"),
            "Some-Book-11-23"
        );
        assert_eq!(path_of_link("http://telegra.ph/X-01-01"), "X-01-01");
        assert_eq!(path_of_link("telegra.ph/X-01-01"), "X-01-01");
        assert_eq!(path_of_link("https://telegra.ph/X?a=1#b"), "X");
        // 不是 telegra.ph
        assert_eq!(path_of_link("https://example.com/X"), "");
        assert_eq!(path_of_link(""), "");
        // 多段不是页面
        assert_eq!(path_of_link("https://telegra.ph/a/b"), "");
    }

    /// 只认 `<img>` 节点，保序，能钻 children。
    #[test]
    fn images_extracted_in_order() {
        let content = json!([
            {"tag":"p","children":["文字"]},
            {"tag":"figure","children":[
                {"tag":"img","attrs":{"src":"https://a/1.jpg"}},
                {"tag":"figcaption","children":["说明"]}
            ]},
            {"tag":"img","attrs":{"src":"https://a/2.jpg"}},
            {"tag":"p","children":[{"tag":"img","attrs":{"src":"  https://a/3.jpg  "}}]},
            {"tag":"img","attrs":{}},
        ]);
        let got = images_of(&content);
        assert_eq!(
            got,
            vec!["https://a/1.jpg", "https://a/2.jpg", "https://a/3.jpg"]
        );
    }

    /// 三路并发搬页：每页都要走「取图 → 转 JPEG → put_page」，键按页号回填。
    #[tokio::test]
    async fn copy_pages_uploads_every_page_in_order() {
        use crate::cloud::{
            BoxFut, Driver, DResult, HttpRequest, HttpResponse, Hub, PackRef, Transport, Usage,
        };
        use crate::host::NullHost;
        use std::sync::atomic::{AtomicUsize, Ordering as O};

        struct Tr;
        impl Transport for Tr {
            fn send<'a>(&'a self, _req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
                Box::pin(async {
                    Ok(HttpResponse {
                        status: 200,
                        body: PNG_1X1.to_vec(),
                    })
                })
            }
        }
        struct Drv {
            n: AtomicUsize,
        }
        impl Driver for Drv {
            fn key(&self) -> &str {
                "t"
            }
            fn label(&self) -> &str {
                "t"
            }
            fn provider(&self) -> &'static str {
                "s3"
            }
            fn public_base(&self) -> String {
                "https://x".into()
            }
            fn put_page<'a>(
                &'a self,
                data: Vec<u8>,
                book_id: &'a str,
                page_no: usize,
                _caption: &'a str,
            ) -> BoxFut<'a, DResult<String>> {
                assert!(data.starts_with(&[0xff, 0xd8, 0xff]), "上传前必须转成 JPEG");
                self.n.fetch_add(1, O::SeqCst);
                let k = format!("mh/{book_id}/p{page_no:04}.jpg");
                Box::pin(async move { Ok(k) })
            }
            fn put_pack<'a>(
                &'a self,
                _p: &'a std::path::Path,
                _b: &'a str,
                _t: &'a str,
            ) -> BoxFut<'a, DResult<PackRef>> {
                Box::pin(async { Err("测试不打包".into()) })
            }
            fn get_to<'a>(
                &'a self,
                _r: &'a str,
                _d: &'a std::path::Path,
            ) -> BoxFut<'a, DResult<u64>> {
                Box::pin(async { Ok(0) })
            }
            fn probe<'a>(&'a self) -> BoxFut<'a, (bool, Value)> {
                Box::pin(async { (true, json!({})) })
            }
            fn usage<'a>(&'a self) -> BoxFut<'a, Usage> {
                Box::pin(async { Usage::default() })
            }
        }

        let root = std::env::temp_dir().join(format!("mh-tgcopy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("data")).ok();
        std::fs::create_dir_all(root.join("web")).ok();
        let state = AppState::with_cloud(
            root.join("web"),
            root.join("data"),
            Arc::new(NullHost),
            Hub::with_transport(Arc::new(Tr)));
        let drv: Arc<dyn Driver> = Arc::new(Drv {
            n: AtomicUsize::new(0),
        });
        let srcs = vec![
            "https://a/1.png".to_string(),
            "https://a/2.png".to_string(),
            "https://a/3.png".to_string(),
        ];
        let got = copy_pages(&state, &drv, "job", "123", srcs).await;
        assert_eq!(got.len(), 3);
        assert_eq!(got[0].1, "mh/123/p0001.jpg");
        assert_eq!(got[1].1, "mh/123/p0002.jpg");
        assert_eq!(got[2].1, "mh/123/p0003.jpg");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 1×1 透明 PNG（转码测试的输入）。
    const PNG_1X1: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0,
        0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0x0a, 0x49, 0x44,
        0x41, 0x54, 0x78, 0x9c, 0x63, 0, 1, 0, 0, 5, 0, 1, 0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0,
        0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];

    /// 中间某一页失败时不能把后面的页往前挪：页号必须还是原图序号。
    #[test]
    fn book_record_keeps_original_page_numbers() {
        let ok = vec![
            (0usize, "mh/1/p0001.jpg".to_string()),
            (2, "mh/1/p0003.jpg".to_string()),
        ];
        let rec = book_record("某本", "r2", "P", "https://telegra.ph/P", &ok);
        assert_eq!(rec["totalCount"], 2);
        assert_eq!(rec["pageFiles"]["1"], "mh/1/p0001.jpg");
        assert!(rec["pageFiles"].get("2").is_none(), "缺的第 2 页不许补位");
        assert_eq!(rec["pageFiles"]["3"], "mh/1/p0003.jpg");
        assert_eq!(rec["importedFrom"], "telegraph");
    }

    #[test]
    fn jobs_keep_recent_and_update_in_place() {
        let id = job_new(3, "某本");
        let j = job_get(&id).unwrap_or_else(|| json!({}));
        assert_eq!(j["state"], "run");
        assert_eq!(j["total"], 3);
        job_update(&id, |o| {
            o.insert("done".into(), json!(2));
            o.insert("ok".into(), json!(2));
        });
        let j = job_get(&id).unwrap_or_else(|| json!({}));
        assert_eq!(j["done"], 2);
        assert_eq!(j["ok"], 2);
        // 不存在的 id 不报错、也不凭空造一条
        job_update("no-such-job", |o| {
            o.insert("done".into(), json!(9));
        });
        assert!(job_get("no-such-job").is_none());
    }

    #[test]
    fn images_empty_cases() {
        assert!(images_of(&json!([])).is_empty());
        assert!(images_of(&json!({})).is_empty());
        assert!(images_of(&json!("字符串")).is_empty());
    }
}

