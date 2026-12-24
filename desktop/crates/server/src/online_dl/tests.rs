use super::*;
use crate::state::AppState;


    fn png() -> Vec<u8> {
        let img = image::DynamicImage::new_rgb8(16, 16);
        let mut buf = std::io::Cursor::new(Vec::new());
        img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        buf.into_inner()
    }

    fn tmp(tag: &str) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "mh-ondl-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&root);
        let data = root.join("data");
        let manga = root.join("manga");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&manga).unwrap();
        (data, manga)
    }

    #[test]
    fn safe_names_strip_windows_illegal_chars_and_reserved() {
        assert_eq!(safe_name("a/b:c*d?e\"f<g>h|i"), "a_b_c_d_e_f_g_h_i");
        assert_eq!(safe_name("  ...  "), "未命名");
        assert_eq!(safe_name("CON"), "_CON");
        assert_eq!(safe_name("第 1 话"), "第 1 话");
        assert_eq!(chapter_zip_name("书名", 3, "开始"), "书名 第3话 开始.zip");
        assert_eq!(chapter_zip_name("书名", 3, ""), "书名 第3话.zip");
        assert_eq!(chapter_zip_name("书名", 3, "第3话"), "书名 第3话.zip");
        assert_eq!(chapter_zip_name("书名", 3, "第一话"), "书名 第一话.zip");
        assert_eq!(safe_name(&"长".repeat(120)).chars().count(), 60, "safe_name 截断上限必须是规格的 60 字");
    }

    #[test]
    fn find_existing_matches_new_and_legacy_names_across_title_edits() {
        let (_, manga) = tmp("find");
        let dir = manga.join("在线下载").join("书");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("0002_旧话名.zip"), b"legacy").unwrap();
        std::fs::write(dir.join("书 第3话 开始.zip"), b"new").unwrap();
        std::fs::write(dir.join("书 第2话 开始 精校.zip"), b"renamed").unwrap();
        let info = ChapInfo { comic_title: "书", no: Some("2"), index: 5, title: "第2话 旧名" };
        let got = find_existing_chapter_zip(&dir, &info).unwrap();
        assert_eq!(got.file_name().unwrap().to_string_lossy(), "0002_旧话名.zip", "旧格式按话号命中");
        let info3 = ChapInfo { comic_title: "书", no: None, index: 3, title: "第3话 开始 精校" };
        let got3 = find_existing_chapter_zip(&dir, &info3).unwrap();
        assert_eq!(got3.file_name().unwrap().to_string_lossy(), "书 第3话 开始.zip", "改标题按话号仍认");
        let _ = std::fs::remove_dir_all(manga.parent().unwrap());
    }

    fn make_state(tag: &str) -> (std::sync::Arc<AppState>, PathBuf, PathBuf) {
        let (data, manga) = tmp(tag);
        let online_home = data.parent().unwrap().join("ohome");
        std::fs::create_dir_all(&online_home).unwrap();
        let state = AppState::with_home(
            PathBuf::from("web"),
            data.clone(),
            std::sync::Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            online_home,
        );
        let mut patch = Map::new();
        patch.insert("mangaRoot".into(), json!(manga.to_string_lossy().to_string()));
        state.store.save_config(&patch);
        (state, data, manga)
    }

    async fn body_json(r: Response) -> Value {
        let bytes = axum::body::to_bytes(r.into_body(), 4 << 20).await.unwrap_or_default();
        serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)
    }

    #[tokio::test]
    async fn post_check_reports_real_existing_zips_and_custom_dest_book_subdir() {
        let (state, data, manga) = make_state("check-real");
        let custom = manga.join("自定义");
        std::fs::create_dir_all(&custom).unwrap();
        let mut body = Map::new();
        body.insert("comicTitle".into(), json!("书:A"));
        body.insert("destDir".into(), json!(custom.to_string_lossy().to_string()));
        body.insert(
            "chapters".into(),
            json!([
                {"id": "1", "title": "第一话", "index": 1, "chapterNo": "1"},
                {"id": "2", "title": "第二话", "index": 2, "chapterNo": "2"}
            ]),
        );
        let dir_a = custom.join(safe_name("书:A"));
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::write(dir_a.join("0001_第一话.zip"), b"old").unwrap();
        let got = body_json(post_check(axum::extract::State(state.clone()), axum::Json(body.clone())).await).await;
        assert_eq!(got["ok"], json!(true), "{got}");
        assert_eq!(got["dir"], json!(dir_a.to_string_lossy().to_string()), "自定义落点也必须落 <书名> 子目录");
        assert_eq!(got["chapters"][0]["exists"], json!(true), "旧格式 zip 必须认已下载");
        assert_eq!(got["chapters"][0]["bytes"], json!(3));
        assert_eq!(got["chapters"][0]["name"], json!("0001_第一话.zip"));
        assert_eq!(got["chapters"][1]["exists"], json!(false));

        // 第二本书选同一父目录：必须各自落到自己的 <书名> 子目录，互不撞名
        let mut body_b = body.clone();
        body_b.insert("comicTitle".into(), json!("书:B"));
        let got_b = body_json(post_check(axum::extract::State(state.clone()), axum::Json(body_b)).await).await;
        assert_eq!(got_b["ok"], json!(true), "{got_b}");
        let dir_b = custom.join(safe_name("书:B"));
        assert_eq!(got_b["dir"], json!(dir_b.to_string_lossy().to_string()));
        assert_eq!(got_b["chapters"][0]["exists"], json!(false), "不同书同名话不能撞名");

        // 改标题（加「精校」）且换成新命名格式仍认同一话
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::write(dir_a.join("书_A 第2话 开始.zip"), b"newzip").unwrap();
        let mut body2 = body.clone();
        body2.insert(
            "chapters".into(),
            json!([{"id": "2", "title": "第2话 开始 精校", "index": 2, "chapterNo": "2"}]),
        );
        let got2 = body_json(post_check(axum::extract::State(state.clone()), axum::Json(body2)).await).await;
        assert_eq!(got2["chapters"][0]["exists"], json!(true), "改标题后仍认已下载：{got2}");
        let _ = std::fs::remove_dir_all(data.parent().unwrap());
    }

    #[test]
    fn resolve_final_dir_appends_book_subdir_and_avoids_duplicate_tail() {
        let (data, manga) = tmp("resolvedir");
        let mut cfg = Map::new();
        let base = manga.join("在线下载").join("书A");
        let got = resolve_final_dir(&cfg, &manga, &base.to_string_lossy(), "书A", &data).unwrap();
        assert_eq!(got, base, "最后一级已同名不重复拼");
        let got2 = resolve_final_dir(&cfg, &manga, &manga.to_string_lossy(), "书A", &data).unwrap();
        assert_eq!(got2, manga.join("书A"), "选 mangaRoot 时也拼 <书名> 子目录");
        let def = resolve_final_dir(&cfg, &manga, "", "书A", &data).unwrap();
        assert_eq!(def, base, "不传 destDir 时走默认 在线下载/<书名>");
        let bad = resolve_final_dir(&cfg, &manga, &data.to_string_lossy(), "书A", &data);
        assert!(bad.is_err(), "白名单外/data 目录必须拒绝");
        cfg.insert("mangaRoot".into(), json!(manga.to_string_lossy()));
        let _ = std::fs::remove_dir_all(data.parent().unwrap());
    }

    #[test]
    fn page_rejects_fake_html_and_accepts_real_image() {
        let (data, _) = tmp("fake");
        let dl = OnlineDl::new(&data);
        let id = dl.next_id();
        let dir = dl.tmp_root().join(&id);
        std::fs::create_dir_all(dir.join("meta")).unwrap();
        std::fs::create_dir_all(dir.join("pages")).unwrap();
        let job = Job {
            id: id.clone(),
            source: "s".into(),
            comic_id: "1".into(),
            comic_title: "书".into(),
            chapter_id: "c".into(),
            chapter_title: "第一话".into(),
            chapter_index: 1,
            total: 1,
            dest_dir: None,
            dir,
            pages: BTreeMap::new(),
            status: "running".into(),
        };
        write_meta(&job).unwrap();
        dl.jobs.lock().unwrap().insert(id.clone(), job);
        let err = write_page(&dl, &id, 1, b"<html>not image</html>").err().unwrap_or_default();
        assert!(err.contains("不是有效图片"), "{err}");
        let err = write_page(&dl, &id, 1, b"not an image at all").err().unwrap_or_default();
        assert!(!err.is_empty());
        let got = write_page(&dl, &id, 1, &png()).expect("real png");
        assert_eq!(got["done"], 1);
        let err = write_page(&dl, &id, 2, &png()).err().unwrap_or_default();
        assert!(err.contains("越界"), "{err}");
        let _ = std::fs::remove_dir_all(data.parent().unwrap());
    }

    #[test]
    fn finish_requires_all_pages_and_packs_only_pages_into_zip() {
        let (data, manga) = tmp("finish");
        let dl = OnlineDl::new(&data);
        let id = dl.next_id();
        let dir = dl.tmp_root().join(&id);
        std::fs::create_dir_all(dir.join("meta")).unwrap();
        std::fs::create_dir_all(dir.join("pages")).unwrap();
        let job = Job {
            id: id.clone(),
            source: "s".into(),
            comic_id: "1".into(),
            comic_title: "书名".into(),
            chapter_id: "c".into(),
            chapter_title: "第一话".into(),
            chapter_index: 1,
            total: 2,
            dest_dir: None,
            dir: dir.clone(),
            pages: BTreeMap::new(),
            status: "running".into(),
        };
        write_meta(&job).unwrap();
        dl.jobs.lock().unwrap().insert(id.clone(), job);
        write_page(&dl, &id, 1, &png()).unwrap();
        let err = finish_job(&dl, &manga, &id, &Map::new()).err().unwrap_or_default();
        assert!(err.contains("还缺 1 页"), "{err}");
        let target_dir = online_root(&manga, "书名");
        let new_zip = target_dir.join("书名 第一话.zip");
        assert!(!new_zip.exists(), "缺页不许出包");
        assert!(!target_dir.join("书名 第一话.zip.part").exists());
        // 重传同页不增加计数
        write_page(&dl, &id, 1, &png()).unwrap();
        assert_eq!(finish_job(&dl, &manga, &id, &Map::new()).err().unwrap_or_default().contains("还缺 1 页"), true);
        write_page(&dl, &id, 2, &png()).unwrap();
        let got = finish_job(&dl, &manga, &id, &Map::new()).expect("齐页应当出包");
        let zip = target_dir.join("书名 第一话.zip");
        assert_eq!(got["pages"], 2);
        assert!(zip.is_file(), "{}", zip.display());
        assert!(!target_dir.join("书名 第一话.zip.part").exists());
        let entries = mh_core::media::archive_entries(&zip);
        assert_eq!(entries, vec!["0001.png".to_string(), "0002.png".to_string()], "zip 只打 pages/，不带 meta");
        assert!(!dir.exists(), "任务暂存目录要清理");
        let err = finish_job(&dl, &manga, &id, &Map::new()).err().unwrap_or_default();
        assert!(err.contains("不存在"), "{err}");
        let _ = std::fs::remove_dir_all(manga.parent().unwrap());
    }

#[test]
fn dest_dir_validation_whitelist_and_forbidden_dirs() {
    let (data, manga) = tmp("destval");
    let extra = data.parent().unwrap().join("extra_lib");
    std::fs::create_dir_all(&extra).unwrap();
    let mut cfg = Map::new();
    cfg.insert("sources".into(), json!([extra.to_string_lossy().to_string()]));
    cfg.insert("cacheRoot".into(), json!(data.parent().unwrap().join("cache").to_string_lossy()));
    cfg.insert("downloadRoot".into(), json!(data.parent().unwrap().join("dl").to_string_lossy()));

    let ok_dir = manga.join("在线下载").join("书A");
    assert!(validate_dest_dir(&cfg, &manga, &ok_dir.to_string_lossy(), &data).is_ok());
    assert!(validate_dest_dir(&cfg, &manga, &manga.to_string_lossy(), &data).is_ok(), "mangaRoot 本身在白名单内");
    assert!(validate_dest_dir(&cfg, &manga, &extra.join("书B").to_string_lossy(), &data).is_ok(), "附加目录在白名单内");
    let outside = data.parent().unwrap().join("not_allowed");
    assert!(validate_dest_dir(&cfg, &manga, &outside.to_string_lossy(), &data).is_err(), "非白名单目录拒绝");
    let trav = format!("{}{}..{}evil", manga.to_string_lossy(), std::path::MAIN_SEPARATOR, std::path::MAIN_SEPARATOR);
    assert!(validate_dest_dir(&cfg, &manga, &trav, &data).is_err(), ".. 必须拒绝");
    assert!(validate_dest_dir(&cfg, &manga, &data.to_string_lossy(), &data).is_err(), "data/ 必须拒绝");
    let extras = data.join("extras");
    assert!(validate_dest_dir(&cfg, &manga, &extras.to_string_lossy(), &data).is_err(), "extras/ 必须拒绝");
    let root = if cfg!(windows) { "C:////" } else { "/" };
    assert!(validate_dest_dir(&cfg, &manga, root, &data).is_err(), "盘根必须拒绝");
    let cache = cfg["cacheRoot"].as_str().unwrap_or("");
    assert!(validate_dest_dir(&cfg, &manga, cache, &data).is_err(), "cacheRoot 必须拒绝");
    let dl_root = cfg["downloadRoot"].as_str().unwrap_or("");
    assert!(validate_dest_dir(&cfg, &manga, dl_root, &data).is_err(), "downloadRoot 必须拒绝");
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}

#[test]
fn webp_page_is_converted_to_jpeg_and_png_stays_raw() {
    let (data, _) = tmp("fmt");
    let dl = OnlineDl::new(&data);
    let id = dl.next_id();
    let dir = dl.tmp_root().join(&id);
    std::fs::create_dir_all(dir.join("meta")).unwrap();
    std::fs::create_dir_all(dir.join("pages")).unwrap();
    let job = Job {
        id: id.clone(), source: "s".into(), comic_id: "1".into(), comic_title: "书".into(),
        chapter_id: "c".into(), chapter_title: "第一话".into(), chapter_index: 1, total: 2,
        dest_dir: None, dir: dir.clone(), pages: BTreeMap::new(), status: "running".into(),
    };
    write_meta(&job).unwrap();
    dl.jobs.lock().unwrap().insert(id.clone(), job);
    let img = image::DynamicImage::new_rgb8(16, 16);
    let mut wb = std::io::Cursor::new(Vec::new());
    img.write_to(&mut wb, image::ImageFormat::WebP).expect("encode webp");
    let raw_png = png();
    write_page(&dl, &id, 1, wb.get_ref()).expect("webp accepted");
    write_page(&dl, &id, 2, &raw_png).expect("png accepted");
    let guard = dl.jobs.lock().unwrap();
    let j = guard.get(&id).unwrap();
    assert_eq!(j.pages.get(&1).map(String::as_str), Some("jpg"));
    assert_eq!(j.pages.get(&2).map(String::as_str), Some("png"));
    let jpg = std::fs::read(dir.join("pages").join("0001.jpg")).unwrap();
    assert_eq!(&jpg[..2], &[0xff, 0xd8], "webp 必须转成 JPEG");
    assert_eq!(mh_core::render::decode_dims(&jpg).map(|d| (d.0 >= 8, d.1 >= 8)), Some((true, true)));
    assert_eq!(std::fs::read(dir.join("pages").join("0002.png")).unwrap(), raw_png, "PNG 原字节直存");
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}

#[test]
fn subs_ledger_roundtrips_recovers_corrupt_and_stays_out_of_sync_snapshot() {
    use crate::sync_snapshot::build_snapshot;
    let (data, manga) = tmp("subs");
    let path = subs_path(&data);
    std::fs::write(&path, b"{bad json").unwrap();
    let doc = load_subs(&data);
    assert_eq!(doc["version"], 1);
    assert!(doc["subs"].as_array().unwrap().is_empty(), "坏文件回默认空账本");
    let quarantined = std::fs::read_dir(&data)
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| e.file_name().to_string_lossy().starts_with("online_dl_subs.json.corrupt-"));
    assert!(quarantined, "坏文件必须隔离成 .corrupt-*");

    let dest = manga.join("在线下载").join("书A");
    let doc = json!({
        "version": 1,
        "subs": [{
            "id": "s:1", "sourceId": "s", "comicId": "1", "title": "书A",
            "destDir": dest.to_string_lossy(), "autoDl": true, "autoCloud": false,
            "storeKey": "", "makeLink": true,
            "chapters": {"e1": {"title": "第1话", "no": 1, "zip": dest.join("0001_第1话.zip").to_string_lossy(), "doneAt": 1766000000u64, "cloudQueued": false}}
        }]
    });
    save_subs(&data, &doc).unwrap();
    let back = load_subs(&data);
    assert_eq!(back["subs"][0]["id"], "s:1");
    assert_eq!(back["subs"][0]["chapters"]["e1"]["no"], 1);
    assert_eq!(back["subs"][0]["destDir"], dest.to_string_lossy().to_string());

    let online_home = data.parent().unwrap().join("online_home");
    std::fs::create_dir_all(&online_home).unwrap();
    let state = crate::state::AppState::with_home(
        std::path::PathBuf::from("web"),
        data.clone(),
        std::sync::Arc::new(crate::host::NullHost),
        crate::cloud::Hub::real(),
        online_home,
    );
    let snap = build_snapshot(&state, None);
    let text = snap.to_string();
    assert!(snap.get("onlineDlSubs").is_none(), "同步快照不能有 onlineDlSubs 分区");
    assert!(!text.contains("online_dl_subs"), "快照不能带本机追新账本");
    assert!(!text.contains("0001_第1话.zip"), "快照不能带本机 zip 路径");
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}


#[test]
fn resume_scans_existing_pages_and_finish_overwrites_existing_zip_atomically() {
    let (data, manga) = tmp("resume");
    let dl = OnlineDl::new(&data);
    let id = dl.next_id();
    let dir = dl.tmp_root().join(&id);
    std::fs::create_dir_all(dir.join("meta")).unwrap();
    std::fs::create_dir_all(dir.join("pages")).unwrap();
    let job = Job {
        id: id.clone(), source: "s".into(), comic_id: "1".into(), comic_title: "书".into(),
        chapter_id: "c".into(), chapter_title: "第一话".into(), chapter_index: 1, total: 3,
        dest_dir: None, dir: dir.clone(), pages: BTreeMap::new(), status: "running".into(),
    };
    write_meta(&job).unwrap();
    dl.jobs.lock().unwrap().insert(id.clone(), job);
    write_page(&dl, &id, 1, &png()).unwrap();
    write_page(&dl, &id, 3, &png()).unwrap();
    // 越界残留页会被扫描清理
    std::fs::write(dir.join("pages").join("0009.jpg"), png()).unwrap();
    cancel_job(&dl, &id, false);
    assert_eq!(dl.jobs.lock().unwrap().get(&id).map(|j| j.status.as_str()), Some("paused"));
    let scanned = scan_existing_pages(&dir.join("pages"), 3);
    assert_eq!(scanned.keys().copied().collect::<Vec<_>>(), vec![1, 3], "只认 1..=total 内可解码页");
    assert!(!dir.join("pages").join("0009.jpg").exists(), "越界残留要清掉");

    write_page(&dl, &id, 2, &png()).unwrap();
    let target_dir = online_root(&manga, "书");
    std::fs::create_dir_all(&target_dir).unwrap();
    std::fs::write(target_dir.join("0001_第一话.zip"), b"OLD-BROKEN-ZIP").unwrap();
    let cfg = Map::new();
    let got = finish_job(&dl, &manga, &id, &cfg).expect("齐页覆盖旧 zip");
    assert_eq!(got["count"], 3);
    let zip = target_dir.join("0001_第一话.zip");
    let entries = mh_core::media::archive_entries(&zip);
    assert_eq!(entries.len(), 3, "旧 zip 已被原子替换成新 3 页包");
    assert_eq!(missing_for_job(&dl, &id), Vec::<usize>::new());
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}


#[tokio::test]
async fn handlers_follow_spec_aliases_and_missing_array() {
    use crate::state::AppState;
    let (data, manga) = tmp("handlers");
    let online_home = data.parent().unwrap().join("ohome");
    std::fs::create_dir_all(&online_home).unwrap();
    let state = AppState::with_home(
        PathBuf::from("web"),
        data.clone(),
        std::sync::Arc::new(crate::host::NullHost),
        crate::cloud::Hub::real(),
        online_home,
    );
    let mut patch = Map::new();
    patch.insert("mangaRoot".into(), json!(manga.to_string_lossy().to_string()));
    state.store.save_config(&patch);

    let mut start_body = Map::new();
    start_body.insert("title".into(), json!("别名书"));
    start_body.insert("chapterTitle".into(), json!("第1话"));
    start_body.insert("chapterNo".into(), json!(1));
    start_body.insert("totalPages".into(), json!(2));
    let started = {
        let r = post_start(axum::extract::State(state.clone()), axum::Json(start_body.clone())).await;
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap_or_default();
        serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)
    };
    assert_eq!(started["ok"], json!(true), "{started}");
    assert_eq!(started["taskId"].is_string(), true, "必须返回 taskId");
    assert_eq!(started["zipName"], json!("别名书 第1话.zip"));
    assert_eq!(started["alreadyDone"], json!([]));
    let tid = started["taskId"].as_str().unwrap_or("").to_string();

    // 只写 1 页就 finish：返回 missing 数组且不产 zip
    let mut q1 = HashMap::new();
    q1.insert("taskId".to_string(), tid.clone());
    q1.insert("page".to_string(), "1".to_string());
    let p1 = post_page(axum::extract::State(state.clone()), axum::extract::Query(q1), axum::body::Bytes::from(png())).await;
    assert_eq!(p1.status(), axum::http::StatusCode::OK);
    let mut fb = Map::new();
    fb.insert("taskId".into(), json!(tid.clone()));
    let fin_bad = post_finish(axum::extract::State(state.clone()), axum::Json(fb.clone())).await;
    let fb_bytes = axum::body::to_bytes(fin_bad.into_body(), 1 << 20).await.unwrap_or_default();
    let fb_val: Value = serde_json::from_slice(&fb_bytes).unwrap_or(Value::Null);
    assert_eq!(fb_val["ok"], json!(false));
    assert_eq!(fb_val["missing"], json!([2]), "missing 必须列出缺页：{fb_val}");
    assert!(!online_root(&manga, "别名书").join("别名书 第1话.zip").exists());

    // 运行中重复 start 必须明确冲突，不能静默重置 running
    let conflict = {
        let r = post_start(axum::extract::State(state.clone()), axum::Json(start_body.clone())).await;
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap_or_default();
        serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)
    };
    assert_eq!(conflict["ok"], json!(false), "{conflict}");
    assert_eq!(conflict["conflict"], json!(true));
    assert!(conflict["error"].as_str().unwrap_or("").contains("正在下载"));

    // 暂停后再次 start 同一目标：幂等复用任务并返回 alreadyDone=[1]
    let mut cb = Map::new();
    cb.insert("taskId".into(), json!(tid.clone()));
    let _ = post_cancel(axum::extract::State(state.clone()), axum::Json(cb)).await;
    let started2 = {
        let r = post_start(axum::extract::State(state.clone()), axum::Json(start_body)).await;
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap_or_default();
        serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)
    };
    assert_eq!(started2["taskId"], json!(tid), "幂等复用任务");
    assert_eq!(started2["alreadyDone"], json!([1]), "返回已落盘页号供秒过");

    let pending = body_json(get_pending(axum::extract::State(state.clone())).await).await;
    assert_eq!(pending["items"][0]["status"], json!("running"), "pending 必须带 status：{pending}");

    let mut q2 = HashMap::new();
    q2.insert("taskId".to_string(), tid.clone());
    q2.insert("page".to_string(), "2".to_string());
    let _ = post_page(axum::extract::State(state.clone()), axum::extract::Query(q2), axum::body::Bytes::from(png())).await;
    let fin_ok = post_finish(axum::extract::State(state.clone()), axum::Json(fb)).await;
    let ok_bytes = axum::body::to_bytes(fin_ok.into_body(), 1 << 20).await.unwrap_or_default();
    let ok_val: Value = serde_json::from_slice(&ok_bytes).unwrap_or(Value::Null);
    assert_eq!(ok_val["ok"], json!(true), "{ok_val}");
    assert_eq!(ok_val["count"], json!(2));
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}

#[tokio::test]
async fn post_subs_partial_chapter_updates_merge_under_lock_without_losing_records() {
    let (state, data, _manga) = make_state("subs-merge");
    let mut sub0 = Map::new();
    sub0.insert("id".into(), json!("s:1"));
    sub0.insert("title".into(), json!("书"));
    sub0.insert("autoDl".into(), json!(true));
    sub0.insert("autoCloud".into(), json!(true));
    sub0.insert("chapters".into(), json!({"e1": {"title": "第1话", "no": "1", "cloudQueued": true}}));
    let mut b0 = Map::new();
    b0.insert("sub".into(), Value::Object(sub0));
    let r0 = body_json(post_subs(axum::extract::State(state.clone()), axum::Json(b0)).await).await;
    assert_eq!(r0["ok"], json!(true), "{r0}");

    // 只回传章节进度 patch（不带标量字段），另一个并发更新只写另一话
    let mut p1 = Map::new();
    p1.insert("id".into(), json!("s:1"));
    p1.insert("chapters".into(), json!({"e2": {"title": "第2话", "no": "2", "cloudQueued": false}}));
    let mut b1 = Map::new();
    b1.insert("sub".into(), Value::Object(p1));
    let _ = post_subs(axum::extract::State(state.clone()), axum::Json(b1)).await;
    let mut p2 = Map::new();
    p2.insert("id".into(), json!("s:1"));
    p2.insert("chapters".into(), json!({"e3": {"title": "第3话", "no": "3", "cloudQueued": true}}));
    let mut b2 = Map::new();
    b2.insert("sub".into(), Value::Object(p2));
    let _ = post_subs(axum::extract::State(state.clone()), axum::Json(b2)).await;

    // 改勾选（只改标量）不能擦掉已有 chapters
    let mut p3 = Map::new();
    p3.insert("id".into(), json!("s:1"));
    p3.insert("autoCloud".into(), json!(false));
    let mut b3 = Map::new();
    b3.insert("sub".into(), Value::Object(p3));
    let r3 = body_json(post_subs(axum::extract::State(state.clone()), axum::Json(b3)).await).await;
    let sub = &r3["doc"]["subs"][0];
    assert_eq!(sub["autoCloud"], json!(false), "标量更新生效");
    assert_eq!(sub["autoDl"], json!(true), "未提交标量保留");
    assert!(sub["chapters"].get("e1").is_some() && sub["chapters"].get("e2").is_some()
        && sub["chapters"].get("e3").is_some(), "三话章节记录都不能丢：{sub}");
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}

#[tokio::test]
async fn manual_check_gate_rejects_within_30s_and_allows_after_31s() {
    assert!(manual_gate(0, 1000, 30).is_ok(), "从未触发过放行");
    assert!(manual_gate(1000, 1029, 30).is_err(), "29 秒内拒绝");
    assert_eq!(manual_gate(1000, 1029, 30).unwrap_err(), 1);
    assert!(manual_gate(1000, 1031, 30).is_ok(), "31 秒放行");
    let mut doc = json!({"version": 1, "subs": []});
    assert!(apply_manual_gate(&mut doc, 1000, 30).is_ok());
    assert_eq!(doc["_meta"]["lastManualAt"], json!(1000));
    assert!(apply_manual_gate(&mut doc, 1010, 30).is_err());

    let (state, data, _manga) = make_state("manual-gate");
    let mut b = Map::new();
    b.insert("action".into(), json!("checkManual"));
    let first = body_json(post_subs(axum::extract::State(state.clone()), axum::Json(b.clone())).await).await;
    assert_eq!(first["ok"], json!(true), "{first}");
    let second = body_json(post_subs(axum::extract::State(state.clone()), axum::Json(b)).await).await;
    assert_eq!(second["ok"], json!(false));
    assert_eq!(second["cooldown"], json!(true));
    assert!(second["retryAfterSec"].as_i64().unwrap_or(0) >= 29, "{second}");
    let saved = load_subs(&data);
    assert!(saved["_meta"]["lastManualAt"].as_i64().unwrap_or(0) > 0, "时间戳持久化到账本顶层");
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}

#[tokio::test]
async fn post_start_rejects_other_running_job_and_reports_conflict_flag() {
    let (state, data, _manga) = make_state("start-conflict");
    let mut a = Map::new();
    a.insert("comicTitle".into(), json!("书A"));
    a.insert("chapterTitle".into(), json!("第1话"));
    a.insert("chapterNo".into(), json!("1"));
    a.insert("total".into(), json!(1));
    let ra = body_json(post_start(axum::extract::State(state.clone()), axum::Json(a.clone())).await).await;
    assert_eq!(ra["ok"], json!(true), "{ra}");
    let mut b = Map::new();
    b.insert("comicTitle".into(), json!("书B"));
    b.insert("chapterTitle".into(), json!("第1话"));
    b.insert("chapterNo".into(), json!("1"));
    b.insert("total".into(), json!(1));
    let rb = body_json(post_start(axum::extract::State(state.clone()), axum::Json(b)).await).await;
    assert_eq!(rb["ok"], json!(false), "{rb}");
    assert_eq!(rb["conflict"], json!(true));
    assert!(rb["error"].as_str().unwrap_or("").contains("进行中"), "{rb}");
    let _ = std::fs::remove_dir_all(data.parent().unwrap());
}
