use super::*;

#[cfg(test)]
mod tests {
    use super::tests_support::*;
    use super::*;
    use serde_json::json;

    fn put_rec(st: &Arc<AppState>, path: &str, pages: u32) {
        let mut rec = serde_json::Map::new();
        rec.insert("path".into(), json!(path));
        rec.insert("title".into(), json!("书一"));
        let mut pf = serde_json::Map::new();
        for i in 1..=pages {
            pf.insert(i.to_string(), json!(format!("mh/{i}.jpg")));
        }
        rec.insert("pageFiles".into(), Value::Object(pf));
        st.index.put(path, rec).unwrap();
    }

    fn seed_progress(st: &Arc<AppState>, path: &str, page: i64) -> String {
        let id = mh_core::bookid::book_id_str(path);
        let mut body = serde_json::Map::new();
        body.insert("bookId".into(), json!(id));
        body.insert("page".into(), json!(page));
        body.insert("total".into(), json!(2));
        body.insert("at".into(), json!("100"));
        assert_eq!(st.store.set_progress_many(&[body], ""), 1);
        id
    }

    fn seed_config(st: &Arc<AppState>, old_path: &str) {
        let old_norm = mh_core::norm_path(old_path);
        let mut patch = serde_json::Map::new();
        patch.insert("hiddenBooks".into(), json!([old_norm]));
        patch.insert(
            "libSets".into(),
            json!([{"id": "s1", "keys": [mh_core::book_key(old_path, false)]}]),
        );
        st.store.save_config(&patch);
    }

    fn has_data_backup(data: &Path) -> bool {
        std::fs::read_dir(data.join("backups"))
            .map(|rd| {
                rd.flatten()
                    .any(|e| e.file_name().to_string_lossy().starts_with("mh-data-"))
            })
            .unwrap_or(false)
    }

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

    #[tokio::test]
    async fn category_rename_migrates_index_progress_hidden_sets_and_cache() {
        let data = tmp_root("rn2data");
        let root = tmp_root("rn2root");
        make_book(&root, "旧分类", "书一");
        let st = state_with(&root, &data);
        let old = root.join("旧分类").join("书一");
        let new = root.join("新分类").join("书一");
        let old_s = old.to_string_lossy().to_string();
        let new_s = new.to_string_lossy().to_string();
        put_rec(&st, &old_s, 2);
        let old_id = seed_progress(&st, &old_s, 7);
        let new_id = mh_core::bookid::book_id_str(&new_s);
        seed_config(&st, &old_s);
        let old_norm = mh_core::norm_path(&old_s);
        let new_norm = mh_core::norm_path(&new_s);

        // 预热扫描缓存：改名后必须失效，不能再把旧路径快照回给前端
        let before = st.library.snapshot(&root, true);
        assert!(before
            .books
            .iter()
            .any(|b| mh_core::norm_path(&b.path) == old_norm));

        let r = body_of(post_category_rename(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧分类", "to": "新分类"}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert!(st.index.get(&old_s).is_none(), "旧 index 键应迁走");
        let got = st.index.get(&new_s).expect("新路径应有账本记录");
        assert_eq!(
            got.get("pageFiles")
                .and_then(Value::as_object)
                .map(|m| m.len()),
            Some(2),
            "上传账本要完整迁移：{got:?}"
        );

        let pg = st.store.progress();
        assert!(pg["progress"].get(old_id.as_str()).is_none(), "旧进度键应迁走：{pg}");
        assert_eq!(pg["progress"][new_id.as_str()]["page"], json!(7));
        assert_eq!(pg["progress"][new_id.as_str()]["total"], json!(2));

        let cfg = st.store.config();
        assert_eq!(cfg["hiddenBooks"], json!([new_norm]));
        assert_eq!(
            cfg["libSets"][0]["keys"][0],
            json!(mh_core::book_key(&new_s, false))
        );
        assert_eq!(cfg["bookPathAliases"][old_norm.as_str()], json!(new_norm));
        assert!(has_data_backup(&data), "迁移前应留 dataguard 备份");

        let after = st.library.snapshot(&root, true);
        assert!(
            after
                .books
                .iter()
                .any(|b| mh_core::norm_path(&b.path) == new_norm),
            "应扫到新路径"
        );
        assert!(
            !after
                .books
                .iter()
                .any(|b| mh_core::norm_path(&b.path) == old_norm),
            "旧路径缓存未失效"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_move_migrates_every_book_including_renamed_conflict() {
        let data = tmp_root("mv2data");
        let root = tmp_root("mv2root");
        make_book(&root, "旧分类", "书一");
        make_book(&root, "目标", "书一"); // 同名：让路成「书一 (2)」
        make_book(&root, "旧分类", "书二");
        let st = state_with(&root, &data);
        let old1 = root.join("旧分类").join("书一");
        let old2 = root.join("旧分类").join("书二");
        let new1 = root.join("目标").join("书一 (2)");
        let new2 = root.join("目标").join("书二");
        let old1_s = old1.to_string_lossy().to_string();
        let old2_s = old2.to_string_lossy().to_string();
        let new1_s = new1.to_string_lossy().to_string();
        let new2_s = new2.to_string_lossy().to_string();
        put_rec(&st, &old1_s, 2);
        put_rec(&st, &old2_s, 2);
        let old1_id = seed_progress(&st, &old1_s, 5);
        let old2_id = seed_progress(&st, &old2_s, 3);
        let new1_id = mh_core::bookid::book_id_str(&new1_s);
        let new2_id = mh_core::bookid::book_id_str(&new2_s);
        seed_config(&st, &old1_s);

        let r = body_of(post_category_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧分类", "moveTo": "目标"}))),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["moved"], 2, "{r}");
        let pairs = r["pairs"].as_array().unwrap();
        assert!(
            pairs
                .iter()
                .any(|p| p[0] == json!(old1_s) && p[1] == json!(new1_s)),
            "让路后的实际新路径要在 pairs 里：{r}"
        );

        assert!(st.index.get(&old1_s).is_none());
        assert!(st.index.get(&old2_s).is_none());
        for np in [&new1_s, &new2_s] {
            let got = st.index.get(np).unwrap_or_else(|| panic!("缺新路径账本：{np}"));
            assert_eq!(
                got.get("pageFiles")
                    .and_then(Value::as_object)
                    .map(|m| m.len()),
                Some(2),
                "{np} 账本不完整：{got:?}"
            );
        }
        // 旧分类目录下不许再有任何账本键（否则会变 cloudOnly 幽灵书）
        let old_dir_norm = mh_core::paths::norm_path(&root.join("旧分类").to_string_lossy());
        for (k, _) in st.index.pairs() {
            assert!(
                !mh_core::paths::is_under(&k, &old_dir_norm),
                "旧路径账本残留：{k}"
            );
        }

        let pg = st.store.progress();
        assert!(pg["progress"].get(old1_id.as_str()).is_none());
        assert!(pg["progress"].get(old2_id.as_str()).is_none());
        assert_eq!(pg["progress"][new1_id.as_str()]["page"], json!(5));
        assert_eq!(pg["progress"][new2_id.as_str()]["page"], json!(3));

        let cfg = st.store.config();
        assert_eq!(
            cfg["hiddenBooks"],
            json!([mh_core::norm_path(&new1_s)])
        );
        assert_eq!(
            cfg["libSets"][0]["keys"][0],
            json!(mh_core::book_key(&new1_s, false))
        );
        assert!(has_data_backup(&data), "搬家前应留 dataguard 备份");

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_rename_backup_failure_aborts_without_partial_migration() {
        let data = tmp_root("rnbfdata");
        let root = tmp_root("rnbfroot");
        make_book(&root, "旧分类", "书一");
        let st = state_with(&root, &data);
        let old_s = root
            .join("旧分类")
            .join("书一")
            .to_string_lossy()
            .to_string();
        let new_s = root
            .join("新分类")
            .join("书一")
            .to_string_lossy()
            .to_string();
        put_rec(&st, &old_s, 2);
        let old_id = seed_progress(&st, &old_s, 4);
        let new_id = mh_core::bookid::book_id_str(&new_s);
        seed_config(&st, &old_s);
        // 用同名文件占住 backups 目录，让 dataguard::make_backup 失败
        std::fs::write(data.join("backups"), b"blocker").unwrap();

        let r = body_of(post_category_rename(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧分类", "to": "新分类"}))),
        ))
        .await;
        assert_eq!(r["ok"], false, "{r}");
        assert!(r["error"].as_str().unwrap().contains("备份失败"), "{r}");
        assert!(root.join("旧分类").join("书一").is_dir(), "目录不许动");
        assert!(!root.join("新分类").exists(), "目标不许建");
        assert!(st.index.get(&old_s).is_some());
        assert!(st.index.get(&new_s).is_none());
        let pg = st.store.progress();
        assert!(pg["progress"].get(old_id.as_str()).is_some());
        assert!(pg["progress"].get(new_id.as_str()).is_none());
        assert_eq!(
            st.store.config()["hiddenBooks"],
            json!([mh_core::norm_path(&old_s)])
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_move_backup_failure_aborts_before_moving_or_migrating() {
        let data = tmp_root("mvbfdata");
        let root = tmp_root("mvbfroot");
        make_book(&root, "旧分类", "书一");
        let st = state_with(&root, &data);
        let old_s = root
            .join("旧分类")
            .join("书一")
            .to_string_lossy()
            .to_string();
        put_rec(&st, &old_s, 2);
        let old_id = seed_progress(&st, &old_s, 4);
        seed_config(&st, &old_s);
        std::fs::write(data.join("backups"), b"blocker").unwrap();

        let r = body_of(post_category_delete(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧分类", "moveTo": "目标"}))),
        ))
        .await;
        assert_eq!(r["ok"], false, "{r}");
        assert!(r["error"].as_str().unwrap().contains("备份失败"), "{r}");
        assert!(root.join("旧分类").join("书一").is_dir(), "书不许动");
        assert!(!root.join("目标").exists(), "目标分类不许建");
        assert!(st.index.get(&old_s).is_some());
        assert!(st.store.progress()["progress"]
            .get(old_id.as_str())
            .is_some());
        assert_eq!(
            st.store.config()["hiddenBooks"],
            json!([mh_core::norm_path(&old_s)])
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn category_rename_index_conflict_reports_failure_and_keeps_both_records() {
        let data = tmp_root("rncfdata");
        let root = tmp_root("rncfroot");
        make_book(&root, "旧分类", "书一");
        let st = state_with(&root, &data);
        let old_s = root
            .join("旧分类")
            .join("书一")
            .to_string_lossy()
            .to_string();
        let new_s = root
            .join("新分类")
            .join("书一")
            .to_string_lossy()
            .to_string();
        put_rec(&st, &old_s, 2);
        // 预先在目标键下放一条记录：rename_key 应保守跳过，不许覆盖
        let mut blocker = serde_json::Map::new();
        blocker.insert("path".into(), json!(new_s));
        blocker.insert("title".into(), json!("占位"));
        st.index.put(&new_s, blocker).unwrap();

        let r = body_of(post_category_rename(
            State(Arc::clone(&st)),
            axum::Json(map(json!({"name": "旧分类", "to": "新分类"}))),
        ))
        .await;
        assert_eq!(r["ok"], false, "冲突要如实报失败：{r}");
        assert!(!r["failed"].as_array().unwrap().is_empty(), "{r}");
        assert!(r["error"].as_str().unwrap().contains("迁移未完成"), "{r}");
        assert!(st.index.get(&old_s).is_some(), "旧记录不许被悄悄删");
        assert_eq!(
            st.index
                .get(&new_s)
                .and_then(|m| m.get("title").and_then(Value::as_str).map(str::to_string)),
            Some("占位".to_string()),
            "目标记录不许被覆盖"
        );
        assert!(root.join("新分类").join("书一").is_dir(), "目录本身已改名");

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

