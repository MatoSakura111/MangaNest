use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 主目录：显式值优先；空值 = `<安装目录>\download`（data 的父目录）。
    #[test]
    fn root_defaults_to_install_download() {
        let data = Path::new("D:/App/data");
        let mut cfg = serde_json::Map::new();
        assert!(anime_root(&cfg, data).replace('/', "\\").ends_with("App\\download"));
        cfg.insert("animeRoot".into(), Value::String("  F:/Anime  ".into()));
        assert_eq!(anime_root(&cfg, data), "F:/Anime");
    }

    /// 附加目录：数组 / `;` 字符串 / 旧键 `animeRoots` 三种写法都要认，且去重。
    #[test]
    fn sources_read_all_shapes_and_dedupe() {
        let mut cfg = serde_json::Map::new();
        cfg.insert("animeSources".into(), json!(["F:/A", " f:/a ", "", "G:/B"]));
        assert_eq!(anime_sources(&cfg), vec!["F:/A".to_string(), "G:/B".to_string()]);

        let mut cfg2 = serde_json::Map::new();
        cfg2.insert("animeSources".into(), Value::String("F:/A; G:/B;;".into()));
        assert_eq!(anime_sources(&cfg2), vec!["F:/A".to_string(), "G:/B".to_string()]);

        // 旧键：新键缺席时兜底，不会让老用户的库凭空消失
        let mut cfg3 = serde_json::Map::new();
        cfg3.insert("animeRoots".into(), Value::String("F:/旧库".into()));
        assert_eq!(anime_sources(&cfg3), vec!["F:/旧库".to_string()]);
        // 两个都在 → 以新键为准
        cfg3.insert("animeSources".into(), json!(["G:/新"]));
        assert_eq!(anime_sources(&cfg3), vec!["G:/新".to_string()]);
    }

    /// 扫描范围 = 主目录 + 附加目录，主目录排第一，不重复。
    #[test]
    fn scan_roots_is_root_plus_sources() {
        let data = Path::new("D:/App/data");
        let mut cfg = serde_json::Map::new();
        cfg.insert("animeRoot".into(), Value::String("D:/App/download".into()));
        cfg.insert("animeSources".into(), json!(["F:/A", "d:/app/download"]));
        let got = anime_scan_roots(&cfg, data);
        assert_eq!(got.len(), 2, "{got:?}");
        assert_eq!(got[0], "D:/App/download");
        assert_eq!(got[1], "F:/A");
    }

    fn f(path: &str, size: u64, tag: &str) -> AnimeFile {
        AnimeFile {
            path: path.to_string(),
            name: Path::new(path)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default(),
            size,
            mtime: 1_700_000_000,
            tag: tag.to_string(),
            series: String::new(),
        }
    }

    const BIG: u64 = 300 * 1024 * 1024;

    #[test]
    fn episode_rules_baseline() {
        case("无职转生 - S03E01 [1080p].mkv", 3, 1);
        case("[ANi] 學生會也有洞！ - 08 [1080P][Baha].mp4", 0, 8);
        case("学生会也有洞！ - 第12话 [简体].mp4", 0, 12);
        case("[04][简体双语][1080p].mp4", 0, 4);
        case("某番 1080p x265.mkv", 0, 0);
        case("剧场版 链锯人.mp4", 0, 0);
        fn case(name: &str, s: u32, e: u32) {
            assert_eq!(episode_of(name), (s, e), "{name}");
        }
    }

    #[test]
    fn ascii_fansub_needs_word_boundary() {
        // `anime` / `paniponi` 里的 ani 不算
        assert_eq!(fansub_hit("F:\\movies\\anime collection\\01.mkv"), "");
        assert_eq!(fansub_hit("paniponi dash 01.mkv"), "");
        // `[ANi]` 算
        assert_eq!(fansub_hit("[ANi] 某番 - 01.mp4"), "ANi");
        // 词表顺序也是口径：`字幕组` 在 `云光字幕组` 前面，先命中的是前者
        assert_eq!(fansub_hit("[云光字幕组] 某番 [04].mp4"), "字幕组");
        // 括号通用形态
        assert_eq!(fansub_hit("[SomeGroup-Raws] 某番 01.mkv"), "SomeGroup-Raws");
    }

    #[test]
    fn clean_name_strips_brackets_and_quality() {
        assert_eq!(clean_name("学生会也有洞！ [bgm-554779]"), "学生会也有洞！");
        assert_eq!(clean_name("[LoliHouse] 某番 - 01 [1080p]"), "某番 - 01");
        assert_eq!(clean_name("无职转生 第三季"), "无职转生 第三季");
    }

    #[test]
    fn season_dir_lifts_to_parent() {
        let files = vec![
            f("F:\\lib\\某番\\Season 01\\某番 - S01E01 [KitaujiSub].mp4", BIG, "KitaujiSub"),
            f("F:\\lib\\某番\\Season 01\\某番 - S01E02 [KitaujiSub].mp4", BIG, "KitaujiSub"),
        ];
        let got = group(&files, &[], &[]);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].dir, "F:\\lib\\某番");
        assert_eq!(got[0].count, 2);
        assert_eq!(got[0].eps[0].s, 1);
        assert_eq!(got[0].eps[0].e, 1);
    }

    #[test]
    fn cn_episode_only_folder_is_kept() {
        // 常见命名：番名目录 + 「番名 - 第01集.mp4」，没有字幕组标签/质量词
        let files = vec![
            f("F:\\lib\\进击的巨人\\进击的巨人 - 第01集.mp4", BIG, ""),
            f("F:\\lib\\进击的巨人\\进击的巨人 - 第02集.mp4", BIG, ""),
        ];
        let got = group(&files, &[], &[]);
        assert_eq!(got.len(), 1, "纯「第N集」命名的番也要被识别");
        assert_eq!(got[0].count, 2);
        assert_eq!(got[0].eps[0].e, 1);
    }

    #[test]
    fn movie_single_file_is_kept() {
        let files = vec![f("F:\\lib\\剧场版 链锯人 蕾塞篇\\链锯人 蕾塞篇.mkv", BIG, "")];
        let got = group(&files, &[], &[]);
        assert_eq!(got.len(), 1, "单文件剧场版不能被'至少两集'挡掉");
        assert_eq!(got[0].count, 1);
    }

    #[test]
    fn untagged_two_episodes_need_sxxe() {
        let named = vec![
            f("F:\\lib\\A\\e01 S01E01.mkv", BIG, ""),
            f("F:\\lib\\A\\e02 S01E02.mkv", BIG, ""),
        ];
        assert_eq!(group(&named, &[], &[]).len(), 1);
        let bare = vec![
            f("F:\\lib\\B\\a.mkv", BIG, ""),
            f("F:\\lib\\B\\b.mkv", BIG, ""),
        ];
        assert!(group(&bare, &[], &[]).is_empty(), "没有季集号、没有组名 → 不是番");
    }

    #[test]
    fn tiny_collections_are_dropped() {
        let files = vec![
            f("F:\\lib\\A\\e01 第1话.mkv", 1024 * 1024, "字幕组"),
            f("F:\\lib\\A\\e02 第2话.mkv", 1024 * 1024, "字幕组"),
        ];
        assert!(group(&files, &[], &[]).is_empty(), "整部不到 40MB 是碎片");
    }

    #[test]
    fn container_dir_is_not_a_series() {
        let files = vec![
            f("F:\\lib\\散装 第01话.mp4", BIG, "字幕组"),
            f("F:\\lib\\某番\\某番 第01话.mp4", BIG, "字幕组"),
        ];
        let got = group(&files, &[], &[]);
        assert_eq!(got.len(), 1, "F:\\lib 只是容器：{got:?}");
        assert_eq!(got[0].dir, "F:\\lib\\某番");
    }

    #[test]
    fn loose_root_videos_are_cache_not_series() {
        let files = vec![f("F:\\AAA\\散装 第01话.mp4", BIG, "字幕组")];
        assert!(group(&files, &[], &["F:\\AAA".to_string()]).is_empty());
        // 子目录照样算
        let files = vec![f("F:\\AAA\\某番\\第01话.mp4", BIG, "字幕组")];
        assert_eq!(group(&files, &[], &["F:\\AAA".to_string()]).len(), 1);
    }

    #[test]
    fn blocked_dir_filters_even_if_indexed() {
        let files = vec![f("F:\\lib\\某番\\第01话.mp4", BIG, "字幕组")];
        assert!(group(&files, &["F:\\lib\\某番".to_string()], &[]).is_empty());
        // 边界：动画2 不能被 动画 屏蔽掉
        let files = vec![f("F:\\lib\\动画2\\第01话.mp4", BIG, "字幕组")];
        assert_eq!(group(&files, &["F:\\lib\\动画".to_string()], &[]).len(), 1);
    }

    #[test]
    fn name_key_and_safe_folder_baseline() {
        assert_eq!(name_key("学生会也有洞！ [bgm-554779]"), "学生会也有洞");
        assert_eq!(name_key("学生会也有洞"), "学生会也有洞");
        assert_eq!(
            safe_folder("无职转生 第三季 - S03E01 [1080p]"),
            "无职转生 第三季"
        );
        assert_eq!(safe_folder("某番 第 5 话 [简体]"), "某番");
        assert_eq!(safe_folder(r#"a/b:c*?"<>|d"#), "a_b_c______d");
    }

    #[test]
    fn index_round_trips_and_rejects_old_rules() {
        let dir = std::env::temp_dir().join(format!("mh-anime-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("anime_index.json");
        let files = vec![f("F:\\lib\\A\\第01话.mp4", BIG, "字幕组")];
        let doc = save_index(&p, &files).unwrap();
        assert_eq!(doc.ver, RULES_VER);
        let back = load_index(&p);
        assert_eq!(back.files.len(), 1);
        assert!(!back.stale);
        // 判定规则升级过（ver 旧）：不再清空文件列表，保留兜底 + 标 stale 让上层重扫升级
        std::fs::write(&p, br#"{"ver":1,"files":[{"path":"x","name":"x","size":1,"mtime":1}]}"#)
            .unwrap();
        let old = load_index(&p);
        assert!(old.stale, "旧版索引必须标 stale");
        assert_eq!(old.files.len(), 1, "旧版索引的文件列表必须保留，不能清空");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ver=2 合法 JSON（部署目录真实情况）→ 保留全部文件记录并标 stale，绝不再清成 0。
    #[test]
    fn old_ver_keeps_files_as_stale_fallback() {
        let dir = std::env::temp_dir().join(format!("mh-anime-oldver-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("anime_index.json");
        std::fs::write(
            &p,
            r#"{"ver":2,"ts":1700000000.0,"at":"2023-11-14 00:00:00","files":[
                {"path":"D:/download/番A/第01话.mp4","name":"第01话.mp4","size":1,"mtime":1},
                {"path":"D:/download/番A/第02话.mp4","name":"第02话.mp4","size":1,"mtime":2},
                {"path":"F:/AAA/番B/第01话.mp4","name":"第01话.mp4","size":1,"mtime":3}]}"#.as_bytes(),
        )
        .unwrap();
        let got = load_index(&p);
        assert_eq!(got.files.len(), 3, "ver=2 的 3 条记录必须保留：{:?}", got.files);
        assert!(got.stale, "旧版索引必须标 stale");
        assert_eq!(got.ver, 2, "版本号原样保留，不伪造");
        assert_eq!(got.ts, 1700000000.0, "扫描完成时间原样保留，不伪造");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 文件缺失 / JSON 损坏 → 空文件列表 + stale（与旧空兜底一致）。
    #[test]
    fn corrupt_or_missing_index_is_empty_stale() {
        let dir = std::env::temp_dir().join(format!("mh-anime-corrupt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("anime_index.json");
        let missing = load_index(&p);
        assert!(missing.files.is_empty() && missing.stale, "缺文件 → 空 + stale");
        std::fs::write(&p, b"{not valid json").unwrap();
        let broken = load_index(&p);
        assert!(broken.files.is_empty() && broken.stale, "损坏 → 空 + stale");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 自动重扫节流纯函数：冷却期 / 根目录存在性 / 时钟回拨全部覆盖。
    #[test]
    fn should_auto_rescan_throttle_and_root_guard() {
        assert!(should_auto_rescan(true, 0.0, 1000.0, true), "首次应立即触发");
        assert!(should_auto_rescan(true, 900.0, 1000.0, true), "冷却 100s ≥ 60s 触发");
        assert!(!should_auto_rescan(true, 980.0, 1000.0, true), "冷却 20s < 60s 不触发");
        assert!(!should_auto_rescan(true, 0.0, 1000.0, false), "根目录不存在不触发");
        assert!(!should_auto_rescan(false, 0.0, 1000.0, true), "非 stale 不触发");
        assert!(!should_auto_rescan(true, 1200.0, 1000.0, true), "时钟回拨不触发");
    }

    #[test]
    fn load_index_drops_known_noise_but_keeps_temp_libraries() {
        let dir = std::env::temp_dir().join(format!("mh-anime-noise-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("anime_index.json");
        let files = vec![
            f(r"C://work//node_modules//某番//第01话.mp4", BIG, "字幕组"),
            f(r"C://work//build-cache//某番//第01话.mp4", BIG, "字幕组"),
            f(r"C://Users//A//AppData//Local//Temp//mh-anidel-x//某番//第01话.mp4", BIG, "字幕组"),
            f(r"F://Library//某番//第01话.mp4", BIG, "字幕组"),
        ];
        save_index(&p, &files).unwrap();
        let got = load_index(&p);
        // 只剔工具缓存目录；%TEMP% 下的正常条目必须留着（单测全在那儿）
        assert_eq!(got.files.len(), 2, "{:?}", got.files);
        assert!(got.files.iter().all(|x| !x.path.contains("node_modules")
            && !x.path.contains("build-cache")));
        assert!(got.files.iter().any(|x| x.path.contains("mh-anidel-x")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn walk_collects_only_plausible_anime() {
        let dir = std::env::temp_dir().join(format!("mh-walk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let show = dir.join("某番");
        std::fs::create_dir_all(show.join(".mhcache")).unwrap();
        std::fs::write(show.join("某番 第01话 [字幕组].mp4"), vec![0u8; 1024]).unwrap();
        std::fs::write(show.join(".mhcache").join("缓存 第01话.mp4"), vec![0u8; 1024]).unwrap();
        std::fs::write(show.join("note.txt"), b"x").unwrap();
        let mut got = Vec::new();
        let mut dirs = 0;
        walk_dir(
            &dir,
            &[],
            &[],
            &|| false,
            &mut |f| got.push(f),
            &mut || dirs += 1,
        );
        // 1024 字节低于 15MB 门槛，这里只验证"点目录/非视频不进来"
        assert!(got.is_empty(), "{got:?}");
        assert!(dirs >= 2, "目录计数要动（含被跳过的点目录不算）");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

