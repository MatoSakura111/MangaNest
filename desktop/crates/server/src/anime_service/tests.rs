use super::*;

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "mh-ani-test-{tag}-{}-{}",
            std::process::id(),
            now_secs() as u64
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
        assert_eq!(got[r"F:/lib/某番/第01话.mp4"].as_str().map(|s| s.len()), Some(19));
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
        let key = anime::name_key("水星领航员 第一季");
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
        assert_eq!(done[&anime::name_key("水星领航员 第一季")], true);
        assert_eq!(done[&anime::name_key("学生会也有洞！")], false);
        assert!(done.get(&anime::name_key("进击的巨人")).is_none());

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
}

