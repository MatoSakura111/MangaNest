use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::part_a::{pending_merge, pending_take};

    /// 串行化所有操作全局 `PENDING_SCAN_ROOTS` 的测试，避免并行测试互相清空/污染集合。
    fn pending_guard() -> std::sync::MutexGuard<'static, ()> {
        static L: std::sync::Mutex<()> = std::sync::Mutex::new(());
        L.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn tmp(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let id = N.fetch_add(1, Ordering::SeqCst);
        let d = std::env::temp_dir().join(format!(
            "mh-ani-test-{tag}-{}-{}-{}",
            std::process::id(),
            now_secs() as u64,
            id
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 造几个 16MB 的稀疏文件（够体积门槛，又不真占盘）。
    fn fake_eps(dir: &Path, n: usize) {
        std::fs::create_dir_all(dir).unwrap();
        for i in 1..=n {
            let p = dir.join(format!("某番 第{i:02}话 [字幕组].mp4"));
            let f = std::fs::File::create(&p).unwrap();
            f.set_len(16 * 1024 * 1024).unwrap();
        }
    }

    fn wait_scan(svc: &Arc<AnimeService>) {
        for _ in 0..400 {
            let st = svc.status();
            if st["running"] == false {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("扫描 8 秒没结束：{}", svc.status());
    }

    #[test]
    fn scan_then_list_returns_series_and_writes_index() {
        let data = tmp("scan");
        // 动画库根**不能放在 data 下**：data 目录本身是屏蔽项（缓存落点）
        let lib = tmp("scan-lib");
        fake_eps(&lib.join("某番"), 3);
        let mut cfg = Map::new();
        cfg.insert("animeRoot".into(), json!(lib.to_string_lossy()));
        let svc = Arc::new(AnimeService::new());

        let st = svc.start_scan(cfg.clone(), data.clone(), None, "单测");
        assert_eq!(st["running"], true, "{st}");
        wait_scan(&svc);

        assert!(data.join("anime_index.json").is_file(), "扫完要落索引");
        let doc = anime::load_index(&data.join("anime_index.json"));
        assert_eq!(doc.files.len(), 3);
        assert_eq!(doc.ver, anime::RULES_VER);

        let got = svc.list_payload(&cfg, &data);
        assert_eq!(got["ok"], true);
        assert_eq!(got["total"], 1, "{got}");
        assert_eq!(got["episodes"], 3);
        assert!(got["age"].as_i64().unwrap_or(-9) >= 0);
        let s = &got["series"][0];
        assert_eq!(s["count"], 3);
        assert_eq!(s["name"], "某番");
        assert_eq!(s["eps"][2]["e"], 3);
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&lib);
    }

    /// 定向扫描（例如"刚下完一部"）只能动它自己那棵目录，
    /// **别的番一条都不许少** —— 落索引是按整份重写的，不合并就把库冲没了。
    #[test]
    fn targeted_scan_merges_into_other_series() {
        let data = tmp("targeted");
        let a = tmp("targeted-a");
        let b = tmp("targeted-b");
        fake_eps(&a.join("甲番"), 2);
        fake_eps(&b.join("乙番"), 2);
        let cfg = Map::new();
        let svc = Arc::new(AnimeService::new());

        let roots = vec![a.to_string_lossy().to_string(), b.to_string_lossy().to_string()];
        svc.start_scan(cfg.clone(), data.clone(), Some(roots), "全量");
        wait_scan(&svc);
        let doc = anime::load_index(&data.join("anime_index.json"));
        assert_eq!(doc.files.len(), 4, "两部各 2 集");

        // 甲番多下一集，然后只扫它
        fake_eps(&a.join("甲番"), 3);
        let only_a = vec![a.to_string_lossy().to_string()];
        svc.start_scan(cfg.clone(), data.clone(), Some(only_a), "下载完成");
        wait_scan(&svc);
        let doc = anime::load_index(&data.join("anime_index.json"));
        assert_eq!(doc.files.len(), 5, "乙番两集必须还在：{doc:?}");
        let b_files = doc
            .files
            .iter()
            .filter(|f| f.path.contains("乙番"))
            .count();
        assert_eq!(b_files, 2, "定向扫描不能把别的目录冲掉");
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }

    #[test]
    fn list_is_read_only_and_marks_missing_index() {
        let data = tmp("empty");
        let svc = AnimeService::new();
        // 指向不存在的根：确保「旧版兜底自动重扫」不会因默认根恰好存在而被触发，
        // 本次只验证「看列表不写盘」。
        let mut cfg = Map::new();
        cfg.insert("animeRoot".into(), json!(data.join("missing-root").to_string_lossy()));
        let got = svc.list_payload(&cfg, &data);
        assert_eq!(got["ok"], true);
        assert_eq!(got["total"], 0);
        assert_eq!(got["indexed"], 0);
        assert_eq!(got["age"], -1, "没索引 → 前端会自动起一次扫描");
        assert!(!data.join("anime_index.json").exists(), "看列表不该写盘");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn old_rules_index_keeps_files_as_stale_fallback() {
        let data = tmp("oldver");
        std::fs::write(
            data.join("anime_index.json"),
            r#"{"ver":1,"ts":123,"files":[{"path":"C:/x/第1话.mp4","name":"第1话.mp4","size":999,"mtime":1}]}"#
                .as_bytes(),
        )
        .unwrap();
        let svc = AnimeService::new();
        let got = svc.list_payload(&Map::new(), &data);
        // 旧版索引不再清空：文件列表保留（兜底），但仍标 stale（age=-1）以便重扫升级。
        assert_eq!(got["age"], -1);
        assert_eq!(got["indexed"], 1, "旧版索引的文件必须保留，不能变 0：{got}");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// ver=2（部署目录真实情况）落到 list_payload：兜底返回全部文件、标 stale；
    /// 且配置扫描根目录不存在时不自动重扫、不写盘（防空扫覆盖好索引）。
    #[test]
    fn ver2_index_returns_files_and_skips_auto_rescan_without_roots() {
        let data = tmp("ver2-fallback");
        std::fs::write(
            data.join("anime_index.json"),
            r#"{"ver":2,"ts":1700000000.0,"files":[
                {"path":"D:/download/番A/第01话.mp4","name":"第01话.mp4","size":1,"mtime":1},
                {"path":"D:/download/番A/第02话.mp4","name":"第02话.mp4","size":1,"mtime":2},
                {"path":"F:/AAA/番B/第01话.mp4","name":"第01话.mp4","size":1,"mtime":3}]}"#.as_bytes(),
        )
        .unwrap();
        let svc = AnimeService::new();
        // 指向一个不存在的扫描根：roots 不存在 → 不自动重扫。
        let mut cfg = Map::new();
        cfg.insert("animeRoot".into(), json!(data.join("no-such-root").to_string_lossy()));
        let got = svc.list_payload(&cfg, &data);
        assert_eq!(got["indexed"], 3, "ver=2 的 3 条文件必须兜底返回：{got}");
        assert_eq!(got["age"], -1, "旧版兜底仍是 stale");
        // 根目录不存在 → 不写盘（原文件保持 ver=2 不被覆盖）
        let after = anime::load_index(&data.join("anime_index.json"));
        assert_eq!(after.ver, 2, "没有可用根目录时不得空扫覆盖成 ver3/0 条");
        assert_eq!(after.files.len(), 3, "兜底文件不能被清空");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn mark_seen_round_trips_without_touching_other_records() {
        let data = tmp("seen");
        mark_seen(&data, r"F:/lib/某番/第01话.mp4");
        mark_seen(&data, r"F:/lib/某番/第02话.mp4");
        let got = seen_map(&data);
        // DS-10：规范写端为带毫秒 UTC ISO `...mmmZ`（与 Web toISOString 同形）。
        let seen_at = got[r"F:/lib/某番/第01话.mp4"].as_str().unwrap();
        assert_eq!(seen_at.len(), 24, "DS-10 规范格式应为 yyyy-MM-ddTHH:mm:ss.mmmZ：{seen_at}");
        assert!(seen_at.ends_with('Z'));
        assert!(parse_time_ms(&got[r"F:/lib/某番/第01话.mp4"]) > 0);
        assert_eq!(got.as_object().map(|o| o.len()), Some(2));
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn resume_orders_by_last_seen() {
        let data = tmp("resume");
        let files = vec![
            AnimeFile {
                path: "F:/lib/某番/第01话.mp4".into(),
                name: "第01话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_000,
                tag: "字幕组".into(),
                series: String::new(),
            },
            AnimeFile {
                path: "F:/lib/某番/第02话.mp4".into(),
                name: "第02话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_100,
                tag: "字幕组".into(),
                series: String::new(),
            },
        ];
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        std::fs::write(
            data.join("anime.json"),
            serde_json::to_vec(&json!({"seen": {
                "F:/lib/某番/第01话.mp4": "2026-11-20T10:00:00",
                "F:/lib/某番/第02话.mp4": "2026-11-21T10:00:00"
            }}))
            .unwrap(),
        )
        .unwrap();
        let svc = AnimeService::new();
        let got = svc.resume_items(&Map::new(), &data, 10);
        assert_eq!(got["ok"], true);
        let items = got["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "同一部只出一个'继续看'入口：{got}");
        assert!(items[0]["path"].as_str().unwrap().ends_with("第02话.mp4"));
        assert_eq!(items[0]["label"], "第 2 集");
        assert_eq!(items[0]["count"], 2);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn online_cards_fill_missing_series_only() {
        let data = tmp("online");
        std::fs::write(
            data.join("anime_online.json"),
            serde_json::to_vec(&json!({"items": {
                "k1": {"name": "只有线上的番", "eps": 12, "ts": 100.0, "sid": "123", "cover": "https://x/y.jpg", "seen": "第 3 集"},
                "k2": {"name": "某番", "eps": 3, "ts": 90.0}
            }}))
            .unwrap(),
        )
        .unwrap();
        let mut cfg = Map::new();
        cfg.insert("animeRoot".into(), json!("F://AnimeLibrary"));
        let have = vec![json!({"name": "某番", "dir": "F://AnimeLibrary//某番"})];
        let extra = online_cards(&cfg, &data, &have);
        assert_eq!(extra.len(), 1, "已经下载过的不重复出卡：{extra:?}");
        assert_eq!(extra[0]["name"], "只有线上的番");
        assert_eq!(extra[0]["count"], 12);
        assert_eq!(extra[0]["online"], true);
        assert!(extra[0]["dir"].as_str().unwrap_or("").ends_with("只有线上的番"));

        // 隐藏（animeBlocked 记卡片目录）后，在线卡也必须消失
        cfg.insert("animeBlocked".into(), json!([extra[0]["dir"].as_str().unwrap_or("")]));
        let hidden = online_cards(&cfg, &data, &have);
        assert!(hidden.is_empty(), "被隐藏的在线卡不该再出现：{hidden:?}");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn resume_advances_to_next_episode_when_finished() {
        let data = tmp("resume-next");
        let files = vec![
            AnimeFile {
                path: "F:/lib/某番/第05话.mp4".into(),
                name: "第05话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_000,
                tag: "字幕组".into(),
                series: String::new(),
            },
            AnimeFile {
                path: "F:/lib/某番/第06话.mp4".into(),
                name: "第06话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_100,
                tag: "字幕组".into(),
                series: String::new(),
            },
        ];
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        std::fs::write(
            data.join("anime.json"),
            serde_json::to_vec(&json!({
                "seen": { "F:/lib/某番/第05话.mp4": "2026-12-13T10:00:00" },
                "watch": {
                    "F:/lib/某番/第05话.mp4": {
                        "pos": 1390.0, "duration": 1440.0, "done": true, "at": "2026-12-13T10:00:00"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let svc = AnimeService::new();
        let got = svc.resume_items(&Map::new(), &data, 10);
        assert_eq!(got["ok"], true);
        let items = got["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0]["path"].as_str().unwrap().ends_with("第06话.mp4"));
        assert_eq!(items[0]["label"], "第 6 集");
        assert_eq!(items[0]["nextUp"], true);
        assert_eq!(items[0]["pos"], 0.0);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn online_resume_merges_and_preserves_progress_on_zero_touch() {
        let data = tmp("resume-online");
        let mut body = Map::new();
        body.insert("name".into(), json!("水星领航员 第一季"));
        body.insert("ep".into(), json!(5));
        body.insert("label".into(), json!("第 5 集"));
        body.insert("pos".into(), json!(325.0));
        body.insert("duration".into(), json!(1420.0));
        body.insert("done".into(), json!(false));
        body.insert("count".into(), json!(13));
        body.insert("cover".into(), json!("https://example.com/aria.jpg"));
        body.insert("sid".into(), json!("1001"));
        body.insert("source".into(), json!("girigiri"));
        let r1 = save_watch_progress(&data, &body);
        assert_eq!(r1["ok"], true);
        assert_eq!(r1["pos"], 325.0);

        // 模拟再次点开第 5 集时发的 0/0 心跳：不能抹掉已有 325 秒进度
        let mut touch = Map::new();
        touch.insert("name".into(), json!("水星领航员 第一季"));
        touch.insert("ep".into(), json!(5));
        touch.insert("pos".into(), json!(0.0));
        touch.insert("duration".into(), json!(0.0));
        touch.insert("done".into(), json!(false));
        let r2 = save_watch_progress(&data, &touch);
        assert_eq!(r2["pos"], 325.0);
        assert_eq!(r2["duration"], 1420.0);

        let svc = AnimeService::new();
        let got = svc.resume_items(&Map::new(), &data, 10);
        let items = got["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["online"], true);
        assert_eq!(items[0]["name"], "水星领航员 第一季");
        assert_eq!(items[0]["ep"], 5);
        assert_eq!(items[0]["pos"], 325.0);
        assert_eq!(items[0]["count"], 13);
        assert_eq!(items[0]["cover"], "https://example.com/aria.jpg");
        assert_eq!(items[0]["sid"], "1001");
        assert_eq!(items[0]["source"], "girigiri");

        // 标记第 5 集看完 → 继续观看自动推进到第 6 集
        let mut fin = Map::new();
        fin.insert("name".into(), json!("水星领航员 第一季"));
        fin.insert("ep".into(), json!(5));
        fin.insert("pos".into(), json!(1390.0));
        fin.insert("duration".into(), json!(1420.0));
        fin.insert("done".into(), json!(true));
        let _ = save_watch_progress(&data, &fin);
        let got2 = svc.resume_items(&Map::new(), &data, 10);
        let items2 = got2["items"].as_array().unwrap();
        assert_eq!(items2[0]["ep"], 6);
        assert_eq!(items2[0]["nextUp"], true);
        assert_eq!(items2[0]["pos"], 0.0);

        // 回看第 1 集或重播第 5 集前 30 秒，都不能让继续观看进度从第 6 集回退
        let mut back1 = Map::new();
        back1.insert("name".into(), json!("水星领航员 第一季"));
        back1.insert("ep".into(), json!(1));
        back1.insert("pos".into(), json!(45.0));
        back1.insert("duration".into(), json!(1420.0));
        back1.insert("done".into(), json!(false));
        let r_back = save_watch_progress(&data, &back1);
        assert_eq!(r_back["ep"], 1);
        assert_eq!(r_back["maxEp"], 5);
        assert_eq!(r_back["maxDone"], true);

        let mut rewatch5 = Map::new();
        rewatch5.insert("name".into(), json!("水星领航员 第一季"));
        rewatch5.insert("ep".into(), json!(5));
        rewatch5.insert("pos".into(), json!(30.0));
        rewatch5.insert("duration".into(), json!(1420.0));
        rewatch5.insert("done".into(), json!(false));
        let r_rw5 = save_watch_progress(&data, &rewatch5);
        assert_eq!(r_rw5["done"], true);
        assert_eq!(r_rw5["pos"], 1390.0);

        let got3 = svc.resume_items(&Map::new(), &data, 10);
        let items3 = got3["items"].as_array().unwrap();
        assert_eq!(items3[0]["ep"], 6);
        assert_eq!(items3[0]["nextUp"], true);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn resume_never_regresses_on_rewatch_or_legacy_online_data() {
        let data = tmp("resume-monotonic");
        let files = vec![
            AnimeFile {
                path: "F:/lib/某番/第01话.mp4".into(),
                name: "第01话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_000,
                tag: "字幕组".into(),
                series: String::new(),
            },
            AnimeFile {
                path: "F:/lib/某番/第05话.mp4".into(),
                name: "第05话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_100,
                tag: "字幕组".into(),
                series: String::new(),
            },
            AnimeFile {
                path: "F:/lib/某番/第06话.mp4".into(),
                name: "第06话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_200,
                tag: "字幕组".into(),
                series: String::new(),
            },
        ];
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        // 模拟本地第 5 集已看到最后两分钟，但随后在更晚时间点开了第 1 集；
        // 以及旧 onlineWatch 顶层曾被第 1 集覆盖、但 eps["5"] 已看完的场景。
        std::fs::write(
            data.join("anime.json"),
            serde_json::to_vec(&json!({
                "_schema": 2,
                "seen": {
                    "F:/lib/某番/第05话.mp4": "2026-12-13T10:00:00",
                    "F:/lib/某番/第01话.mp4": "2026-12-13T11:00:00"
                },
                "watch": {
                    "F:/lib/某番/第05话.mp4": {
                        "pos": 1310.0, "duration": 1440.0, "done": true, "at": "2026-12-13T10:00:00"
                    },
                    "F:/lib/某番/第01话.mp4": {
                        "pos": 25.0, "duration": 1440.0, "done": false, "at": "2026-12-13T11:00:00"
                    }
                },
                "onlineWatch": {
                    "水星领航员第一季": {
                        "name": "水星领航员 第一季",
                        "ep": 1,
                        "label": "第 1 集",
                        "pos": 0.0,
                        "duration": 0.0,
                        "done": false,
                        "count": 13,
                        "at": "2026-12-13T12:00:00",
                        "eps": {
                            "1": { "pos": 0.0, "duration": 0.0, "done": false, "at": "2026-12-13T12:00:00" },
                            "5": { "pos": 1390.0, "duration": 1420.0, "done": true, "at": "2026-12-13T11:30:00" }
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let svc = AnimeService::new();
        let got = svc.resume_items(&Map::new(), &data, 10);
        let items = got["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        // 两条记录都必须保持最远进度（第 6 集），不因后点第 1 集回退
        assert_eq!(items[0]["name"], "水星领航员 第一季");
        assert_eq!(items[0]["ep"], 6);
        assert_eq!(items[0]["nextUp"], true);
        assert_eq!(items[1]["name"], "某番");
        assert_eq!(items[1]["ep"], 6);
        assert_eq!(items[1]["nextUp"], true);

        // online_watch_map 读取旧数据时也应自动归一到第 5 集已完成
        let ow = online_watch_map(&data);
        assert_eq!(ow["水星领航员第一季"]["ep"], 5);
        assert_eq!(ow["水星领航员第一季"]["done"], true);

        // 重播本地第 5 集前 20 秒也不能抹掉 done 或缩小 pos
        let mut rw = Map::new();
        rw.insert("path".into(), json!("F:/lib/某番/第05话.mp4"));
        rw.insert("pos".into(), json!(20.0));
        rw.insert("duration".into(), json!(1440.0));
        rw.insert("done".into(), json!(false));
        let r_rw = save_watch_progress(&data, &rw);
        assert_eq!(r_rw["done"], true);
        assert_eq!(r_rw["pos"], 1310.0);

        let _ = std::fs::remove_dir_all(&data);
    }

    /// 真机案例（Bug 1）：「无职转生 第三季」本地卡与「无职转生Ⅲ 到了异世界就拿出真本事」
    /// 在线卡必须都经评分缓存 `anime_scores.json` 解析到同一个 Bangumi sid=501963，
    /// 合并成 1 张续播卡且各源进度独立保留、本地封面不被远程 cover 顶掉。
    ///
    /// 键格式与真机 `data/anime_scores.json` 逐字一致：`q:{name_key}|s3|zh`（第三季两种写法都命中）。
    #[test]
    fn cached_bgm_sid_mushoku_s3_merges_local_and_online_resume() {
        let data = tmp("bgm-sid-501963");
        seed_mushoku_scores(&data);

        assert_eq!(cached_bgm_sid(&data, "无职转生 第三季"), 501963, "本地「第三季」应解析到 501963");
        assert_eq!(
            cached_bgm_sid(&data, "无职转生Ⅲ 到了异世界就拿出真本事"),
            501963,
            "在线「Ⅲ 到了异世界…」应解析到 501963"
        );
        assert_eq!(
            cached_bgm_sid(&data, "无职转生 第二季"),
            400000,
            "第二季应取自身 sid，不跨季串号"
        );
        assert_ne!(
            cached_bgm_sid(&data, "无职转生 第二季"),
            501963,
            "第二季绝不能误判成第三季的 501963"
        );

        // —— 走 resume 真实组装路径：本地卡（有 eps + 缓存补 501963）+ 在线卡（bgmSid=0，靠 cached 补 501963）——
        seed_mushoku_index_and_doc(&data);

        let svc = AnimeService::new();
        let got = svc.resume_items(&Map::new(), &data, 10);
        let items = got["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "同一 bgm sid 的本地+在线必须合成 1 张续播卡，不得裂成两张");
        let card = &items[0];
        assert_eq!(card["key"].as_str(), Some("bgm:501963"), "合并卡键必须是 bgm:501963");
        let targets = card["targets"].as_array().unwrap();
        assert_eq!(targets.len(), 2, "本地/在线各保留一个独立 target");
        let t_local = targets.iter().find(|t| t["sourceKind"] == "local").expect("缺本地 target");
        let t_online = targets.iter().find(|t| t["sourceKind"] == "online").expect("缺在线 target");
        assert_eq!(t_local["ep"].as_u64(), Some(2), "本地进度必须保留（第 2 集）");
        assert!(
            t_local["path"].as_str().unwrap_or("").contains("第02话"),
            "本地路径必须保留"
        );
        assert!(
            t_local
                .get("cover")
                .and_then(Value::as_str)
                .map(|s| s.trim().is_empty())
                .unwrap_or(true),
            "本地 target 封面不得收远程图（应走 /api/anime/cover?dir=）"
        );
        assert_eq!(t_online["ep"].as_u64(), Some(3), "在线进度必须保留（不被本地卡吞掉）");
        assert_eq!(
            t_online["cover"].as_str(),
            Some("https://www.akianime.cc/upload/mushoku_s3.jpg"),
            "在线远程封面只留在在线 target"
        );
        assert_eq!(t_online["sid"].as_str(), Some("27119"));
        assert_eq!(t_online["source"].as_str(), Some("girigiri"));
        assert_eq!(
            t_online["bgmSid"].as_u64(),
            Some(501963),
            "在线源 bgmSid=0 时由 cached_bgm_sid 补成 501963"
        );
        assert_eq!(t_online["key"].as_str(), Some("bgm:501963"), "在线 target 必须带 canonical key");
        assert_eq!(t_online["online"].as_bool(), Some(true));
        assert_eq!(t_online["sourceKind"].as_str(), Some("online"));
        assert_eq!(t_online["onlineEp"].as_u64(), Some(3));
        assert_eq!(t_online["name"].as_str(), Some("无职转生Ⅲ 到了异世界就拿出真本事"));
        assert_eq!(t_online["count"].as_u64(), Some(14));
        // 本地 at 更晚 → 主卡为本地；顶层 cover 为空，前端回落到本地封面接口，不被远程图顶掉。
        assert_eq!(card["primaryTarget"]["sourceKind"].as_str(), Some("local"));
        assert!(
            card.get("cover")
                .and_then(Value::as_str)
                .map(|s| s.trim().is_empty())
                .unwrap_or(true),
            "本地主卡顶层 cover 必须为空，不被远程封面覆盖"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn online_resume_dto_carries_identity_fields() {
        let data = tmp("online-resume-identity");
        let name = "水星领航员 第一季";
        let nk = anime::name_key(name);
        std::fs::write(
            data.join("anime_online.json"),
            serde_json::to_vec(&json!({
                "items": {
                    (nk): {
                        "name": name, "eps": 13, "sid": "1001", "source": "girigiri",
                        "cover": "https://example.com/aria.jpg", "year": "2005",
                        "kind": "TV", "status": "完结", "desc": "水星领航员简介"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let mut body = Map::new();
        body.insert("name".into(), json!(name));
        body.insert("ep".into(), json!(5));
        body.insert("label".into(), json!("第 5 集"));
        body.insert("pos".into(), json!(325.0));
        body.insert("duration".into(), json!(1420.0));
        body.insert("done".into(), json!(false));
        body.insert("count".into(), json!(13));
        body.insert("sid".into(), json!("1001"));
        body.insert("source".into(), json!("girigiri"));
        body.insert("subject".into(), json!("水星领航员"));
        assert_eq!(save_watch_progress(&data, &body)["ok"], true);

        let svc = AnimeService::new();
        let got = svc.resume_items(&Map::new(), &data, 10);
        let items = got["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{got}");
        let card = &items[0];
        let key = card["key"].as_str().unwrap_or("");
        assert!(!key.is_empty(), "卡片必须有 canonical key：{card}");
        let target = card["targets"].as_array().unwrap()[0].clone();
        assert_eq!(target["key"].as_str(), Some(key), "在线 target 必须带 canonical key");
        assert_eq!(target["online"].as_bool(), Some(true));
        assert_eq!(target["sourceKind"].as_str(), Some("online"));
        assert_eq!(target["bgmSid"].as_u64(), Some(0));
        assert_eq!(target["sid"].as_str(), Some("1001"));
        assert_eq!(target["source"].as_str(), Some("girigiri"));
        assert_eq!(target["onlineEp"].as_u64(), Some(5));
        assert_eq!(target["name"].as_str(), Some(name));
        assert_eq!(target["count"].as_u64(), Some(13));
        assert_eq!(target["cover"].as_str(), Some("https://example.com/aria.jpg"));
        assert_eq!(target["subject"].as_str(), Some("水星领航员"));
        assert_eq!(target["year"].as_str(), Some("2005"));
        assert_eq!(target["kind"].as_str(), Some("TV"));
        assert_eq!(target["status"].as_str(), Some("完结"));
        assert_eq!(target["desc"].as_str(), Some("水星领航员简介"));
        // 顶层镜像与 primaryTarget 同步携带 canonical 身份与展示字段。
        assert_eq!(card["online"].as_bool(), Some(true));
        assert_eq!(card["sourceKind"].as_str(), Some("online"));
        assert_eq!(card["bgmSid"].as_u64(), Some(0));
        assert_eq!(card["onlineEp"].as_u64(), Some(5));
        assert_eq!(card["sid"].as_str(), Some("1001"));
        assert_eq!(card["source"].as_str(), Some("girigiri"));
        assert_eq!(card["name"].as_str(), Some(name));
        assert_eq!(card["count"].as_u64(), Some(13));
        assert_eq!(card["cover"].as_str(), Some("https://example.com/aria.jpg"));
        assert_eq!(card["primaryTarget"]["key"].as_str(), Some(key));
        assert_eq!(card["primaryTarget"]["onlineEp"].as_u64(), Some(5));
        let _ = std::fs::remove_dir_all(&data);
    }

    /// Bug-2：合并同 bgmSid 卡片时，主卡缺分（score<=0）必须继承 donor 的正分。
    #[test]
    fn merge_card_inherits_donor_score_when_primary_missing() {
        let mut series = vec![
            json!({
                "name": "某番", "dir": "F:/lib/某番", "online": Value::Null,
                "count": 12, "cover": Value::Null, "eps": [{"e": 1}],
                "bgmSid": 501963, "score": 0, "sites": []
            }),
            json!({
                "name": "某番 在线", "dir": "D:/dl/某番", "online": true,
                "count": 12, "cover": "https://www.akianime.cc/upload/a.jpg",
                "eps": [], "bgmSid": 501963, "score": 8.2,
                "source": "girigiri", "sid": "27119", "sites": []
            }),
        ];
        merge_series_by_bgm(&mut series);
        assert_eq!(series.len(), 1, "同 bgmSid 应合并为 1 张");
        assert_eq!(series[0]["score"].as_f64(), Some(8.2), "主卡缺分时应继承 donor 的 8.2 分");
    }

    /// 写真机同款 `anime_scores.json`：第三季两种写法都落到 501963，第二季独立 400000。
    fn seed_mushoku_scores(data: &Path) {
        let local_name = "无职转生 第三季";
        let online_name = "无职转生Ⅲ 到了异世界就拿出真本事";
        // 用与线上缓存同一套 key 生成规则构造沙盒键，并逐字校验与真机文件一致（防 normalize 漂移）。
        let s_local = anime::title::parse_title(local_name).season.unwrap_or(1);
        let s_online = anime::title::parse_title(online_name).season.unwrap_or(1);
        let k_local = format!("q:{}|s{}|zh", anime::name_key(local_name), s_local);
        let k_online = format!("q:{}|s{}|zh", anime::name_key(online_name), s_online);
        assert_eq!(k_local, "q:无职转生 第三季|s3|zh", "本地键应与真机缓存一致");
        assert_eq!(
            k_online, "q:无职转生ⅲ 到了异世界就拿出真本事|s3|zh",
            "在线键应与真机缓存一致（Ⅲ 归一为小写罗马数字 ⅲ）"
        );
        // 第二季一条独立键（sid 不同）：验证季号隔离，绝不串到第三季的 501963。
        let k_s2 = format!("q:{}|s2|zh", anime::name_key("无职转生 第二季"));
        let mut scores = Map::new();
        scores.insert(k_local, json!({"sid": 501963}));
        scores.insert(k_online, json!({"sid": 501963}));
        scores.insert(k_s2, json!({"sid": 400000}));
        std::fs::write(
            data.join("anime_scores.json"),
            serde_json::to_vec(&Value::Object(scores)).unwrap(),
        )
        .unwrap();
    }

    /// 写本地第三季三集索引 + 真机同款 anime.json（本地看第 2 集、在线看第 3 集）。
    fn seed_mushoku_index_and_doc(data: &Path) {
        let mut files = Vec::new();
        for (i, mtime) in [(1u32, 1_700_000_000i64), (2, 1_700_000_100), (3, 1_700_000_200)] {
            files.push(AnimeFile {
                path: format!("F:/lib/无职转生 第三季/第{i:02}话.mp4"),
                name: format!("第{i:02}话.mp4"),
                size: 30 * 1024 * 1024,
                mtime,
                tag: "字幕组".into(),
                series: String::new(),
            });
        }
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        std::fs::write(
            data.join("anime.json"),
            serde_json::to_vec(&json!({
                "_schema": 2,
                "seen": { "F:/lib/无职转生 第三季/第02话.mp4": "2026-12-30T12:00:00" },
                "watch": {
                    "F:/lib/无职转生 第三季/第02话.mp4": {
                        "pos": 100.0, "duration": 1440.0, "done": false, "at": "2026-12-30T12:00:00"
                    }
                },
                "onlineWatch": {
                    "无职转生ⅲ 到了异世界就拿出真本事": {
                        "name": "无职转生Ⅲ 到了异世界就拿出真本事",
                        "ep": 3, "label": "第 3 集",
                        "pos": 6.0, "duration": 100.0, "done": false,
                        "count": 14, "at": "2026-12-29T12:00:00",
                        "cover": "https://www.akianime.cc/upload/mushoku_s3.jpg",
                        "sid": "27119", "source": "girigiri"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn manage_watch_progress_supports_custom_ep_pin_hide_and_reset() {
        let data = tmp("resume-manage");
        let svc = AnimeService::new();
        let cfg = Map::new();

        // 自定义设置在线番「水星领航员」已看到第 4 集（已完成）→ 继续观看推进到第 5 集
        let mut b1 = Map::new();
        b1.insert("action".into(), json!("set_ep"));
        b1.insert("name".into(), json!("水星领航员 第一季"));
        b1.insert("ep".into(), json!(4));
        b1.insert("done".into(), json!(true));
        b1.insert("count".into(), json!(13));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &b1)["ok"], true);
        let r1 = svc.resume_items(&cfg, &data, 10);
        assert_eq!(r1["items"][0]["ep"], 5);
        assert_eq!(r1["items"][0]["nextUp"], true);

        // 手动覆写回第 2 集（未看完）→ 允许用户主动修正进度
        let mut b2 = Map::new();
        b2.insert("action".into(), json!("set_ep"));
        b2.insert("name".into(), json!("水星领航员 第一季"));
        b2.insert("ep".into(), json!(2));
        b2.insert("done".into(), json!(false));
        b2.insert("count".into(), json!(13));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &b2)["ok"], true);
        let r2 = svc.resume_items(&cfg, &data, 10);
        assert_eq!(r2["items"][0]["ep"], 2);
        assert_eq!(r2["items"][0]["done"], false);

        // 置顶开关
        let mut bp = Map::new();
        bp.insert("action".into(), json!("pin"));
        bp.insert("name".into(), json!("水星领航员 第一季"));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bp)["pinned"], true);
        assert_eq!(svc.resume_items(&cfg, &data, 10)["items"][0]["pinned"], true);

        // 移出继续观看
        let mut bh = Map::new();
        bh.insert("action".into(), json!("hide"));
        bh.insert("name".into(), json!("水星领航员 第一季"));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bh)["hidden"], true);
        assert_eq!(svc.resume_items(&cfg, &data, 10)["items"].as_array().unwrap().len(), 0);

        // 标为全部已看（会解除移出并设为第 13 集 done）
        let mut ba = Map::new();
        ba.insert("action".into(), json!("mark_all"));
        ba.insert("name".into(), json!("水星领航员 第一季"));
        ba.insert("count".into(), json!(13));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &ba)["ep"], 13);
        let r3 = svc.resume_items(&cfg, &data, 10);
        assert_eq!(r3["items"][0]["ep"], 13);
        assert_eq!(r3["items"][0]["done"], true);

        // 手动设置 / 取消 / 清除「已看完」覆盖状态
        let mut bf = Map::new();
        bf.insert("action".into(), json!("set_finished"));
        bf.insert("name".into(), json!("水星领航员 第一季"));
        bf.insert("value".into(), json!(true));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bf)["finished"], true);
        let key = anime::identity::card_key(
            "水星领航员 第一季",
            "",
            0,
            anime::title::parse_title("水星领航员 第一季").kind,
        );
        assert_eq!(svc.list_payload(&cfg, &data)["seriesDone"][&key], true);
        bf.insert("value".into(), Value::Null);
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bf)["finished"], Value::Null);
        assert!(svc.list_payload(&cfg, &data)["seriesDone"].get(&key).is_none());

        // 重置全部进度
        let mut br = Map::new();
        br.insert("action".into(), json!("reset"));
        br.insert("name".into(), json!("水星领航员 第一季"));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &br)["reset"], true);
        assert_eq!(svc.resume_items(&cfg, &data, 10)["items"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn manage_watch_progress_supports_batch_finished_and_unhide() {
        let data = tmp("resume-batch");
        let svc = AnimeService::new();
        let cfg = Map::new();

        // 批量：一部标已看完、一部标未看完、一部清掉手动覆盖（value = null）
        let mut bm = Map::new();
        bm.insert("action".into(), json!("set_finished_many"));
        bm.insert(
            "items".into(),
            json!([
                {"name": "水星领航员 第一季", "dir": "", "value": true},
                {"name": "学生会也有洞！", "dir": "", "value": false},
                {"name": "进击的巨人", "dir": "", "value": null},
            ]),
        );
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bm)["updated"], 3);
        let done = svc.list_payload(&cfg, &data)["seriesDone"].clone();
        let ck = |n: &str| {
            anime::identity::card_key(n, "", 0, anime::title::parse_title(n).kind)
        };
        assert_eq!(done[&ck("水星领航员 第一季")], true);
        assert_eq!(done[&ck("学生会也有洞！")], false);
        assert!(done.get(&ck("进击的巨人")).is_none());

        // 撤销 = 按旧值整批回写（全部 null）→ seriesDone 与操作前逐键相等（空）
        let mut bu = Map::new();
        bu.insert("action".into(), json!("set_finished_many"));
        bu.insert(
            "items".into(),
            json!([
                {"name": "水星领航员 第一季", "dir": "", "value": null},
                {"name": "学生会也有洞！", "dir": "", "value": null},
                {"name": "进击的巨人", "dir": "", "value": null},
            ]),
        );
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bu)["updated"], 3);
        let after = svc.list_payload(&cfg, &data)["seriesDone"].clone();
        assert_eq!(after.as_object().map(|m| m.len()).unwrap_or(0), 0);

        // 移出继续观看后 unhide 能把条目放回来
        let mut be = Map::new();
        be.insert("action".into(), json!("set_ep"));
        be.insert("name".into(), json!("水星领航员 第一季"));
        be.insert("ep".into(), json!(4));
        be.insert("done".into(), json!(true));
        be.insert("count".into(), json!(13));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &be)["ok"], true);
        assert_eq!(svc.resume_items(&cfg, &data, 10)["items"].as_array().unwrap().len(), 1);

        let mut bh = Map::new();
        bh.insert("action".into(), json!("hide"));
        bh.insert("name".into(), json!("水星领航员 第一季"));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bh)["hidden"], true);
        assert_eq!(svc.resume_items(&cfg, &data, 10)["items"].as_array().unwrap().len(), 0);

        let mut bun = Map::new();
        bun.insert("action".into(), json!("unhide"));
        bun.insert("name".into(), json!("水星领航员 第一季"));
        assert_eq!(svc.manage_watch_progress(&cfg, &data, &bun)["hidden"], false);
        assert_eq!(svc.resume_items(&cfg, &data, 10)["items"].as_array().unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&data);
    }

    /// 回收站重做 R2：anime_index.json 收录磁盘全部文件，但 list_payload 用统一回收站集合
    /// 过滤 —— 回收站里的番不显示；从回收站移除后无需重扫，当场返回该番完整剧集。
    #[test]
    fn unified_trash_hides_from_list_but_index_keeps_files() {
        let data = tmp("r2-unified");
        let lib = tmp("r2-unified-lib");
        std::fs::create_dir_all(lib.join("某番")).unwrap();
        let mut files = Vec::new();
        for i in 1..=2i64 {
            let p = lib.join("某番").join(format!("第0{i}话.mp4"));
            std::fs::write(&p, b"x").unwrap();
            files.push(AnimeFile {
                path: p.to_string_lossy().to_string(),
                name: format!("第0{i}话.mp4"),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_000 + i,
                tag: "字幕组".into(),
                series: String::new(),
            });
        }
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        let svc = AnimeService::new();
        let cfg = Map::new();
        let lib_dir = lib.join("某番").to_string_lossy().to_string();

        // 无回收站记录：正常返回该番
        let shown = svc.list_payload(&cfg, &data);
        assert_eq!(shown["total"], 1, "{shown}");
        assert_eq!(shown["series"][0]["name"], "某番");

        // 记入统一回收站（模拟 block/回收站）：显示层隐藏，但 index 仍留 2 个文件
        crate::recycle_store::record_trashed(&data, &cfg, "anime", "某番", &lib_dir, "block");
        let hidden = svc.list_payload(&cfg, &data);
        assert_eq!(hidden["total"], 0, "回收站里的番不该显示：{hidden}");
        assert_eq!(
            anime::load_index(&data.join("anime_index.json")).files.len(),
            2,
            "索引必须保留磁盘文件（放出后才能组出剧集）"
        );

        // 从回收站移除（模拟 restore）：无需重扫，当场返回完整剧集
        crate::recycle_store::remove_trashed_by_path(&data, &lib_dir);
        let restored = svc.list_payload(&cfg, &data);
        assert_eq!(restored["total"], 1, "放回后应立即出现：{restored}");
        assert_eq!(restored["series"][0]["count"], 2);
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&lib);
    }

    /// 防幽灵卡：index 里有记录但磁盘文件已不存在时，list_payload 本轮不输出该卡，
    /// 且不改写索引本体（只是本轮 group 输入过滤）。
    #[test]
    fn list_payload_drops_index_records_whose_files_are_gone() {
        let data = tmp("ghost-index");
        let lib = tmp("ghost-lib");
        std::fs::create_dir_all(lib.join("某番")).unwrap();
        let mut files = Vec::new();
        for i in 1..=2i64 {
            let p = lib.join("某番").join(format!("第0{i}话.mp4"));
            std::fs::write(&p, b"x").unwrap();
            files.push(AnimeFile {
                path: p.to_string_lossy().to_string(),
                name: format!("第0{i}话.mp4"),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_000 + i,
                tag: "字幕组".into(),
                series: String::new(),
            });
        }
        // 幽灵：索引里有、磁盘上不存在
        files.push(AnimeFile {
            path: "F:/gone/幽灵番/第01话.mp4".into(),
            name: "第01话.mp4".into(),
            size: 30 * 1024 * 1024,
            mtime: 1_700_000_000,
            tag: "字幕组".into(),
            series: String::new(),
        });
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        let svc = AnimeService::new();
        let got = svc.list_payload(&Map::new(), &data);
        let names: Vec<&str> = got["series"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["name"].as_str())
            .collect();
        assert!(names.contains(&"某番"), "真实存在的番应显示：{got}");
        assert!(
            !names.iter().any(|n| n.contains("幽灵")),
            "磁盘已不存在的幽灵卡绝不能显示：{got}"
        );
        // 索引本体不被改写（本轮只过滤 group 输入）
        assert_eq!(
            anime::load_index(&data.join("anime_index.json")).files.len(),
            3,
            "索引本体不应被抹掉"
        );
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&lib);
    }

    #[test]
    fn read_anime_doc_strict_distinguishes_notfound_corrupt_and_bad_shape() {
        let data = tmp("strict-three");
        // NotFound：目录里没有 anime.json
        assert!(matches!(read_anime_doc_strict(&data), Err(ReadErr::NotFound)));
        // 损坏 JSON
        std::fs::write(data.join("anime.json"), b"{ broken").unwrap();
        assert!(matches!(read_anime_doc_strict(&data), Err(ReadErr::Corrupt(_))));
        // 顶层非 object（[]）
        std::fs::write(data.join("anime.json"), b"[1,2,3]").unwrap();
        assert!(matches!(read_anime_doc_strict(&data), Err(ReadErr::Corrupt(_))));
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn corrupt_anime_file_save_returns_not_ok_and_preserves_evidence() {
        let data = tmp("corrupt-save");
        // 预置 5 条 watch 的有效账本
        let seed = json!({
            "seen": {},
            "watch": {
                "F:/lib/某番/第01话.mp4": {"pos": 10.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:00:00"},
                "F:/lib/某番/第02话.mp4": {"pos": 20.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:00:00"},
                "F:/lib/某番/第03话.mp4": {"pos": 30.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:00:00"},
                "F:/lib/某番/第04话.mp4": {"pos": 40.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:00:00"},
                "F:/lib/某番/第05话.mp4": {"pos": 50.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:00:00"}
            },
            "onlineWatch": {}
        });
        std::fs::write(data.join("anime.json"), serde_json::to_vec(&seed).unwrap()).unwrap();
        assert_eq!(
            read_anime_doc(&data)["watch"].as_object().map(|m| m.len()),
            Some(5),
            "初态应有 5 条 watch"
        );
        // 模拟外部损坏（非法字节）
        let broken = b"{ broken".to_vec();
        std::fs::write(data.join("anime.json"), &broken).unwrap();

        let mut body = Map::new();
        body.insert("path".into(), json!("F:/lib/某番/第03话.mp4"));
        body.insert("pos".into(), json!(42.0));
        body.insert("duration".into(), json!(100.0));
        let out = save_watch_progress(&data, &body);
        assert_eq!(out["ok"], false, "损坏时必须回 ok:false：{out}");

        // 不得写回覆盖：anime.json 被隔离移走，绝不新建 242B 单条小文件把账本清空
        assert!(
            !data.join("anime.json").exists(),
            "损坏时禁止新建/覆盖 anime.json（防 242B 清空）"
        );
        let corrupt: Vec<_> = std::fs::read_dir(&data)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
            .collect();
        assert_eq!(corrupt.len(), 1, "应生成一个 .corrupt-* 隔离件");
        // 隔离件保留坏字节证据（未被 save 覆盖成小文档）
        assert_eq!(std::fs::read(corrupt[0].path()).unwrap(), broken);
        // backups/ 留字节副本
        let bk = data.join("backups");
        assert!(bk.is_dir(), "应在 backups/ 留字节副本");
        assert!(std::fs::read_dir(&bk).unwrap().count() >= 1, "backups/ 至少一份字节副本");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn concurrent_saves_of_different_paths_keep_all() {
        use std::sync::{Arc, Barrier};
        let data = tmp("concurrent-diff");
        let n = 20usize;
        let barrier = Arc::new(Barrier::new(n));
        let mut handles = Vec::new();
        for i in 0..n {
            let d = data.clone();
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                let mut body = Map::new();
                body.insert("path".into(), json!(format!("F:/lib/某番/第{i:02}话.mp4")));
                body.insert("pos".into(), json!(10.0 + i as f64));
                body.insert("duration".into(), json!(100.0));
                let out = save_watch_progress(&d, &body);
                assert_eq!(out["ok"], true, "{out}");
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let doc = read_anime_doc(&data);
        assert_eq!(
            doc["watch"].as_object().map(|m| m.len()),
            Some(n),
            "20 个不同 path 必须全部落盘（无丢更新）"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn concurrent_same_path_keeps_max_progress() {
        use std::sync::{Arc, Barrier};
        let data = tmp("concurrent-same");
        let n = 12u64;
        let barrier = Arc::new(Barrier::new(n as usize));
        let mut handles = Vec::new();
        for i in 1..=n {
            let d = data.clone();
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                let mut body = Map::new();
                body.insert("path".into(), json!("F:/lib/某番/第01话.mp4"));
                body.insert("pos".into(), json!(i as f64));
                body.insert("duration".into(), json!(100.0));
                body.insert("done".into(), json!(false));
                let _ = save_watch_progress(&d, &body);
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let doc = read_anime_doc(&data);
        let watch = doc["watch"].as_object().expect("watch 应是对象");
        assert_eq!(watch.len(), 1, "同 path 只应一条记录");
        let rec = watch.values().next().unwrap();
        assert_eq!(rec["pos"].as_f64(), Some(n as f64), "同 path 并发单调取最大=12");
        assert_eq!(rec["done"].as_bool(), Some(true), "12/100 应判完成");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn first_run_notfound_save_creates_file() {
        let data = tmp("first-run");
        let mut body = Map::new();
        body.insert("path".into(), json!("F:/lib/某番/第01话.mp4"));
        body.insert("pos".into(), json!(5.0));
        body.insert("duration".into(), json!(100.0));
        let out = save_watch_progress(&data, &body);
        assert_eq!(out["ok"], true, "{out}");
        assert!(data.join("anime.json").is_file(), "首次保存应创建 anime.json");
        let _ = std::fs::remove_dir_all(&data);
    }

    // ---------------- PKG-12：PL-03/04/09/10/12/13 + DS-10/11 ----------------

    fn online_prog_body(
        name: &str,
        ep: u64,
        label: &str,
        pos: f64,
        dur: f64,
        done: bool,
        session_seq: u64,
        progress_seq: u64,
        played_wall_ms: f64,
        client_updated_at: i64,
    ) -> Map<String, Value> {
        let mut body = Map::new();
        body.insert("name".into(), json!(name));
        body.insert("ep".into(), json!(ep));
        body.insert("label".into(), json!(label));
        body.insert("pos".into(), json!(pos));
        body.insert("duration".into(), json!(dur));
        body.insert("done".into(), json!(done));
        body.insert("count".into(), json!(24));
        body.insert("sessionSeq".into(), json!(session_seq));
        body.insert("progressSeq".into(), json!(progress_seq));
        body.insert("playedWallMs".into(), json!(played_wall_ms));
        body.insert("clientUpdatedAt".into(), json!(client_updated_at));
        body
    }

    #[test]
    fn online_anchor_keeps_unfinished_main_progress() {
        let data = tmp("pkg12-anchor");
        let b14 = online_prog_body("锚点测试番", 14, "第 14 集", 1200.0, 1440.0, false, 1, 1, 1_200_000.0, 1_700_000_000_000);
        let r14 = save_watch_progress(&data, &b14);
        assert_eq!(r14["ok"], true, "{r14}");
        assert_eq!(r14["maxEp"], 14);
        let b15 = online_prog_body("锚点测试番", 15, "第 15 集", 6.0, 1440.0, false, 2, 1, 6_000.0, 1_700_000_001_000);
        let r15 = save_watch_progress(&data, &b15);
        assert_eq!(r15["ok"], true, "{r15}");
        assert_eq!(r15["ep"], 15, "本集写入仍记账");
        assert_eq!(r15["pos"], 6.0);
        assert_eq!(r15["maxEp"], 14, "0:06 新集不得顶掉未完成主锚点");
        assert_eq!(r15["maxPos"], 1200.0);
        assert_eq!(r15["maxDone"], false);
        let doc = read_anime_doc(&data);
        let rec = doc["onlineWatch"].as_object().unwrap().values().next().unwrap();
        assert_eq!(rec["ep"], 14);
        assert_eq!(rec["pos"], 1200.0);
        assert_eq!(rec["done"], false);
        assert_eq!(rec["eps"]["15"]["pos"], 6.0);

        // 续看第 15 集到 120s（>= max(60s, 5%*1440=72s)）→ 顶层锚点提升到 15
        let b15b = online_prog_body("锚点测试番", 15, "第 15 集", 120.0, 1440.0, false, 3, 1, 120_000.0, 1_700_000_002_000);
        let r2 = save_watch_progress(&data, &b15b);
        assert_eq!(r2["maxEp"], 15);
        assert_eq!(r2["maxPos"], 120.0);

        // 旧主锚已完播 → 新集 6s 可推进顶层锚点
        let data2 = tmp("pkg12-anchor-done");
        let d14 = online_prog_body("锚点完播番", 14, "第 14 集", 1400.0, 1440.0, true, 1, 1, 1_400_000.0, 1_700_000_010_000);
        assert_eq!(save_watch_progress(&data2, &d14)["maxEp"], 14);
        let d15 = online_prog_body("锚点完播番", 15, "第 15 集", 6.0, 1440.0, false, 2, 1, 6_000.0, 1_700_000_011_000);
        let rd = save_watch_progress(&data2, &d15);
        assert_eq!(rd["maxEp"], 15, "上一集完播可推进新集锚点");
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&data2);
    }

    #[test]
    fn first_write_cap_rejects_polluted_pos_but_seek_allowed() {
        let data = tmp("pkg12-cap");
        let mut b2 = online_prog_body("首写污染番", 2, "第 2 集", 600.0, 1440.0, false, 1, 1, 0.0, 1_700_000_020_000);
        b2.insert("seek".into(), json!(false));
        let r = save_watch_progress(&data, &b2);
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["pos"], 0.0, "新集首写无 playedWallMs/seek 时高位应被拒，只记 0 起播");
        let doc = read_anime_doc(&data);
        let rec = doc["onlineWatch"].as_object().unwrap().values().next().unwrap();
        assert_eq!(rec["eps"]["2"]["pos"], 0.0);

        let mut b3 = online_prog_body("首写污染番", 3, "第 3 集", 600.0, 1440.0, false, 2, 1, 0.0, 1_700_000_021_000);
        b3.insert("seek".into(), json!(true));
        b3.insert("seekTarget".into(), json!(600.0));
        let r2 = save_watch_progress(&data, &b3);
        assert_eq!(r2["ok"], true, "{r2}");
        assert_eq!(r2["pos"], 600.0, "带 seek 标记到 600s 应接受");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn rewatch_and_session_progress_rules() {
        let data = tmp("pkg12-session");
        let name = "会话规则番";
        let at1 = "2026-12-30T00:00:01.000Z";
        let at2 = "2026-12-30T00:00:02.000Z";
        let at3 = "2026-12-30T00:00:03.000Z";
        let at4 = "2026-12-30T00:00:04.000Z";
        let s1 = online_prog_body(name, 14, "第 14 集", 1200.0, 1440.0, true, 1, 1, 1_200_000.0, 1000);
        let r1 = save_online_watch_progress(&data, &s1, name, 14, 1200.0, 1440.0, true, at1);
        assert_eq!(r1["pos"], 1200.0);
        let s2 = online_prog_body(name, 14, "第 14 集", 6.0, 1440.0, false, 2, 1, 6_000.0, 2000);
        let r2 = save_online_watch_progress(&data, &s2, name, 14, 6.0, 1440.0, false, at2);
        assert_eq!(r2["pos"], 6.0, "新会话同集接受新基线（支持重看）");
        assert_eq!(r2["done"], true, "已完成不回退");
        let s3 = online_prog_body(name, 14, "第 14 集", 3.0, 1440.0, false, 2, 2, 3_000.0, 3000);
        let r3 = save_online_watch_progress(&data, &s3, name, 14, 3.0, 1440.0, false, at3);
        assert_eq!(r3["pos"], 6.0, "同会话非 seek 迟到低值不回退");
        let mut s4 = online_prog_body(name, 14, "第 14 集", 2.0, 1440.0, false, 2, 3, 2_000.0, 4000);
        s4.insert("seek".into(), json!(true));
        s4.insert("seekTarget".into(), json!(2.0));
        let r4 = save_online_watch_progress(&data, &s4, name, 14, 2.0, 1440.0, false, at4);
        assert_eq!(r4["pos"], 2.0, "显式 seek 允许后退");
        assert_eq!(r4["done"], true);

        // 旧会话迟到：不改 pos/at/duration，仅 done OR
        let old = online_prog_body(name, 14, "第 14 集", 900.0, 1440.0, true, 1, 9, 900_000.0, 9000);
        let r_old = save_online_watch_progress(&data, &old, name, 14, 900.0, 1440.0, true, "2026-12-30T00:00:09.000Z");
        assert_eq!(r_old["pos"], 2.0, "旧会话迟到不改 pos");
        assert_eq!(r_old["at"], at4, "旧会话迟到不改 at");
        let doc = read_anime_doc(&data);
        let rec = doc["onlineWatch"].as_object().unwrap().values().next().unwrap();
        assert_eq!(rec["eps"]["14"]["done"], true);

        // 同会话旧 progressSeq 的陈旧包只允许 done OR
        let st1 = online_prog_body("陈旧包番", 5, "第 5 集", 100.0, 1440.0, false, 2, 5, 100_000.0, 5000);
        let p1 = save_online_watch_progress(&data, &st1, "陈旧包番", 5, 100.0, 1440.0, false, "2026-12-30T00:00:10.000Z");
        assert_eq!(p1["pos"], 100.0);
        let st_old = online_prog_body("陈旧包番", 5, "第 5 集", 900.0, 1440.0, true, 2, 4, 900_000.0, 6000);
        let p2 = save_online_watch_progress(&data, &st_old, "陈旧包番", 5, 900.0, 1440.0, true, "2026-12-30T00:00:11.000Z");
        assert_eq!(p2["pos"], 100.0, "旧 progressSeq 不得覆盖 pos");
        assert_eq!(p2["at"], "2026-12-30T00:00:10.000Z", "旧 progressSeq 不得刷新 at");
        assert_eq!(p2["done"], true, "done 事实单调可 OR");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn at_only_updates_on_newer_client_updated_at() {
        let data = tmp("pkg12-at-cta");
        let t2 = "2026-12-30T00:00:02.000Z";
        let t3 = "2026-12-30T00:00:03.000Z";
        let t4 = "2026-12-30T00:00:04.000Z";
        let b1 = online_prog_body("at 排序番", 1, "第 1 集", 100.0, 1440.0, false, 5, 1, 100_000.0, 2000);
        let r1 = save_online_watch_progress(&data, &b1, "at 排序番", 1, 100.0, 1440.0, false, t2);
        assert_eq!(r1["at"], t2);
        let b2 = online_prog_body("at 排序番", 1, "第 1 集", 150.0, 1440.0, false, 5, 2, 150_000.0, 1000);
        let r2 = save_online_watch_progress(&data, &b2, "at 排序番", 1, 150.0, 1440.0, false, t3);
        assert_eq!(r2["at"], t2, "clientUpdatedAt 更旧时 at 不得被刷新");
        assert_eq!(r2["pos"], 150.0);
        let doc = read_anime_doc(&data);
        let rec = doc["onlineWatch"].as_object().unwrap().values().next().unwrap();
        assert_eq!(rec["eps"]["1"]["at"], t2);
        assert_eq!(rec["eps"]["1"]["clientUpdatedAt"], 2000);
        let b3 = online_prog_body("at 排序番", 1, "第 1 集", 200.0, 1440.0, false, 5, 3, 200_000.0, 3000);
        let r3 = save_online_watch_progress(&data, &b3, "at 排序番", 1, 200.0, 1440.0, false, t4);
        assert_eq!(r3["at"], t4, "更新的 clientUpdatedAt 应推进 at");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn is_ep_done_table_driven() {
        let table = [
            (1368.0, 1440.0, false, true),
            (1320.0, 1440.0, false, true),
            (1295.0, 1440.0, false, false),
            (39.0, 40.0, false, true),
            (30.0, 40.0, false, false),
            (57.0, 60.0, false, true),
            (55.0, 60.0, false, false),
            (0.0, 0.0, true, true),
            (0.0, 0.0, false, false),
            (0.0, 40.0, false, false),
            (0.0, 70.0, false, false),
            (0.0, 100.0, false, false),
            (0.0, 1400.0, false, false),
        ];
        for (pos, dur, flag, want) in table {
            assert_eq!(is_ep_done(pos, dur, flag), want, "pos={pos} dur={dur} flag={flag}");
        }
    }

    #[test]
    fn single_movie_resolution_collapse_table_driven() {
        let data = tmp("pkg12-single");
        let mut first = Map::new();
        first.insert("name".into(), json!("单集测试番"));
        first.insert("ep".into(), json!(1080));
        first.insert("label".into(), json!("1080P"));
        first.insert("pos".into(), json!(30.0));
        first.insert("duration".into(), json!(1440.0));
        first.insert("count".into(), json!(13));
        let r1 = save_watch_progress(&data, &first);
        assert_eq!(r1["ok"], true, "{r1}");
        let doc1 = read_anime_doc(&data);
        let rec1 = doc1["onlineWatch"].as_object().unwrap().values().next().unwrap();
        assert!(rec1["eps"].get("1080").is_some(), "非单集先保留 1080 键模拟旧污染");

        let mut second = Map::new();
        second.insert("name".into(), json!("单集测试番"));
        second.insert("ep".into(), json!(1080));
        second.insert("label".into(), json!("1080P"));
        second.insert("pos".into(), json!(30.0));
        second.insert("duration".into(), json!(1440.0));
        second.insert("count".into(), json!(1));
        let r2 = save_watch_progress(&data, &second);
        assert_eq!(r2["ok"], true, "{r2}");
        assert_eq!(r2["ep"], 1, "1080P 单集应收口到第 1 集");
        assert_eq!(r2["label"], "第 1 集");
        assert_eq!(r2["count"], 1);
        let doc2 = read_anime_doc(&data);
        let rec2 = doc2["onlineWatch"].as_object().unwrap().values().next().unwrap();
        let eps2 = rec2["eps"].as_object().unwrap();
        assert_eq!(eps2.keys().cloned().collect::<Vec<_>>(), vec!["1".to_string()], "旧 1080 键应被删");
        assert_eq!(rec2["ep"], 1);

        let mut ep2 = Map::new();
        ep2.insert("name".into(), json!("非单集测试番"));
        ep2.insert("ep".into(), json!(2));
        ep2.insert("label".into(), json!("第2集"));
        ep2.insert("count".into(), json!(1));
        let r3 = save_watch_progress(&data, &ep2);
        assert_eq!(r3["ep"], 2, "明确第 2 集且非电影不收口");
        let doc3 = read_anime_doc(&data);
        let rec3 = doc3["onlineWatch"].as_object().unwrap().values()
            .find(|v| v["name"] == "非单集测试番").unwrap();
        assert_eq!(rec3["ep"], 2);
        assert!(rec3["eps"].get("2").is_some());

        let mut movie = Map::new();
        movie.insert("name".into(), json!("剧场版测试番"));
        movie.insert("kind".into(), json!("movie"));
        movie.insert("ep".into(), json!(3));
        movie.insert("label".into(), json!("第3集"));
        movie.insert("count".into(), json!(13));
        let r4 = save_watch_progress(&data, &movie);
        assert_eq!(r4["ep"], 1, "电影应统一收口到第 1 集");
        let doc4 = read_anime_doc(&data);
        let rec4 = doc4["onlineWatch"].as_object().unwrap().values()
            .find(|v| v["name"] == "剧场版测试番").unwrap();
        assert_eq!(rec4["ep"], 1);
        assert_eq!(rec4["eps"].as_object().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn concurrent_progress_and_manage_keep_all_records() {
        use std::sync::{Arc, Barrier};
        let data = tmp("pkg12-mixed");
        let svc = Arc::new(AnimeService::new());
        let cfg = Arc::new(Map::<String, Value>::new());
        let n = 20usize;
        let barrier = Arc::new(Barrier::new(n));
        let mut handles = Vec::new();
        for i in 0..n {
            let d = data.clone();
            let b = barrier.clone();
            let svc = Arc::clone(&svc);
            let cfg = Arc::clone(&cfg);
            handles.push(std::thread::spawn(move || {
                b.wait();
                if i < 10 {
                    let mut body = Map::new();
                    body.insert("path".into(), json!(format!("F:/lib/mix/ep{i:02}.mp4")));
                    body.insert("pos".into(), json!(10.0 + i as f64));
                    body.insert("duration".into(), json!(100.0));
                    let out = save_watch_progress(&d, &body);
                    assert_eq!(out["ok"], true, "{out}");
                } else {
                    let mut body = Map::new();
                    body.insert("action".into(), json!("pin"));
                    body.insert("name".into(), json!(format!("混测番{i}")));
                    let out = svc.manage_watch_progress(&cfg, &d, &body);
                    assert_eq!(out["ok"], true, "{out}");
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let doc = read_anime_doc(&data);
        assert_eq!(doc["watch"].as_object().map(|m| m.len()), Some(10), "10 条进度全部保留");
        assert_eq!(doc["resumePinned"].as_object().map(|m| m.len()), Some(10), "10 条 manage 全部保留");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn at_normalize_table_driven() {
        assert_eq!(
            parse_time_ms_str("2026-12-30T12:00:00"),
            parse_time_ms_str("2026-12-30T12:00:00Z"),
            "裸 ISO 必须按 UTC 解析"
        );
        assert!(parse_time_ms_str("2026-12-30T12:00:00") < parse_time_ms_str("2026-12-30T12:00:00.400Z"));
        assert!(parse_time_ms_str("2026-12-30T18:00:00+08:00") < parse_time_ms_str("2026-12-30T11:00:00Z"));
        assert_eq!(
            parse_time_ms_str("2026-12-30T18:00:00+08:00"),
            parse_time_ms_str("2026-12-30T10:00:00Z")
        );
        assert_eq!(parse_time_ms(&json!(1800000000000i64)), 1800000000000);
        assert_eq!(parse_time_ms(&json!(1767225600)), 1767225600000);
        assert_eq!(parse_time_ms(&json!("1767225600")), 1767225600000);
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_ms(1767225600123), "2026-01-01T00:00:00.123Z");
        assert!(iso_now().ends_with('Z'));
        assert!(iso_now().contains('.'));

        let rec: Map<String, Value> = json!({
            "name": "数字at番", "ep": 1, "pos": 30.0, "duration": 100.0, "done": false,
            "anchorV": 2, "at": 1800000000000i64,
            "eps": {"1": {"pos": 30.0, "duration": 100.0, "done": false, "at": 1800000000000i64}}
        }).as_object().unwrap().clone();
        let (ep, _, _, _, _, at) = furthest_online_ep(&rec);
        assert_eq!(ep, 1);
        assert!(!at.is_empty(), "数字 at 不得丢卡");

        let mut map: HashMap<String, Value> = HashMap::new();
        merge_resume_item(&mut map, "k".into(), json!({
            "online": true, "sourceKind": "online", "source": "a", "sid": "1",
            "ep": 1, "at": 1800000000000i64
        }));
        merge_resume_item(&mut map, "k".into(), json!({
            "online": true, "sourceKind": "online", "source": "a", "sid": "1",
            "ep": 1, "pos": 10.0, "at": "2025-01-01T00:00:00.000Z"
        }));
        let targets = map["k"]["targets"].as_array().unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0]["at"], 1800000000000i64, "数字 at 较新应保留");
    }

    #[test]
    fn hidden_compare_uses_normalized_ms() {
        let data = tmp("pkg12-hidden");
        let files = vec![AnimeFile {
            path: "F:/lib/隐藏番/第01话.mp4".into(),
            name: "第01话.mp4".into(),
            size: 100 * 1024 * 1024,
            mtime: 1_700_000_000,
            tag: "字幕组".into(),
            series: String::new(),
        }];
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        let at_ms = 1800000000000i64;
        let seed = json!({
            "seen": {},
            "watch": {"F:/lib/隐藏番/第01话.mp4": {
                "pos": 30.0, "duration": 100.0, "done": false, "at": at_ms
            }}
        });
        std::fs::write(data.join("anime.json"), serde_json::to_vec(&seed).unwrap()).unwrap();
        let svc = AnimeService::new();
        let cfg = Map::new();
        let first = svc.resume_items(&cfg, &data, 10);
        let items = first["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{first}");
        let key = items[0]["key"].as_str().unwrap().to_string();
        let mut doc = read_anime_doc(&data);
        if let Some(o) = doc.as_object_mut() {
            let mut h = Map::new();
            h.insert(key.clone(), json!(iso_from_ms(at_ms)));
            o.insert("resumeHidden".into(), Value::Object(h));
        }
        std::fs::write(data.join("anime.json"), serde_json::to_vec(&doc).unwrap()).unwrap();
        let second = svc.resume_items(&cfg, &data, 10);
        assert_eq!(second["items"].as_array().unwrap().len(), 0, "跨格式相等瞬间必须判隐藏：{second}");
        if let Some(o) = doc.as_object_mut() {
            let mut h = Map::new();
            h.insert(key, json!("2025-01-01T00:00:00.000Z"));
            o.insert("resumeHidden".into(), Value::Object(h));
        }
        std::fs::write(data.join("anime.json"), serde_json::to_vec(&doc).unwrap()).unwrap();
        let third = svc.resume_items(&cfg, &data, 10);
        assert_eq!(third["items"].as_array().unwrap().len(), 1, "更早隐藏时间不应再隐藏");
        let _ = std::fs::remove_dir_all(&data);
    }

    fn same_key_fixture(data: &Path) -> (String, String, String) {
        let files = vec![
            AnimeFile {
                path: "F:/lib/同键番/第01话.mp4".into(),
                name: "第01话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_000,
                tag: "字幕组".into(),
                series: String::new(),
            },
            AnimeFile {
                path: "F:/lib/同键番/第02话.mp4".into(),
                name: "第02话.mp4".into(),
                size: 30 * 1024 * 1024,
                mtime: 1_700_000_100,
                tag: "字幕组".into(),
                series: String::new(),
            },
        ];
        anime::save_index(&data.join("anime_index.json"), &files).unwrap();
        let seed = json!({
            "_schema": 2,
            "seen": {"F:/lib/同键番/第01话.mp4": "2026-12-30T10:00:00.000Z"},
            "watch": {
                "F:/lib/同键番/第01话.mp4": {"pos": 30.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:00:00.000Z"},
                "F:/lib/同键番/第02话.mp4": {"pos": 20.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:01:00.000Z"}
            }
        });
        std::fs::write(data.join("anime.json"), serde_json::to_vec(&seed).unwrap()).unwrap();
        let svc = AnimeService::new();
        let cfg = Map::new();
        let got = svc.resume_items(&cfg, data, 10);
        let items = got["items"].as_array().unwrap();
        let local = items.iter().find(|i| i["online"].as_bool() != Some(true)).unwrap();
        let key = local["key"].as_str().unwrap().to_string();
        let dir = local["dir"].as_str().unwrap().to_string();
        let name = local["name"].as_str().unwrap().to_string();
        let mut doc = read_anime_doc(data);
        if let Some(o) = doc.as_object_mut() {
            let mut ow = Map::new();
            ow.insert(key.clone(), json!({
                "name": name, "ep": 3, "label": "第 3 集",
                "pos": 30.0, "duration": 100.0, "done": false,
                "at": "2026-12-30T10:02:00.000Z", "count": 12,
                "eps": {"3": {"pos": 30.0, "duration": 100.0, "done": false, "at": "2026-12-30T10:02:00.000Z"}}
            }));
            o.insert("onlineWatch".into(), Value::Object(ow));
        }
        std::fs::write(data.join("anime.json"), serde_json::to_vec(&doc).unwrap()).unwrap();
        (key, dir, name)
    }

    fn reset_body(dir: &str, name: &str, scope: Option<&str>) -> Map<String, Value> {
        let mut body = Map::new();
        body.insert("action".into(), json!("reset"));
        body.insert("name".into(), json!(name));
        body.insert("dir".into(), json!(dir));
        if let Some(s) = scope {
            body.insert("scope".into(), json!(s));
        }
        body
    }

    #[test]
    fn online_watch_keeps_per_source_progress_and_resume_targets() {
        let data = tmp("pkg12-per-source");
        let name = "跨源测试番";
        let t2 = "2026-12-30T00:00:02.000Z";
        let t1 = "2026-12-30T00:00:01.000Z";
        let mut b1 = Map::new();
        b1.insert("name".into(), json!(name));
        b1.insert("sid".into(), json!("s1"));
        b1.insert("source".into(), json!("sourceA"));
        b1.insert("label".into(), json!("第 3 集"));
        b1.insert("count".into(), json!(12));
        let r1 = save_online_watch_progress(&data, &b1, name, 3, 6.0, 1400.0, false, t2);
        assert_eq!(r1["ok"], true, "{r1}");
        let mut b2 = Map::new();
        b2.insert("name".into(), json!(name));
        b2.insert("sid".into(), json!("s2"));
        b2.insert("source".into(), json!("sourceB"));
        b2.insert("label".into(), json!("第 5 集"));
        b2.insert("count".into(), json!(12));
        let r2 = save_online_watch_progress(&data, &b2, name, 5, 300.0, 1400.0, false, t1);
        assert_eq!(r2["ok"], true, "{r2}");

        let doc = read_anime_doc(&data);
        let (key, rec) = doc["onlineWatch"].as_object().unwrap().iter().next().unwrap();
        let sources = rec["sources"].as_object().unwrap();
        assert_eq!(sources.len(), 2, "两源各占独立槽位：{sources:?}");
        assert_eq!(sources["s1|sourceA"]["ep"], 3);
        assert_eq!(sources["s1|sourceA"]["pos"], 6.0);
        assert_eq!(sources["s2|sourceB"]["ep"], 5);
        assert_eq!(sources["s2|sourceB"]["pos"], 300.0);
        assert_eq!(rec["ep"], 3, "顶层镜像取最近活跃源(T2 的源1)，不拿异源 ep 比大小：{rec}");
        assert_eq!(rec["at"], t2);
        let ow = online_watch_map(&data);
        assert_eq!(ow[key]["ep"], 3);

        let svc = AnimeService::new();
        let got = svc.resume_items(&Map::new(), &data, 10);
        let items = got["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{got}");
        let targets = items[0]["targets"].as_array().unwrap();
        assert_eq!(targets.len(), 2, "每源独立 target：{targets:?}");
        let ta = targets.iter().find(|t| t["source"] == "sourceA").unwrap();
        let tb = targets.iter().find(|t| t["source"] == "sourceB").unwrap();
        assert_eq!(ta["sid"], "s1");
        assert_eq!(ta["onlineEp"], 3);
        assert_eq!(ta["ep"], 3);
        assert_eq!(tb["sid"], "s2");
        assert_eq!(tb["onlineEp"], 5);
        assert_eq!(tb["ep"], 5);
        assert_eq!(items[0]["primaryTarget"]["source"], "sourceA");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn legacy_no_session_respects_client_updated_at_for_at() {
        let data = tmp("pkg12-legacy-cta");
        let name = "旧客户端番";
        let b1 = online_prog_body(name, 1, "第 1 集", 100.0, 1440.0, false, 1, 1, 100_000.0, 3000);
        let t0 = "2026-12-30T00:00:02.000Z";
        assert_eq!(
            save_online_watch_progress(&data, &b1, name, 1, 100.0, 1440.0, false, t0)["ok"],
            true
        );
        let mut old = Map::new();
        old.insert("name".into(), json!(name));
        old.insert("ep".into(), json!(1));
        old.insert("label".into(), json!("第 1 集"));
        old.insert("pos".into(), json!(150.0));
        old.insert("duration".into(), json!(1440.0));
        old.insert("done".into(), json!(false));
        old.insert("clientUpdatedAt".into(), json!(1000));
        let r_old = save_online_watch_progress(
            &data, &old, name, 1, 150.0, 1440.0, false, "2026-12-30T00:00:09.000Z",
        );
        assert_eq!(r_old["at"], t0, "无 sessionSeq 旧客户端 cta 更旧不得刷新 at");
        assert_eq!(r_old["pos"], 150.0, "位置推进规则不变");
        let mut newer = old.clone();
        newer.insert("pos".into(), json!(170.0));
        newer.insert("clientUpdatedAt".into(), json!(4000));
        let t3 = "2026-12-30T00:00:03.000Z";
        let r_new = save_online_watch_progress(&data, &newer, name, 1, 170.0, 1440.0, false, t3);
        assert_eq!(r_new["at"], t3, "更新 clientUpdatedAt 正常刷新 at");
        assert_eq!(r_new["pos"], 170.0);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn reset_online_card_does_not_wipe_local_series() {
        let data = tmp("pkg12-reset-online");
        let (key, dir, name) = same_key_fixture(&data);
        let svc = AnimeService::new();
        let cfg = Map::new();
        let out = svc.manage_watch_progress(&cfg, &data, &reset_body(&dir, &name, None));
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["reset"], true);
        let doc = read_anime_doc(&data);
        let watch = doc["watch"].as_object().unwrap();
        assert!(watch.contains_key("F:/lib/同键番/第01话.mp4"), "本地第 1 集进度必须保留");
        assert!(watch.contains_key("F:/lib/同键番/第02话.mp4"), "本地第 2 集进度必须保留");
        assert!(doc["seen"].as_object().unwrap().contains_key("F:/lib/同键番/第01话.mp4"));
        assert!(doc["onlineWatch"].get(key.as_str()).is_none(), "在线侧应被清");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn reset_scope_local_only() {
        let data = tmp("pkg12-reset-local");
        let (key, dir, name) = same_key_fixture(&data);
        let svc = AnimeService::new();
        let cfg = Map::new();
        let out = svc.manage_watch_progress(&cfg, &data, &reset_body(&dir, &name, Some("local")));
        assert_eq!(out["ok"], true, "{out}");
        let doc = read_anime_doc(&data);
        assert_eq!(doc["watch"].as_object().map(|m| m.len()), Some(0), "本地整系列 watch 应清空");
        assert_eq!(doc["seen"].as_object().map(|m| m.len()), Some(0), "本地 seen 应清空");
        assert!(doc["onlineWatch"].get(key.as_str()).is_some(), "在线侧必须保留");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn reset_scope_both_explicit() {
        let data = tmp("pkg12-reset-both");
        let (key, dir, name) = same_key_fixture(&data);
        let svc = AnimeService::new();
        let cfg = Map::new();
        let out = svc.manage_watch_progress(&cfg, &data, &reset_body(&dir, &name, Some("both")));
        assert_eq!(out["ok"], true, "{out}");
        let doc = read_anime_doc(&data);
        assert_eq!(doc["watch"].as_object().map(|m| m.len()), Some(0));
        assert_eq!(doc["seen"].as_object().map(|m| m.len()), Some(0));
        assert!(doc["onlineWatch"].get(key.as_str()).is_none());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn destructive_op_creates_backup() {
        let data = tmp("pkg12-backup");
        let (_key, dir, name) = same_key_fixture(&data);
        let before = std::fs::read(data.join("anime.json")).unwrap();
        let svc = AnimeService::new();
        let cfg = Map::new();
        let out = svc.manage_watch_progress(&cfg, &data, &reset_body(&dir, &name, None));
        assert_eq!(out["ok"], true, "{out}");
        let bdir = data.join("backups");
        let backups: Vec<PathBuf> = std::fs::read_dir(&bdir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().starts_with("anime-pre-reset-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(!backups.is_empty(), "reset 前应生成 backups/anime-pre-reset-*.json");
        assert_eq!(std::fs::read(&backups[0]).unwrap(), before, "备份必须等于操作前内容");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn pending_roots_merge_keeps_union_without_dups() {
        let _g = pending_guard();
        let _ = pending_take();
        let a = vec!["D:/lib/a".to_string(), "D:/lib/b".to_string()];
        let b = vec!["D:/lib/b".to_string(), "D:/lib/c".to_string()];
        let first = pending_merge(&a);
        let second = pending_merge(&b);
        assert_eq!(
            second,
            vec![
                "D:/lib/a".to_string(),
                "D:/lib/b".to_string(),
                "D:/lib/c".to_string()
            ],
            "并集去重、不丢已有的：{first:?} / {second:?}"
        );
        let took = pending_take();
        assert_eq!(took, second, "取出后应清空");
        assert!(pending_take().is_empty(), "取过就该空了");
    }

    #[test]
    fn scan_request_during_running_is_queued_not_dropped() {
        let _g = pending_guard();
        let data = tmp("pending-scan-data");
        let lib = tmp("pending-scan-lib");
        fake_eps(&lib.join("某番"), 2);
        let mut cfg = Map::new();
        cfg.insert("animeRoot".into(), json!(lib.to_string_lossy()));
        let svc = Arc::new(AnimeService::new());
        let _ = pending_take();
        // 模拟「当前已有扫描在跑」：直接置 running，随后调用 begin_scan 不会起新线程。
        {
            let mut st = svc.scan.lock().unwrap_or_else(|e| e.into_inner());
            st.running = true;
        }
        let root = vec![lib.to_string_lossy().to_string()];
        let out = svc.start_scan(cfg.clone(), data.clone(), Some(root.clone()), "排队");
        assert_eq!(out["running"], true, "{out}");
        let got = pending_take();
        assert_eq!(got, root, "在跑时收到的定向 roots 必须入队而不是被丢");
        {
            let mut st = svc.scan.lock().unwrap_or_else(|e| e.into_inner());
            st.running = false;
        }
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&lib);
    }

    /// 纯状态机层面：多线程并发把不同 roots 并入同一待扫集合，取走时必须一个不丢。
    /// （不依赖真实慢扫描；`pending_guard` 保证与其它 pending 测试串行，`pending_merge`
    ///  内部同一把锁保证并集不丢。）
    #[test]
    fn concurrent_pending_merge_loses_no_requests() {
        let _g = pending_guard();
        let _ = pending_take();
        let mut handles = Vec::new();
        for i in 0..16 {
            handles.push(std::thread::spawn(move || {
                let r = vec![format!("D:/lib/q{i}")];
                let _ = pending_merge(&r);
            }));
        }
        for h in handles {
            h.join().expect("并发入队线程不应 panic");
        }
        let got = pending_take();
        assert_eq!(got.len(), 16, "并发入队不能丢任一 roots：{got:?}");
        for i in 0..16 {
            assert!(got.iter().any(|r| r == &format!("D:/lib/q{i}")), "缺少 q{i}");
        }
        assert!(pending_take().is_empty(), "取过就该空了");
    }
}

