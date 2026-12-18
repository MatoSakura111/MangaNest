use super::*;

#[cfg(test)]
mod tests {
    use super::tests_support::*;
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn category_create_validates_and_reports_existing() {
        let data = tmp_root("catdata");
        let root = tmp_root("catroot");
        let st = state_with(&root, &data);

        let r = body_of(post_category_create(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "少年漫"}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert!(root.join("少年漫").is_dir());
        assert_eq!(r["cats"], json!(["少年漫"]));

        let r = body_of(post_category_create(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "少年漫"}))),
        ))
        .await;
        assert_eq!(r["ok"], false);
        assert_eq!(r["exists"], true);

        // 路径分隔符 / `..` 一律挡住：分类只有一层
        for bad in ["../逃逸", "a\\b", "a/b", ".."] {
            let r = body_of(post_category_create(
                State(Arc::clone(&st)),
                axum::Json(map(json!({"name": bad}))),
            ))
            .await;
            assert_eq!(r["ok"], false, "{bad} 不该建成");
        }

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_rename_moves_the_folder_only() {
        let data = tmp_root("rndata");
        let root = tmp_root("rnroot");
        std::fs::create_dir_all(root.join("旧名")).unwrap();
        make_book(&root, "旧名", "书一");
        let st = state_with(&root, &data);

        let r = body_of(post_category_rename(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧名", "to": "新名"}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert!(!root.join("旧名").exists());
        assert!(root.join("新名").join("书一").is_dir(), "书要跟着目录走");

        // 目标已存在：直说，不静默合并
        std::fs::create_dir_all(root.join("别的")).unwrap();
        let r = body_of(post_category_rename(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "新名", "to": "别的"}))),
        ))
        .await;
        assert_eq!(r["ok"], false);
        assert_eq!(r["exists"], true);

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_delete_empty_removes_and_nonempty_asks_first() {
        let data = tmp_root("deldata");
        let root = tmp_root("delroot");
        std::fs::create_dir_all(root.join("空的")).unwrap();
        make_book(&root, "有书", "书一");
        let st = state_with(&root, &data);

        let r = body_of(post_category_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "空的"}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert!(!root.join("空的").exists());

        // 有书又不带 withBooks：只回 needConfirm + count，一个字节都不动
        let r = body_of(post_category_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "有书"}))),
        ))
        .await;
        assert_eq!(r["ok"], false);
        assert_eq!(r["needConfirm"], true);
        assert_eq!(r["count"], 1);
        assert!(root.join("有书").join("书一").is_dir(), "没确认就不许动");

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_delete_move_moves_books_then_removes_dir() {
        let data = tmp_root("mvdata");
        let root = tmp_root("mvroot");
        make_book(&root, "旧分类", "书一");
        make_book(&root, "目标", "书一"); // 同名：必须让路，不许覆盖
        let st = state_with(&root, &data);

        let r = body_of(post_category_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧分类", "moveTo": "目标"}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["moved"], 1);
        // 同名不覆盖：搬过去的那本叫「书一 (2)」
        let want = root.join("目标").join("书一 (2)");
        assert_eq!(r["pairs"][0][1], json!(want.to_string_lossy().to_string()));
        assert!(!root.join("旧分类").exists(), "搬空了就该删掉分类目录");
        assert!(root.join("目标").join("书一").is_dir());
        assert!(root.join("目标").join("书一 (2)").is_dir());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_delete_move_keep_leaves_empty_category() {
        let data = tmp_root("kpdata");
        let root = tmp_root("kproot");
        make_book(&root, "旧分类", "书一");
        let st = state_with(&root, &data);

        let r = body_of(post_category_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧分类", "moveTo": "", "keep": true}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["kept"], true);
        assert!(root.join("旧分类").is_dir(), "keep=true 时分类要留着");
        assert!(root.join("书一").is_dir(), "书要搬到库根");
        assert!(entries_of(&root.join("旧分类")).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn scan_one_counts_images_and_refuses_missing_path() {
        let data = tmp_root("scdata");
        let root = tmp_root("scroot");
        make_book(&root, "", "书一");
        let st = state_with(&root, &data);

        let p = root.join("书一").to_string_lossy().to_string();
        let r = body_of(post_scan_one(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"path": p}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["count"], 2);
        assert_eq!(r["title"], "书一");

        let r = body_of(post_scan_one(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"path": root.join("不存在").to_string_lossy()}))),
        ))
        .await;
        assert_eq!(r["ok"], false);

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn delete_removes_upload_record_not_the_book() {
        let data = tmp_root("dldata");
        let root = tmp_root("dlroot");
        make_book(&root, "", "书一");
        let st = state_with(&root, &data);

        // 盘上的书：拿到真 id（前端传的就是这个数）
        let books = library::scan(&root).books;
        let b = books
            .iter()
            .find(|x| x.title == "书一")
            .expect("应当扫到书一");
        let bid = b.id;
        let path = b.path.clone();

        // 没记录时：老实说没有上传记录，并提示该用「移出漫画库」
        let r = body_of(post_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"id": bid}))),
        ))
        .await;
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap().contains("没有上传记录"), "{r}");

        // 写一条上传记录（逐图模式：只有 pageFiles，没有 fileId）
        let mut rec = serde_json::Map::new();
        rec.insert("path".into(), json!(path));
        rec.insert("title".into(), json!("书一"));
        rec.insert("pageFiles".into(), json!({"1": "mh/1/p0001.jpg"}));
        let full = path.clone();
        st.index.put(&full, rec).unwrap();

        let r = body_of(post_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"id": bid}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["removed"], 1);
        assert!(st.index.get(&path).is_none(), "记录要真的没了");
        assert!(root.join("书一").is_dir(), "本地文件一根汗毛都不许动");

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }
}

#[cfg(test)]
mod route_tests {
    use super::tests_support::*;
    use super::*;
    use serde_json::json;
    use tower::ServiceExt;

    /// 路由级：前端真正打的那几条 URL 必须由 Rust 接住（不落到 NOT_IMPL 的 `{}`）。
    #[tokio::test]
    async fn library_action_routes_are_wired() {
        let data = tmp_root("routedata");
        let root = tmp_root("routeroot");
        make_book(&root, "", "书一");
        let st = state_with(&root, &data);

        let call = |method: &str, uri: &str, body: Option<Value>| {
            let st = Arc::clone(&st);
            let m = method.to_string();
            let u = uri.to_string();
            async move {
                let payload = body.map(|b| b.to_string()).unwrap_or_default();
                let mut req = axum::http::Request::builder()
                    .method(m.as_str())
                    .uri(u.as_str());
                if !payload.is_empty() {
                    req = req.header("content-type", "application/json");
                }
                let resp = crate::app(st)
                    .oneshot(req.body(axum::body::Body::from(payload)).unwrap())
                    .await
                    .unwrap();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
                    .await
                    .unwrap();
                (
                    status,
                    serde_json::from_slice::<Value>(&bytes).unwrap_or_default(),
                )
            }
        };

        let (s, v) = call(
            "POST",
            "/api/library/category",
            Some(json!({"name": "少年漫"})),
        )
        .await;
        assert_eq!(s, 200);
        assert_eq!(v["ok"], true, "{v}");

        let (s, v) = call(
            "POST",
            "/api/library/category/rename",
            Some(json!({"name": "少年漫", "to": "青年漫"})),
        )
        .await;
        assert_eq!(s, 200);
        assert_eq!(v["ok"], true, "{v}");

        let (s, v) = call(
            "POST",
            "/api/library/category/delete",
            Some(json!({"name": "青年漫"})),
        )
        .await;
        assert_eq!(s, 200);
        assert_eq!(v["ok"], true, "{v}");

        let (s, v) = call("GET", "/api/library/stale", None).await;
        assert_eq!(s, 200);
        assert!(v.get("note").is_some(), "不能只回一个空对象：{v}");

        let book = root.join("书一").to_string_lossy().to_string();
        let (s, v) = call("POST", "/api/scan-one", Some(json!({"path": book}))).await;
        assert_eq!(s, 200);
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["count"], 2);
    }
}

