use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use mh_core::bookid::book_id_str;
    use std::path::PathBuf;

    #[test]
    fn root_of_trims_and_rejects_empty() {
        let mut cfg = serde_json::Map::new();
        assert!(root_of(&cfg).is_none(), "没有 mangaRoot 时应当回 None");
        cfg.insert("mangaRoot".into(), json!("  "));
        assert!(root_of(&cfg).is_none(), "空白串也算没设");
        cfg.insert("mangaRoot".into(), json!("F:/x"));
        assert_eq!(root_of(&cfg).unwrap().to_string_lossy(), "F:/x");
    }

    /// 「就用它」记下的根要和当前根对得上（大小写 / 斜杠方向 / 末尾分隔符）。
    #[test]
    fn ack_matches_same_root_only() {
        assert!(same_root("D:/", "d:"));
        assert!(same_root("F:/manga", "f:/manga/"));
        assert!(!same_root("D:/", "D:/manga"));
        assert!(!same_root("D:/", "E:/"));
    }

    #[test]
    fn ids_of_accepts_number_and_string() {
        // 书架传的是数字 id，云端页传的是字符串 —— 两边都得认
        let mut body = serde_json::Map::new();
        body.insert("ids".into(), json!([1234567890123u64, " 42 ", 7, null, ""]));
        assert_eq!(
            ids_of(&body),
            vec![
                "1234567890123".to_string(),
                "42".to_string(),
                "7".to_string()
            ]
        );
        assert!(ids_of(&serde_json::Map::new()).is_empty());
    }

    /// 盘根 / 主目录不许真去扫（「9 秒没回来」的真凶）。
    ///
    /// `mangaRoot = D:\` 时冷扫描整个 D 盘要 9.1 秒，而且会把 `D:\build`
    /// 这种普通文件夹当书。这里用超时兜住：一旦有人手滑把这层判断删了，
    /// 测试会在 5 秒内失败，而不是跟着扫盘。
    #[tokio::test]
    async fn drive_root_is_rejected_without_scanning() {
        let dir = std::env::temp_dir().join(format!("mh-diskroot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = json!({ "mangaRoot": "C:\\" });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            Hub::real(),
        );

        let resp = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            get_library(
                axum::extract::State(Arc::clone(&state)),
                axum::extract::Query(std::collections::HashMap::new()),
            ),
        )
        .await
        .expect("盘根不能被当成书库扫描");

        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["books"].as_array().map(Vec::len), Some(0));
        assert_eq!(v["needConfirm"], true, "盘根要先问一句，不能直接扫");
        assert!(!v["rootWarn"].as_str().unwrap_or("").is_empty(), "{v}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 直接打 handler（不起服务、不开窗口）：参数校验走的是真路由那一份代码。
    #[tokio::test]
    async fn move_store_handler_validates_target_and_ids() {
        let dir = std::env::temp_dir().join(format!("mh-mvroute-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = json!({
            "stores": [{"key": "dst", "label": "目标桶", "provider": "s3",
                        "endpoint": "https://d.example.com", "bucket": "b",
                        "accessKey": "b".repeat(32), "secretKey": "t", "prefix": "mh",
                        "publicBase": "https://pub.example.com"}],
            "defaultStore": "dst"
        });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            Hub::real(),
        );
        let call = |body: Value| {
            let st = Arc::clone(&state);
            async move {
                let map = body.as_object().cloned().unwrap_or_default();
                let resp = post_move_store(axum::extract::State(st), axum::Json(map)).await;
                let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
                    .await
                    .unwrap();
                serde_json::from_slice::<Value>(&bytes).unwrap()
            }
        };

        let r = call(json!({"to": "nope", "ids": [1]})).await;
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap_or("").contains("目标库不存在"));

        let r = call(json!({"to": "dst", "ids": []})).await;
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap_or("").contains("没选书"));

        // 数字 id 必须被认出来（书架就是这么传的），只是这本查不到
        let r = call(json!({"to": "dst", "ids": [1234567890123u64]})).await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["added"], 0);
        assert_eq!(r["skipped"][0]["title"], "1234567890123");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plan_move_splits_retarget_skip_and_queue() {
        let dir = std::env::temp_dir().join(format!("mh-planmv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = json!({
            "stores": [
                {"key": "src", "label": "源桶", "provider": "s3",
                 "endpoint": "https://s.example.com", "bucket": "b",
                 "accessKey": "a".repeat(32), "secretKey": "s", "prefix": "mh"},
                {"key": "dst", "label": "目标桶", "provider": "s3",
                 "endpoint": "https://d.example.com", "bucket": "b",
                 "accessKey": "b".repeat(32), "secretKey": "t", "prefix": "mh"}
            ],
            "defaultStore": "src"
        });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            Hub::real(),
        );

        // A/D 有引用；CLOUD 是纯云端记录（盘上没有，只能靠账本认）
        let (a, d, cloud) = ("F:/lib/A", "F:/lib/D", "cloud:/src/999");
        let mut ra = serde_json::Map::new();
        ra.insert("path".into(), json!(a));
        ra.insert("title".into(), json!("A书"));
        ra.insert("store".into(), json!("src"));
        ra.insert("pageFiles".into(), json!({"1": "mh/1/p1.jpg"}));
        state.index.put(a, ra).unwrap();
        let mut rd = serde_json::Map::new();
        rd.insert("path".into(), json!(d));
        rd.insert("title".into(), json!("D书"));
        rd.insert("store".into(), json!("dst"));
        rd.insert("pageFiles".into(), json!({"1": "mh/2/p1.jpg"}));
        state.index.put(d, rd).unwrap();
        let mut rc = serde_json::Map::new();
        rc.insert("path".into(), json!(cloud));
        rc.insert("cloudId".into(), json!("999"));
        rc.insert("title".into(), json!("云端书"));
        rc.insert("store".into(), json!("src"));
        rc.insert("pageFiles".into(), json!({"1": "mh/999/p1.jpg"}));
        state.index.put(cloud, rc).unwrap();

        // B 还没传过、但在队列里 → 只改目标库
        let b = "F:/lib/B";
        state.queue.add(
            &[b.to_string()],
            &serde_json::Map::new(),
            "",
            "src",
            &serde_json::Map::new(),
            &state.config(),
        );

        let mut books = HashMap::new();
        for (p, t) in [(a, "A书"), (b, "B书"), ("F:/lib/C", "C书"), (d, "D书")] {
            books.insert(book_id_str(p), (p.to_string(), t.to_string()));
        }
        let ids = vec![
            book_id_str(a),
            book_id_str(b),
            book_id_str("F:/lib/C"),
            book_id_str(d),
            book_id_str(cloud),
            "nope".to_string(),
        ];
        let got = plan_move(&state, &books, &ids, "dst");

        assert_eq!(got.paths.len(), 2, "只有真传过的才排队：{:?}", got.paths);
        assert!(got.paths.iter().any(|p| p == a));
        assert!(got.paths.iter().any(|p| p == cloud), "纯云端书也要能搬");
        assert_eq!(
            got.titles[cloud],
            json!("云端书"),
            "队列里要显示书名，不是 id"
        );
        assert_eq!(got.retargeted, vec!["B书".to_string()]);
        let why: Vec<(String, String)> = got
            .skipped
            .iter()
            .map(|s| {
                (
                    s["title"].as_str().unwrap_or("").to_string(),
                    s["why"].as_str().unwrap_or("").to_string(),
                )
            })
            .collect();
        assert!(why
            .iter()
            .any(|(t, w)| t == "C书" && w.contains("还没传过")));
        assert!(why
            .iter()
            .any(|(t, w)| t == "D书" && w.contains("本来就在")));
        assert!(why.iter().any(|(t, _)| t == "nope"), "认不出的 id 要说清楚");

        let _ = std::fs::remove_dir_all(&dir);
    }
}

