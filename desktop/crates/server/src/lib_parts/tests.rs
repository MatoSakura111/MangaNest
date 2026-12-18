    use super::*;

    /// 搬家路由必须由 Rust 接住：掉进兜底的话，前端那颗按钮又会"明着报错"。
    #[tokio::test]
    async fn move_store_route_is_wired() {
        use tower::ServiceExt;

        let dir = std::env::temp_dir().join(format!("mh-route-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::with_cloud(
            std::path::PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            cloud::Hub::real(),
        );
        let req = Request::builder()
            .method("POST")
            .uri("/api/library/move_store")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(r#"{"to":"","ids":[]}"#))
            .unwrap();
        let resp = app(state).oneshot(req).await.unwrap();
        assert_eq!(resp.status(), 200, "没接住就会是 404/405/502");
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], "没给目标库");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `/veil.js` 必须由 Rust 从 config.json 的 look 现场生成。
    /// 走反代兜底会回 `{}`，启动遮罩就永远退回出厂白玉（不跟随预设）。
    #[tokio::test]
    async fn veil_js_serves_config_look() {
        use tower::ServiceExt;

        let dir = std::env::temp_dir().join(format!("mh-veil-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("config.json"),
            serde_json::to_vec(&serde_json::json!({
                "look": { "bg": "#f5eee2", "tone": "light" }
            }))
            .unwrap(),
        )
        .unwrap();
        let state = AppState::with_cloud(
            std::path::PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            cloud::Hub::real(),
        );
        let req = Request::builder()
            .uri("/veil.js")
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = app(state).oneshot(req).await.unwrap();
        assert_eq!(resp.status(), 200);
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let js = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(
            js.starts_with("window.MH_LOOK = "),
            "响应必须是同步脚本：{js}"
        );
        assert!(
            js.contains("\"bg\":\"#f5eee2\""),
            "必须带上配置里的 look：{js}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 新装（config.json 里没有 look）：`/veil.js` 必须直接给出厂白玉，
    /// 不能回 `{}` —— 否则首帧脚本会退回 localStorage 的旧外观，新装变暗色。
    #[tokio::test]
    async fn veil_js_defaults_to_jade_without_config_look() {
        use tower::ServiceExt;

        let dir = std::env::temp_dir().join(format!("mh-veil-default-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::with_cloud(
            std::path::PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            cloud::Hub::real(),
        );
        let req = Request::builder()
            .uri("/veil.js")
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = app(state).oneshot(req).await.unwrap();
        assert_eq!(resp.status(), 200);
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let js = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(js.contains("\"bg\":\"#eef2f8\""), "必须是出厂白玉：{js}");
        assert!(js.contains("\"tone\":\"light\""), "必须是浅色：{js}");
        assert!(!js.contains("\"bg\":\"#0d1524\""), "不能落回暗夜釉色：{js}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// PDF 漫画：不装 pdfium 也要能逐页读（一页一张 JPEG 的常见形态）。
    #[tokio::test]
    async fn pdf_book_reads_pages_without_pdfium() {
        use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
        use tower::ServiceExt;

        let root = std::env::temp_dir().join(format!("mh-pdfbook-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let pdf = root.join("book.pdf");
        let mut j1 = vec![0xff, 0xd8, 0xff, 0xe0];
        j1.extend(vec![1u8; 300]);
        let mut j2 = vec![0xff, 0xd8, 0xff, 0xe1];
        j2.extend(vec![2u8; 400]);
        let mut body =
            b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n"
                .to_vec();
        for (j, i) in [(&j1, 1u32), (&j2, 2u32)] {
            body.extend_from_slice(
                format!(
                    "{} 0 obj << /Subtype /Image /Filter /DCTDecode /Length {} >>\nstream\n",
                    i + 2,
                    j.len()
                )
                .as_bytes(),
            );
            body.extend_from_slice(j);
            body.extend_from_slice(b"\nendstream\nendobj\n");
        }
        std::fs::write(&pdf, &body).unwrap();
        let data = root.join("data");
        std::fs::create_dir_all(&data).unwrap();
        // 配置读的是 **data/config.json**（不是漫画库根下的），写错了书架就是空的
        std::fs::write(
            data.join("config.json"),
            serde_json::to_vec(&serde_json::json!({"mangaRoot": root.to_string_lossy()})).unwrap(),
        )
        .unwrap();
        let state = AppState::with_cloud(
            std::path::PathBuf::from("web"),
            data,
            Arc::new(crate::host::NullHost),
            cloud::Hub::real(),
        );
        let id = mh_core::bookid::book_id_str(&pdf.to_string_lossy());
        let get = |uri: String| {
            let st = Arc::clone(&state);
            async move {
                let req = Request::builder()
                    .uri(uri)
                    .body(axum::body::Body::empty())
                    .unwrap();
                let resp = app(st).oneshot(req).await.unwrap();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), 8 << 20)
                    .await
                    .unwrap();
                (status, bytes)
            }
        };

        let (status, bytes) = get(format!("/api/reader/book?id={id}")).await;
        assert_eq!(status, 200);
        let doc: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let pages = doc["pages"].as_array().cloned().unwrap_or_default();
        assert_eq!(pages.len(), 2, "两页 JPEG 都要列出来：{doc}");
        assert_eq!(pages[0]["idx"], 0);
        assert!(pages[0]["arch"]
            .as_str()
            .unwrap_or("")
            .ends_with("book.pdf"));

        let p = utf8_percent_encode(&pdf.to_string_lossy(), NON_ALPHANUMERIC).to_string();
        let (status, bytes) = get(format!("/api/reader/arch?path={p}&idx=1")).await;
        assert_eq!(status, 200, "第二页要读得出来");
        assert!(bytes.starts_with(&[0xff, 0xd8, 0xff]), "回来的必须是 JPEG");

        // 封面也走同一份索引（第一页）
        let (status, bytes) = get(format!("/api/thumb/{id}")).await;
        assert_eq!(status, 200, "PDF 缩略图不该 404");
        assert!(bytes.starts_with(&[0xff, 0xd8, 0xff]));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 动画库四条主干路由必须由 Rust 接住（P4a），并且参数校验走真 handler。
    #[tokio::test]
    async fn anime_routes_are_wired() {
        use tower::ServiceExt;

        let dir = std::env::temp_dir().join(format!("mh-ani-route-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::with_cloud(
            std::path::PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            cloud::Hub::real(),
        );
        let call = |method: &str, uri: &str, body: Option<&str>| {
            let st = Arc::clone(&state);
            let m = method.to_string();
            let u = uri.to_string();
            let b = body.map(str::to_string);
            async move {
                let mut req = Request::builder().method(m.as_str()).uri(u.as_str());
                if b.is_some() {
                    req = req.header("content-type", "application/json");
                }
                let payload = b.unwrap_or_default();
                let resp = app(st)
                    .oneshot(req.body(axum::body::Body::from(payload)).unwrap())
                    .await
                    .unwrap();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
                    .await
                    .unwrap();
                (
                    status,
                    serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default(),
                )
            }
        };

        let (st, v) = call("GET", "/api/anime/list", None).await;
        assert_eq!(st, 200);
        assert_eq!(v["ok"], true);
        assert!(v["series"].is_array(), "{v}");
        assert_eq!(v["age"], -1, "没有索引时 age<0，前端会自动起扫");

        let (st, v) = call("GET", "/api/version", None).await;
        assert_eq!(st, 200);
        assert_eq!(v["version"], mh_core::APP_VERSION, "{v}");
        assert!(!v["dataDir"].as_str().unwrap_or("").is_empty());

        let (st, v) = call("GET", "/api/anime/player", None).await;
        assert_eq!(st, 200);
        assert!(v.get("found").is_some(), "{v}");

        // 非视频：必须在起进程之前就拒掉
        let (st, v) = call(
            "POST",
            "/api/anime/open",
            Some(r#"{"path":"C:\\tmp\\not-a-video.txt"}"#),
        )
        .await;
        assert_eq!(st, 200);
        assert_eq!(v["ok"], false);
        assert!(v["error"]
            .as_str()
            .unwrap_or("")
            .contains("不是认识的视频格式"));

        // 根目录不存在：不排第二个扫描队列，如实报"没可扫的目录"
        let (_, v) = call(
            "POST",
            "/api/anime/scan",
            Some(r#"{"roots":["Z:\\definitely-not-here"],"why":"单测"}"#),
        )
        .await;
        assert_eq!(v["ok"], true);
        assert!(v["progress"]["error"]
            .as_str()
            .unwrap_or("")
            .contains("没有可扫描的目录"));
        let _ = std::fs::remove_dir_all(&dir);
    }
