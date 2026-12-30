use super::*;

use super::*;

#[test]
fn allowlist_allows_public_image_hosts_but_blocks_ssrf() {
    // 已知白名单快速通过
    assert!(allowed_host("https://lain.bgm.tv/pic/cover/l/a/b.jpg"));
    assert!(allowed_host("https://bgmimg.anibt.net/r/200/pic/cover/l/x.jpg"));
    assert!(allowed_host("https://gimg2.baidu.com/image_search/x.jpg"));
    // 通用公网图床兜底（契约更新：新源换图床域名不再 400；mdzypic 是坏封面根因）
    assert!(allowed_host("https://www.mdzypic.com/upload/vod/20260101/a.jpg"));
    assert!(allowed_host("https://www.akianime.cc/upload/a.webp"));
    assert!(allowed_host("https://example.com/x.jpg"));
    // SSRF：内网 / 本机 / IP 字面量 / 非 http(s) 一律拒绝
    assert!(!allowed_host("http://127.0.0.1:8791/api/config"));
    assert!(!allowed_host("http://localhost/x.jpg"));
    assert!(!allowed_host("http://192.168.1.1/a.jpg"));
    assert!(!allowed_host("http://10.0.0.5/a.jpg"));
    assert!(!allowed_host("http://169.254.1.1/a.jpg"));
    assert!(!allowed_host("http://172.16.0.1/a.jpg"));
    assert!(!allowed_host("http://intranet/a.jpg"));
    assert!(!allowed_host("file:///C:/Windows/win.ini"));
    assert!(!allowed_host("ftp://example.com/a.jpg"));
    assert!(!allowed_host(""));
}

#[tokio::test]
async fn prebaked_local_path_served_without_host_allowlist() {
    let dir = std::env::temp_dir().join(format!("mh-prebake-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let covers = dir.join("prebaked").join("covers");
    std::fs::create_dir_all(covers.join("m")).unwrap();
    let jpg = {
        let mut b = vec![0xffu8, 0xd8];
        b.resize(300, 0xff);
        b
    };
    std::fs::write(covers.join("abc.jpg"), &jpg).unwrap();
    std::fs::write(covers.join("m").join("abc.jpg"), &jpg).unwrap();
    /* 相对预烤路径只认清洗后的 basename；目录穿越必须被拒。 */
    let rest = "/prebaked/covers/abc.jpg"
        .strip_prefix("/prebaked/covers/")
        .unwrap();
    assert_eq!(prebaked_name(rest), Some(rest));
    assert!(prebaked_by_name(&dir, rest, 400).await.is_some());
    let bad = "../secret";
    assert_ne!(prebaked_name(bad), Some(bad));
    /* 宽 200 缺 s 档时先回退 m（不是主档 800）。 */
    let got = prebaked_pic(&dir, "https://lain.bgm.tv/pic/cover/l/abc.jpg", 200)
        .await
        .expect("应命中预烤 m 档");
    assert_eq!(got.0.len(), 300);
    assert!(prebaked_exists(&dir, "abc.jpg").await);
    assert!(!prebaked_exists(&dir, "missing.jpg").await);
    let _ = std::fs::remove_dir_all(&dir);
}

/// 安装包不带 255MB 预烤封面（tools/bundle_installer.ps1），
/// 所以本地缺图时必须 302 到网页版，**不能 404** ——
/// 前端拿到的 src 就是 `/prebaked/covers/<name>`，404 会让整个榜单空着。
#[test]
fn missing_prebaked_cover_points_at_web_origin() {
    let url = format!("{WEB_PREBAKED_ORIGIN}/prebaked/covers/abc.jpg");
    assert!(url.starts_with("https://manganest-web.pages.dev/prebaked/covers/"));
}

#[test]
fn pic_widths_quantize_to_fixed_tiers() {
    assert_eq!(norm_pic_width(48), 200);
    assert_eq!(norm_pic_width(200), 200);
    assert_eq!(norm_pic_width(240), 320);
    assert_eq!(norm_pic_width(320), 320);
    assert_eq!(norm_pic_width(400), 480);
    assert_eq!(norm_pic_width(800), 480);
    assert_eq!(norm_pic_width(480), FIT_W);
}

#[test]
fn mirror_url_never_asks_for_480_and_normalizes_level() {
    // lain → 镜像 200（实测唯一可用档）
    assert_eq!(
        mirror_url("https://lain.bgm.tv/pic/cover/c/ab/cd/123.jpg", 200).as_deref(),
        Some("https://bgmimg.anibt.net/r/200/pic/cover/l/ab/cd/123.jpg")
    );
    // 已经是镜像 /r/800：去掉旧档位重拼；>200 统一用 /r/400（原图 403）
    let got = mirror_url(
        "https://bgmimg.anibt.net/r/800/pic/cover/l/ab/cd/123.jpg",
        480,
    )
    .unwrap();
    assert_eq!(
        got,
        "https://bgmimg.anibt.net/r/400/pic/cover/l/ab/cd/123.jpg"
    );
    assert!(!got.contains("/r/480"), "再也不能拼 /r/480：{got}");
    // 非 bangumi / 镜像域名不由这里改写
    assert!(mirror_url("https://gimg2.baidu.com/x.jpg", 200).is_none());
}

/// 映射里 `items[0]` 可能是 CM（学生会就是），必须按 root id 挑正片。
#[test]
fn mapping_picks_root_item_not_the_first() {
    let dir = std::env::temp_dir().join(format!("mh-covermap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("anime_bgm_series.json"),
        serde_json::to_vec(&json!({
            "id:554779": {
                "root": 554779,
                "items": [
                    {"id": 502809, "cover": "https://bgmimg.anibt.net/r/400/pic/cover/l/cm.jpg"},
                    {"id": 554779, "cover": "https://bgmimg.anibt.net/r/400/pic/cover/l/real.jpg"}
                ]
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let state = AppState::with_cloud(
        PathBuf::from("web"),
        dir.clone(),
        Arc::new(crate::host::NullHost),
        crate::cloud::Hub::real(),
    );
    let got = mapped_cover(
        &state,
        "学生会也有洞！",
        "F:/lib/学生会也有洞！ [bgm-554779]",
    );
    assert_eq!(
        got.as_deref(),
        Some("https://bgmimg.anibt.net/r/400/pic/cover/l/real.jpg"),
        "不能拿 items[0] 的 CM 封面"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn warm_state_shape_matches_frontend() {
    let s = CoverService::new();
    let v = s.warm_state();
    for k in ["busy", "done", "miss", "t0", "last"] {
        assert!(v.get(k).is_some(), "缺 {k}");
    }
}

#[test]
fn hot_cache_returns_exact_blob_and_mime() {
    let s = CoverService::new();
    s.hot_put("k", b"fake-jpeg", "image/jpeg");
    let got = s.hot_get("k").expect("热缓存应命中");
    assert_eq!(got.0, b"fake-jpeg");
    assert_eq!(got.1, "image/jpeg");
    assert!(s.hot_get("missing").is_none());
}

#[test]
fn hot_cache_is_bounded_by_entries_and_bytes() {
    let s = CoverService::new();
    for i in 0..(HOT_MAX + 8) {
        s.hot_put(&format!("k{i}"), b"x", "image/jpeg");
    }
    let n = s
        .hot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    assert_eq!(n, HOT_MAX, "热缓存条目数必须封顶");
    assert!(s.hot_get("k0").is_none(), "最旧条目应被淘汰");
    assert!(s.hot_get(&format!("k{}", HOT_MAX + 7)).is_some());

    let s2 = CoverService::new();
    let half = vec![7u8; HOT_MAX_BYTES / 2 + 1];
    for i in 0..3 {
        s2.hot_put(&format!("b{i}"), &half, "image/jpeg");
    }
    let (len, total) = {
        let g = s2.hot.lock().unwrap_or_else(|e| e.into_inner());
        (g.len(), g.values().map(|e| e.blob.len()).sum::<usize>())
    };
    assert_eq!(len, 1, "两张半额图超总字节上限，只能留一张");
    assert!(total <= HOT_MAX_BYTES);
    drop(half);

    let s3 = CoverService::new();
    s3.hot_put("huge", &vec![7u8; HOT_MAX_BYTES + 1], "image/jpeg");
    assert!(s3.hot_get("huge").is_none(), "超总预算的单图不入热缓存");
}

#[test]
fn warm_skip_detects_complete_disk_cache() {
    let dir = std::env::temp_dir().join(format!("mh-coverskip-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::with_cloud(
        PathBuf::from("web"),
        dir.clone(),
        Arc::new(crate::host::NullHost),
        crate::cloud::Hub::real(),
    );
    let s = CoverService::new();
    let url = "https://lain.bgm.tv/pic/cover/l/aa/bb/1.jpg";
    assert!(!s.pool_cover_cached(&state, url));
    let key = CoverService::cover_cache_key(url, 200);
    let cover_dir = CoverService::cache_dir(&state);
    std::fs::write(cover_dir.join(format!("fit_{key}.img")), b"jpeg").unwrap();
    assert!(s.fit_cached(&state, url, 200));
    assert!(!s.fit_cached(&state, url, 480), "宽度不同是另一份缓存");
    assert!(!s.pool_cover_cached(&state, url), "缺 60px 小图仍算未齐");
    std::fs::write(cover_dir.join(format!("thumb_{key}_60.img")), b"thumb").unwrap();
    assert!(s.pool_cover_cached(&state, url));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pool_bad_memory_is_pruned_and_capped() {
    let mut bad = HashMap::new();
    pool_bad_insert(&mut bad, "expired".into(), 5.0);
    pool_bad_insert(&mut bad, "live".into(), 50.0);
    pool_bad_prune(&mut bad, 10.0);
    assert!(!bad.contains_key("expired"));
    assert!(bad.contains_key("live"));

    let mut many = HashMap::new();
    for i in 0..(POOL_BAD_MAX + 12) {
        pool_bad_insert(&mut many, format!("u{i}"), (i + 1) as f64);
    }
    assert_eq!(many.len(), POOL_BAD_MAX);
    assert!(!many.contains_key("u0"), "到期最早的应被淘汰");
    assert!(many.contains_key(&format!("u{}", POOL_BAD_MAX + 11)));
}

/// 同一个番必须只有一份缓存：`F:\x` 与 `F:/x/` 得算同一个 key。
///
/// 2026-11-23 的翻车就是这么来的 —— 界面用 `\`，我验证用 `/`，
/// 两份缓存内容不同，于是"我 curl 是海报、用户看是 CM"。
#[test]
fn cache_key_ignores_path_separators_and_trailing_slash() {
    let a = series_cache_key(
        "学生会也有洞！",
        "F:\\AnimeLibrary\\学生会也有洞！ [bgm-554779]",
    );
    let b = series_cache_key(
        "学生会也有洞！",
        "F:/AnimeLibrary/学生会也有洞！ [bgm-554779]",
    );
    let c = series_cache_key(
        "学生会也有洞！",
        "F:/AnimeLibrary/学生会也有洞！ [bgm-554779]/",
    );
    let d = series_cache_key(
        "学生会也有洞！",
        "f:/AnimeLibrary/学生会也有洞！ [bgm-554779]",
    );
    assert_eq!(a, b);
    assert_eq!(a, c);
    assert_eq!(a, d, "盘符大小写不该分家");
    // 不同番不能撞
    assert_ne!(
        a,
        series_cache_key("学生会也有洞！", "F:/AnimeLibrary/无职转生 第三季")
    );
}

/// 口径版本必须进 key：改了挑封面的逻辑，老缓存不能继续生效。
#[test]
fn cache_key_is_versioned() {
    let v2 = series_cache_key("x", "F:/a");
    assert_ne!(
        v2,
        core_covers::cache_key(&format!("v{}|x|f:/a", COVER_RECIPE + 1)),
        "版本号必须参与计算"
    );
    assert_ne!(
        v2,
        core_covers::cache_key("x|F:/a"),
        "不能退回到不带版本的老 key"
    );
}

/// 季数三种写法都要认：只认「第N季」会让 `Season 2` / `Ⅲ` 退回 list[0]。
#[test]
fn season_no_reads_all_three_forms() {
    assert_eq!(season_no("无职转生 第三季"), 3);
    assert_eq!(season_no("无职转生 第2部分"), 2);
    assert_eq!(season_no("Mushoku Tensei Season 2"), 2);
    assert_eq!(season_no("S01E03"), 1);
    assert_eq!(season_no("无职转生Ⅲ 到了异世界就拿出真本事"), 3);
    assert_eq!(season_no("某科学的超电磁炮T"), 0);
}

/// 搜索列表第一条常是第一季：want=3 必须挑到第三季。
/// Bug-2：want=0 时混合候选（主条目/S1 + 高季续作）应过滤掉续作、选中主条目/S1；
/// 若候选全是高季续作则返回 None（绝不把续作错配成第一季）。
#[test]
fn pick_by_season_skips_first_season() {
    let list = vec![
        json!({"name":"無職転生","name_cn":"无职转生","images":{"large":"s1"}}),
        json!({"name":"無職転生 Ⅲ","name_cn":"无职转生 第三季","images":{"large":"s3"}}),
    ];
    let got = pick_by_season(&list, 3)
        .and_then(|v| v.get("images"))
        .and_then(|v| v.get("large"))
        .and_then(Value::as_str);
    assert_eq!(got, Some("s3"));
    let got = pick_by_season(&list, 0)
        .and_then(|v| v.get("images"))
        .and_then(|v| v.get("large"))
        .and_then(Value::as_str);
    assert_eq!(got, Some("s1"), "混合候选应过滤掉第三季续作、选中主条目");
    let only_sequel = vec![
        json!({"name":"無職転生 Ⅲ","name_cn":"无职转生 第三季","images":{"large":"s3"}}),
    ];
    assert!(
        pick_by_season(&only_sequel, 0).is_none(),
        "候选全是高季续作且 want=0 时必须拒绝盲选"
    );
    let no_season = vec![json!({"name":"無職転生","name_cn":"无职转生","images":{"large":"s1"}})];
    let got = pick_by_season(&no_season, 0)
        .and_then(|v| v.get("images"))
        .and_then(|v| v.get("large"))
        .and_then(Value::as_str);
    assert_eq!(got, Some("s1"), "候选无季标记时仍可选中主条目");
}

/// 真实场景：搜索「败犬女主太多了」混入第二季时，want=0 必须命中第一季主条目。
#[test]
fn pick_by_season_want_zero_filters_real_sequel_candidates() {
    let mixed = vec![
        json!({"name":"敗北ヒロインが多すぎる！ 第2期","name_cn":"败犬女主太多了！ 第二季","images":{"large":"s2"}}),
        json!({"name":"敗北ヒロインが多すぎる！","name_cn":"败犬女主太多了！","images":{"large":"s1"}}),
    ];
    fn large(v: Option<&Value>) -> Option<&str> {
        v.and_then(|x| x.get("images"))
            .and_then(|x| x.get("large"))
            .and_then(Value::as_str)
    }
    // 混合：want=0 命中第一季，want=2 命中第二季
    assert_eq!(large(pick_by_season_q(&mixed, 0, "败犬女主太多了")), Some("s1"));
    assert_eq!(large(pick_by_season_q(&mixed, 2, "败犬女主太多了")), Some("s2"));
    // 纯第二季候选：want=0 必须 None
    let only_s2 = vec![json!({"name":"敗北ヒロインが多すぎる！ 第2期","name_cn":"败犬女主太多了！ 第二季","images":{"large":"s2"}})];
    assert!(pick_by_season(&only_s2, 0).is_none());
    // 显式第一季 + 第二季：want=0 保留 S1 命中第一季
    let s1_s2 = vec![
        json!({"name":"某番 第二季","name_cn":"某番 第二季","images":{"large":"b"}}),
        json!({"name":"某番 第一季","name_cn":"某番 第一季","images":{"large":"a"}}),
    ];
    assert_eq!(large(pick_by_season(&s1_s2, 0)), Some("a"));
}

/// 换叫法重试：整名搜不到时至少能退回主名。
#[test]
fn variants_drop_season_and_roman_suffix() {
    let v = series_variants("无职转生 第三季");
    assert!(v.iter().any(|x| x == "无职转生"), "{v:?}");
    let v = series_variants("无职转生Ⅲ 到了异世界就拿出真本事");
    assert!(v.iter().any(|x| x == "无职转生"), "{v:?}");
    let v = series_variants("葬送的芙莉莲 第二季");
    assert!(v.iter().any(|x| x == "葬送的芙莉莲"), "{v:?}");
    assert!(v.len() <= 4);
    }
