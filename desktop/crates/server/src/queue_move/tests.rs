use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::{HttpRequest, HttpResponse};
    use crate::queue::testkit::*;
    use base64::Engine;
    use serde_json::json;

    // ---------------- 搬家（换库）----------------

    #[tokio::test]
    async fn move_pages_switches_store_and_deletes_source() {
        let (data, book) = book_dir("mvok", 2);
        let mut cfg = write_cfg("TGPH");
        s3_pair(&mut cfg);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        // 2 张上传 + 1 次改页面 + 1 次云端清单 + 2 次删源库
        let fake = Fake::new(vec![
            ok(""),
            ok(""),
            edit_reply(),
            ok(""),
            no_content(),
            no_content(),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.index.put(&p, src_rec()).unwrap();

        assert_eq!(
            state
                .queue
                .add_move(&[p.clone()], &Map::new(), "dst", &state.config()),
            1
        );
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        let item = &snap["items"][0];
        assert_eq!(item["status"], "done", "{snap}");
        assert_eq!(item["note"], "", "源库删得掉就不该留「删不掉」的说明");

        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["store"], "dst", "账本必须切到新库");
        assert_eq!(
            rec["pages"][0]["url"], "https://telegra.ph/Book-01",
            "阅读页链接不能变（用户可能已经存了书签）"
        );
        assert!(
            rec.get("moveFiles").is_none(),
            "搬完必须清掉进度副本：{rec:?}"
        );

        let seen = fake.seen.lock().unwrap().clone();
        assert!(
            seen.iter()
                .filter(|r| r.method == "PUT" && r.url.contains("dst.example.com"))
                .count()
                >= 3,
            "两张图 + 清单都该写进目标桶"
        );
        let dels: Vec<&HttpRequest> = seen.iter().filter(|r| r.method == "DELETE").collect();
        assert_eq!(dels.len(), 2, "源库两份都要删");
        assert!(
            dels.iter().all(|r| r.url.contains("src.example.com")),
            "只许删源库"
        );
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn move_failure_keeps_old_store_and_source() {
        let (data, book) = book_dir("mvfail", 2);
        let mut cfg = write_cfg("");
        s3_pair(&mut cfg);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        // 第一张就失败：后面什么都不该发生（尤其不能删源库）
        let fake = Fake::new(vec![Ok(HttpResponse {
            status: 500,
            body: b"<Error/>".to_vec(),
        })]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        let before = src_rec();
        state.index.put(&p, before.clone()).unwrap();

        state
            .queue
            .add_move(&[p.clone()], &Map::new(), "dst", &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "error", "{snap}");

        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["store"], "src", "没搬成，书必须还挂在原来的库");
        assert_eq!(
            rec["pageFiles"], before["pageFiles"],
            "老引用一个都不许动，否则书立刻变 404"
        );
        assert!(
            rec.get("moveFiles").is_some(),
            "传了一半的进度要留着，重试才不用重传"
        );
        let seen = fake.seen.lock().unwrap().clone();
        assert!(
            !seen.iter().any(|r| r.method == "DELETE"),
            "失败后绝不能删源库"
        );
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn move_to_the_same_store_is_a_noop() {
        let (data, book) = book_dir("mvsame", 2);
        let mut cfg = write_cfg("");
        s3_pair(&mut cfg);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(Vec::new());
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.index.put(&p, src_rec()).unwrap();

        state
            .queue
            .add_move(&[p.clone()], &Map::new(), "src", &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        let item = &snap["items"][0];
        assert_eq!(item["status"], "done", "{snap}");
        assert_eq!(item["stage"], "本来就在这个库");
        assert_eq!(fake.count(), 0, "同库不该发任何请求");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn move_without_ledger_refs_says_so() {
        let (data, book) = book_dir("mvempty", 1);
        let mut cfg = write_cfg("");
        s3_pair(&mut cfg);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(Vec::new());
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        let mut rec = Map::new();
        rec.insert("title".into(), json!("书A"));
        rec.insert("store".into(), json!("src"));
        state.index.put(&p, rec).unwrap();

        state
            .queue
            .add_move(&[p.clone()], &Map::new(), "dst", &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        let err = snap["items"][0]["error"].as_str().unwrap_or("");
        assert!(err.contains("没有上传记录"), "{err}");
        assert_eq!(fake.count(), 0);
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn move_from_telegram_keeps_a_note_about_undeletable_source() {
        let (data, book) = book_dir("mvtg", 2);
        let mut cfg = write_cfg("TGPH");
        cfg["stores"] = json!([
            {"key": "src", "label": "TG 频道", "provider": "telegram",
             "chatId": "-100", "botToken": "T"},
            {"key": "dst", "label": "目标桶", "provider": "s3",
             "endpoint": "https://dst.example.com", "region": "auto", "bucket": "dstb",
             "accessKey": "b".repeat(32), "secretKey": "t", "prefix": "mh",
             "publicBase": "https://pub.example.com"}
        ]);
        cfg["defaultStore"] = json!("src");
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(vec![ok(""), ok(""), edit_reply(), ok("")]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        let mut rec = src_rec();
        // Telegram 的引用是 file_id，不是对象键
        rec.insert("pageFiles".into(), json!({"1": "F1", "2": "F2"}));
        state.index.put(&p, rec).unwrap();

        state
            .queue
            .add_move(&[p.clone()], &Map::new(), "dst", &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        let item = &snap["items"][0];
        assert_eq!(item["status"], "done", "{snap}");
        let note = item["note"].as_str().unwrap_or("");
        assert!(note.contains("删不掉"), "删不掉要明说：{note}");
        assert_eq!(state.index.get(&p).unwrap()["store"], "dst");
        let seen = fake.seen.lock().unwrap().clone();
        assert!(
            !seen.iter().any(|r| r.method == "DELETE"),
            "Telegram 没有删除接口，不许假装删"
        );
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn move_refuses_before_uploading_when_target_has_no_public_base() {
        let (data, book) = book_dir("mvnobase", 2);
        let mut cfg = write_cfg("TGPH");
        s3_pair(&mut cfg);
        // 目标库没填「公开访问地址」：搬过去页面里的图会全是坏图
        cfg["stores"][1]["publicBase"] = json!("");
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(Vec::new());
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.index.put(&p, src_rec()).unwrap();

        state
            .queue
            .add_move(&[p.clone()], &Map::new(), "dst", &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        let err = snap["items"][0]["error"].as_str().unwrap_or("");
        assert!(err.contains("公开访问地址"), "{err}");
        assert_eq!(fake.count(), 0, "一张都不该白传");
        assert_eq!(state.index.get(&p).unwrap()["store"], "src");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn move_fetches_pages_back_when_local_files_are_gone() {
        let (data, book) = book_dir("mvfetch", 2);
        let mut cfg = write_cfg("TGPH");
        s3_pair(&mut cfg);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let png = base64::engine::general_purpose::STANDARD
            .decode(PNG_1PX)
            .unwrap();
        // 2 次从源库取回 + 2 次上传 + 改页面 + 清单 + 删源库 2 个
        let fake = Fake::new(vec![
            Ok(HttpResponse { status: 200, body: png.clone() }),
            Ok(HttpResponse { status: 200, body: png }),
            ok(""),
            ok(""),
            edit_reply(),
            ok(""),
            no_content(),
            no_content(),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.index.put(&p, src_rec()).unwrap();
        // 盘上没了：这条路必须从源库下回来，而不是报"本地文件不在了"
        std::fs::remove_dir_all(&book).unwrap();

        state
            .queue
            .add_move(&[p.clone()], &Map::new(), "dst", &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "done", "{snap}");
        let seen = fake.seen.lock().unwrap().clone();
        assert_eq!(
            seen.iter()
                .filter(|r| r.method == "GET" && r.url.contains("src.example.com"))
                .count(),
            2,
            "两张都要从源库取回"
        );
        assert_eq!(state.index.get(&p).unwrap()["store"], "dst");
        let _ = std::fs::remove_dir_all(book.parent().unwrap());
    }
}

