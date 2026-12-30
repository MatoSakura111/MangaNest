use super::*;

#[test]
fn season_and_part_split() {
    let s = sig("葬送的芙莉莲 第二季");
    assert_eq!(s.season, 2);
    assert_eq!(s.part, 1);
    assert_eq!(s.base, "葬送的芙莉莲");
    let s = sig("进击的巨人 最终季 完结篇");
    assert_eq!(s.part, 2, "完结篇算后篇");
    assert!(s.base.contains("进击的巨人"));
    let s = sig("SPY×FAMILY Season 2");
    assert_eq!(s.season, 2);
    assert!(!s.base.contains("season"));
}

#[test]
fn season_mismatch_is_zero() {
    let a = sig("葬送的芙莉莲");
    let b = sig("葬送的芙莉莲 第二季");
    assert_eq!(title_score(&a, &b), 0, "季数对不上直接不合格");
    assert_eq!(title_score(&a, &sig("葬送的芙莉莲")), 100);
}

#[test]
fn trailing_number_is_season_not_title() {
    /* 末尾裸数字表示季度，不参与片名匹配。 */
    assert_eq!(sig("赛博朋克：边缘行者 2").season, 2);
    assert_eq!(sig("赛博朋克：边缘行者 2").base, "赛博朋克边缘行者");
    assert_eq!(sig("葬送的芙莉莲2").season, 2, "汉字后紧跟数字也算季度");
    let s1 = json!({"title": "赛博朋克：边缘行者", "year": "2022", "kind": "TV"});
    assert_eq!(
        item_score("赛博朋克：边缘行者 2", "", &s1),
        0,
        "第一季不能顶第二季"
    );
    let s2 = json!({"title": "赛博朋克：边缘行者 2", "year": "2027", "kind": "TV"});
    assert!(item_score("赛博朋克：边缘行者 2", "", &s2) >= 80);
    let s2cn = json!({"title": "赛博朋克：边缘行者 第二季", "year": "2027", "kind": "TV"});
    assert!(item_score("赛博朋克：边缘行者 2", "", &s2cn) >= 80);
}

#[test]
fn trailing_number_does_not_break_real_numeric_titles() {
    /* 2077 / 00 / 86 不能被当成季度，否则这些片会全部错配。 */
    assert_eq!(sig("赛博朋克 2077").season, 0);
    assert_eq!(sig("赛博朋克 2077").base, "赛博朋克2077");
    assert_eq!(sig("高达 00").season, 0);
    assert_eq!(sig("86 不存在的战区").season, 0);
    assert_eq!(sig("86 不存在的战区").base, "86不存在的战区");
    /* 单独的「2」没有主体，不能当季度。 */
    assert_eq!(sig("2").season, 0);
}

#[test]
fn popular_titles_with_subtitles_match() {
    /* 源站实际标题短名必须能认到「短名 + 长副标题」。 */
    let q = sig("无职转生 第三季");
    let r = sig("无职转生Ⅲ 到了异世界就拿出真本事");
    assert!(
        title_score(&q, &r) >= 80,
        "第三季要认到长副标题：{}",
        title_score(&q, &r)
    );
    let it = json!({"title": "无职转生Ⅲ 到了异世界就拿出真本事", "year": "2026", "kind": "动画"});
    assert_eq!(item_score("无职转生 第三季", "", &it), 88);
}

#[test]
fn final_season_is_not_first_season() {
    /* 裸「进击的巨人」不能被「最终季」顶上来。 */
    let it = json!({"title": "进击的巨人 最终季", "year": "2020", "kind": "动画"});
    assert_eq!(item_score("进击的巨人", "", &it), 0);
    let exact = json!({"title": "进击的巨人", "year": "2013", "kind": "动画"});
    assert_eq!(item_score("进击的巨人", "", &exact), 100);
    assert!(item_score("进击的巨人 最终季", "", &it) >= 80);
}

#[test]
fn recap_movie_is_not_the_tv_series() {
    /* 裸名只匹配正片或第一季，排除总集篇、OAD 与编年史。 */
    let recap = json!({"title": "进击的巨人 总集篇 最后的进击", "year": "", "kind": ""});
    assert_eq!(item_score("进击的巨人", "", &recap), 0);
    let oad = json!({"title": "进击的巨人OAD", "year": "2013", "kind": "OVA"});
    assert_eq!(item_score("进击的巨人", "", &oad), 0);
    /* 标题里没写 OVA，但源站 kind=OVA 一样要拦：无悔的选择是 OAD。 */
    let ova_kind = json!({"title": "进击的巨人 无悔的选择", "year": "2014", "kind": "OVA"});
    assert_eq!(item_score("进击的巨人", "2014", &ova_kind), 0);
    let chronicle = json!({"title": "进击的巨人 编年史", "year": "2020", "kind": "剧场版"});
    assert_eq!(item_score("进击的巨人", "", &chronicle), 0);
    /* 剧场版也不能冒充 TV 卡：akianime 把它标成普通条目，2014 年刚好匹配。 */
    let movie = json!({"title": "进击的巨人剧场版：觉醒的咆哮", "year": "2014", "kind": ""});
    assert_eq!(item_score("进击的巨人", "2014", &movie), 0);
    /* 用户明确点了总集篇，才允许同名总集篇。 */
    assert!(item_score("进击的巨人 总集篇", "", &recap) > 0);
    let exact = json!({"title": "进击的巨人", "year": "2013", "kind": "TV"});
    assert_eq!(item_score("进击的巨人", "2013", &exact), 120);
}

#[test]
fn qualifier_tail_is_another_work() {
    /* 浪客剑心 追忆篇（4 集）不能被 TV 正片（94 集）顶替 —— 界面看到的就是
    「共 94 集」，每集都写着追忆篇。 */
    let tv = json!({"title": "浪客剑心", "year": "", "kind": "TV"});
    assert_eq!(item_score("浪客剑心 追忆篇", "", &tv), 0);
    let ova = json!({"title": "浪客剑心 追忆篇", "year": "", "kind": "OVA"});
    assert_eq!(item_score("浪客剑心 追忆篇", "", &ova), 100);
    /* 反过来一样：裸名不能被分篇条目顶替。 */
    let arc = json!({"title": "浪客剑心 星霜篇", "year": "", "kind": "OVA"});
    assert_eq!(item_score("浪客剑心", "", &arc), 0);
    /* 副标题不是限定词：还是同一部。 */
    let sub =
        json!({"title": "辉夜大小姐想让我告白～天才们的恋爱头脑战～", "year": "", "kind": "TV"});
    assert!(item_score("辉夜大小姐想让我告白", "", &sub) >= 80);
}

#[test]
fn named_part_tails_do_not_cross_match() {
    /* 2026-12-01 用户点「Re:Zero 第四季 夺还篇」，源站返回「第四季 丧失篇」，
    103 分（88 标题 + 15 年差修正）压过了门槛；这里必须 0。 */
    let wrong = json!({
        "title": "Re：从零开始的异世界生活 第四季 丧失篇",
        "year": "2026",
        "kind": "TV"
    });
    assert_eq!(
        item_score("Re：从零开始的异世界生活 第四季 夺还篇", "2026", &wrong),
        0
    );
    let right = json!({
        "title": "Re：从零开始的异世界生活 第四季 夺还篇",
        "year": "2026",
        "kind": "TV"
    });
    assert_eq!(
        item_score("Re：从零开始的异世界生活 第四季 夺还篇", "2026", &right),
        120
    );
    /* 同名分篇仍要能命中；没有分篇的副标题也不能被误杀。 */
    let same = json!({"title": "浪客剑心 追忆篇", "year": "", "kind": "OVA"});
    assert_eq!(item_score("浪客剑心 追忆篇", "", &same), 100);
}

#[test]
fn movie_title_can_match() {
    let q = sig("辉夜大小姐想让我告白 通往大人的阶梯");
    let r = sig("剧场版 辉夜大小姐想让我告白 通往大人的阶梯");
    assert!(
        title_score(&q, &r) >= 80,
        "剧场版前缀不该把同一部挤下 80：{}",
        title_score(&q, &r)
    );
}

#[test]
fn year_adjusts_and_kind_gates() {
    let it = json!({"title": "葬送的芙莉莲", "year": "2023", "kind": "动画"});
    assert_eq!(
        item_score("葬送的芙莉莲", "2023", &it),
        120,
        "同季同年 100+20"
    );
    assert_eq!(
        item_score("葬送的芙莉莲", "2026", &it),
        70,
        "差年 -30，掉到 80 以下"
    );
    assert_eq!(item_score("葬送的芙莉莲 第二季", "2023", &it), 0);
    let movie = json!({"title": "剧场版 某番", "year": "", "kind": "剧场版"});
    assert!(item_score("某番 剧场版", "", &movie) > 0);
    let ova = json!({"title": "某番 OVA", "year": "", "kind": "剧场版"});
    assert_eq!(item_score("某番 OVA", "", &ova), 0, "OVA 不能拿剧场版顶替");
    let ova_ok = json!({"title": "某番 OVA", "year": "", "kind": "OVA"});
    assert!(item_score("某番 OVA", "", &ova_ok) > 0);
}

#[test]
fn eps_union_skips_vip() {
    let lines = vec![
        json!({"vip": false, "eps": [{"no": 1}, {"no": 2}]}),
        json!({"vip": false, "eps": [{"no": 2}, {"no": 3}]}),
        json!({"vip": true, "eps": [{"no": 9}]}),
    ];
    assert_eq!(eps_count(&lines), 3);
}

#[test]
fn cache_key_shape() {
    assert_eq!(pick_key("  辉夜大小姐  ", " 2026 ", ""), "辉夜大小姐|2026");
    assert_eq!(pick_key("ABC", "", ""), "abc|");
    assert_eq!(pick_key("进击的巨人", "2013", "357"), "subj:357");
}

#[tokio::test]
async fn hint_returns_identity_without_network() {
    let site = sites::site("girigiri").expect("girigiri 注册在表里");
    let w = try_hint(site, "3632", "", "进击的巨人")
        .await
        .expect("hint 不应失败");
    assert_eq!(w.source, "girigiri");
    assert_eq!(w.sid, "3632");
    assert_eq!(w.score, 100);
}

fn temp_state(tag: &str) -> Arc<AppState> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("mh-pick-{tag}-{}-{stamp}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    AppState::with_home(
        dir.clone(),
        dir.clone(),
        Arc::new(crate::host::NullHost),
        crate::cloud::Hub::real(),
        dir,
    )
}

#[test]
fn prepare_excludes_source() {
    let ex = exclude_set("girigiri, age ;nope,,  ");
    assert!(ex.contains("girigiri"), "逗号分隔的第一个源要收");
    assert!(ex.contains("age"), "分号 / 空格分隔也要收");
    assert!(!ex.contains("nope"), "不认识的源 id 不参与排除");
    assert!(exclude_set("").is_empty());
}

#[test]
fn excluded_source_cache_is_skipped() {
    let state = temp_state("cache");
    let key = "subj:9001";
    let row = json!({
        "ver": PICK_VER, "at": now_secs(), "source": "girigiri", "sid": "1",
        "subject": "9001", "title": "测试番", "candidateOnly": true,
        "coverTried": true, "lines": [],
    });
    let mut items = Map::new();
    items.insert(key.to_string(), row);
    let doc = json!({"items": items});
    std::fs::write(state.data_dir.join(PICK_FILE), doc.to_string()).expect("写临时缓存");
    let none = HashSet::new();
    assert!(
        cache_row(&state, key, &none, "测试番").is_some(),
        "没排除时应命中缓存"
    );
    let ex: HashSet<String> = ["girigiri".to_string()].into_iter().collect();
    assert!(
        cache_row(&state, key, &ex, "测试番").is_none(),
        "排除当前源后不能再用它的 6 小时缓存"
    );
}

#[test]
fn excluded_all_returns_no_match() {
    let state = temp_state("all");
    let ex: HashSet<String> = sites::SITES.iter().map(|s| s.id.to_string()).collect();
    let out = no_candidate(&state, &ex, Vec::new(), Instant::now());
    assert_eq!(out["code"], "no_match", "全被排除要明确说没有别的在线源");
    let empty = HashSet::new();
    let out = no_candidate(&state, &empty, Vec::new(), Instant::now());
    assert_eq!(out["code"], "onsrc_unavailable", "没人排除时才是源站不可用");
}

#[test]
fn low_health_perfect_keeps_waiting() {
    let state = temp_state("health");
    let now = now_secs();
    let mut doc = Map::new();
    for i in 0..5 {
        doc.insert(
            format!("6|girigiri|https://a|{i}|1|1"),
            json!({"ok": false, "ts": now, "height": 0}),
        );
        doc.insert(
            format!("6|age|https://b|{i}|1|1"),
            json!({"ok": true, "ts": now, "height": 1080}),
        );
    }
    std::fs::write(
        state.data_dir.join("onsrc_probe.json"),
        Value::Object(doc).to_string(),
    )
    .expect("写临时体检结果");
    assert!(low_health(&state, "girigiri"), "5 条全坏应判低健康");
    assert!(!low_health(&state, "age"), "5 条全通不应判低健康");
    assert!(
        health_rank(&state, "age") > health_rank(&state, "girigiri"),
        "同分时健康源要排前面"
    );
}

#[test]
fn source_quality_smooths_small_samples() {
    let state = temp_state("smooth");
    let now = now_secs();
    let mut doc = Map::new();
    doc.insert(
        "6|age|https://b|1|1|1".to_string(),
        json!({"ok": true, "ts": now}),
    );
    std::fs::write(
        state.data_dir.join("onsrc_probe.json"),
        Value::Object(doc).to_string(),
    )
    .expect("写临时体检结果");
    let site = sites::site("age").expect("age 注册在表里");
    let q = source_quality(&state, site);
    let score = q["score"].as_f64().unwrap_or(0.0);
    assert!(
        (score - 0.667).abs() < 0.002,
        "1 次成功不该直接算 100%：{score}"
    );
}

#[test]
fn auto_win_writes_new_source_cache() {
    let state = temp_state("win");
    let got = json!({
        "source": "age", "sid": "42",
        "lines": [{"line": 1, "eps": [{"no": 1}, {"no": 2}]}],
    });
    record_switch_win(&state, "9002", "测试番", "2026", &got);
    let row = pick_row(&state, "subj:9002").expect("换源成功要写回缓存");
    assert_eq!(row["source"], "age");
    assert_eq!(row["sid"], "42");
    assert!(row.get("badSources").is_none(), "新源要清掉坏源记录");
}

#[test]
fn dead_source_is_marked_and_cache_is_skipped() {
    let state = temp_state("bad");
    let key = "subj:9003";
    let row = json!({
        "ver": PICK_VER, "at": now_secs(), "source": "girigiri", "sid": "1",
        "subject": "9003", "title": "测试番", "candidateOnly": true,
        "coverTried": true, "lines": [],
    });
    let mut items = Map::new();
    items.insert(key.to_string(), row);
    let doc = json!({"items": items});
    std::fs::write(state.data_dir.join(PICK_FILE), doc.to_string()).expect("写临时缓存");
    let ex: HashSet<String> = ["girigiri".to_string()].into_iter().collect();
    mark_pick_bad(&state, key, &ex);
    let row = pick_row(&state, key).expect("标记后行还在");
    let ts = row["badSources"]["girigiri"].as_f64().unwrap_or(0.0);
    assert!(ts >= now_secs() - 5.0, "坏源要带刚死过的时间戳");
    assert!(
        cache_row(&state, key, &HashSet::new(), "测试番").is_some(),
        "行本身仍可用，但下一次 prepare 会把 badSources 并进排除集"
    );
    assert!(
        recent_bad_sources(&row).contains("girigiri"),
        "badSources 要能读回排除集"
    );
}

#[test]
fn bare_query_never_scores_later_season_full() {
    /* 用户查裸名/主名（season=0）时，候选标题带「第2季」/最终季不得满分、不得压过 S1 正片。 */
    let q = sig("葬送的芙莉莲");
    let s2 = sig("葬送的芙莉莲 第二季");
    assert_eq!(title_score(&q, &s2), 0, "裸名不能给第2季满分");
    let final_s = sig("葬送的芙莉莲 最终季");
    assert_eq!(title_score(&q, &final_s), 0, "裸名不能给最终季满分");
    /* 源站副标题写法：主名 + 第2季后缀同样被拦。 */
    let s2_sub = sig("葬送的芙莉莲 第二季 魔法使的旅途");
    assert!(title_score(&q, &s2_sub) < THRESHOLD);
    let it2 = json!({"title": "葬送的芙莉莲 第二季", "year": "", "kind": "TV"});
    assert_eq!(item_score("葬送的芙莉莲", "", &it2), 0);
    /* 查询自带季号>=2 时保持原有季号匹配逻辑。 */
    assert_eq!(
        title_score(&sig("葬送的芙莉莲 第二季"), &sig("葬送的芙莉莲 第二季")),
        100
    );
    assert!(title_score(&sig("葬送的芙莉莲 第二季"), &s2) >= 80);
    let it1 = json!({"title": "葬送的芙莉莲", "year": "", "kind": "TV"});
    assert_eq!(title_score(&q, &sig("葬送的芙莉莲")), 100, "S1 正片仍满分");
    assert!(item_score("葬送的芙莉莲", "", &it1) >= 80);
}

#[tokio::test]
async fn hint_rejects_season_and_derivative_query() {
    let site = sites::site("girigiri").expect("girigiri 注册在表里");
    /* 带明确季号>=2 / OVA 的查询不走盲信 hint 快路径（交给正常搜索按标题打分）。 */
    for q in ["葬送的芙莉莲 第二季", "葬送的芙莉莲 2", "进击的巨人 OVA", "某番 总集篇"] {
        let r = try_hint(site, "3632", "", q).await;
        assert!(r.is_err(), "带季号/派生词的查询不应盲信 hint：{q}");
    }
    /* 正常裸名番仍走零网络快路径，行为不变。 */
    let w = try_hint(site, "3632", "", "进击的巨人")
        .await
        .expect("正常番 hint 仍应成功");
    assert_eq!(w.score, 100);
}

#[test]
fn identity_conflict_catches_later_season_and_derivatives() {
    assert!(identity_conflict("葬送的芙莉莲", "葬送的芙莉莲 第二季", "TV"));
    assert!(identity_conflict("葬送的芙莉莲", "葬送的芙莉莲 最终季", "TV"));
    assert!(identity_conflict("进击的巨人", "进击的巨人 OVA", "OVA"));
    assert!(identity_conflict("进击的巨人", "进击的巨人 总集篇", "TV"));
    assert!(identity_conflict("进击的巨人", "进击的巨人 OAD", "动画"));
    assert!(!identity_conflict("葬送的芙莉莲", "葬送的芙莉莲", "TV"));
    assert!(!identity_conflict("葬送的芙莉莲 第二季", "葬送的芙莉莲 第二季", "TV"));
    assert!(!identity_conflict("进击的巨人 OVA", "进击的巨人 OVA", "OVA"));
    assert!(!identity_conflict("进击的巨人", "", ""), "无标题不拦");
}

#[test]
fn wrong_season_cache_row_is_ignored() {
    let state = temp_state("season");
    let key = "subj:9004";
    let row = json!({
        "ver": PICK_VER, "at": now_secs(), "source": "girigiri", "sid": "1",
        "subject": "9004", "title": "葬送的芙莉莲 第二季", "kind": "TV",
        "candidateOnly": true, "coverTried": true, "lines": [],
    });
    let mut items = Map::new();
    items.insert(key.to_string(), row);
    std::fs::write(
        state.data_dir.join(PICK_FILE),
        json!({"items": items}).to_string(),
    )
    .expect("写临时缓存");
    let none = HashSet::new();
    assert!(
        cache_row(&state, key, &none, "葬送的芙莉莲").is_none(),
        "裸名查询不能复用第2季缓存行"
    );
    assert!(
        cache_row(&state, key, &none, "葬送的芙莉莲 第二季").is_some(),
        "查询自带第2季时同季缓存仍可用"
    );
}

#[test]
fn switch_win_auto_row_gets_short_ttl() {
    let state = temp_state("shortttl");
    let got = json!({
        "source": "age", "sid": "42", "auto": true,
        "title": "测试番 第二季",
        "lines": [{"line": 1, "eps": [{"no": 1}]}],
    });
    record_switch_win(&state, "9005", "测试番", "2026", &got);
    let row = pick_row(&state, "subj:9005").expect("换源成功要写回缓存");
    assert_eq!(row["source"], "age");
    assert!(row.get("shortTtl").is_some(), "自动换源行要打短 TTL 标记");
    assert_eq!(row["title"], "测试番 第二季", "记录条目真实标题供校验");
    let none = HashSet::new();
    /* 错季条目对裸名查询直接判冲突（miss 重搜）；全 null 字段的单行测试不影响 TTL 断言。 */
    assert!(cache_row(&state, "subj:9005", &none, "测试番").is_none());
    /* 超 30 分钟后短 TTL 行失效：即便查询同名（身份不冲突）也不再命中缓存。 */
    let mut old = row.clone();
    old["at"] = json!(now_secs() - 31.0 * 60.0);
    pick_write(&state, "subj:9005", &old);
    assert!(row_ttl(&old) <= 30.0 * 60.0);
    assert!(
        cache_row(&state, "subj:9005", &none, "测试番 第二季").is_none(),
        "自动换源行超 30 分钟必须视为 miss 重搜"
    );
    /* 手动换源行保持 24h TTL。 */
    let manual = json!({
        "source": "age", "sid": "43", "manual": true,
        "title": "测试番",
        "lines": [{"line": 1, "eps": [{"no": 1}]}],
    });
    record_switch_win(&state, "9006", "测试番", "2026", &manual);
    let mrow = pick_row(&state, "subj:9006").expect("手动换源写缓存");
    assert!(mrow.get("shortTtl").is_none(), "手动换源保持 24h");
    assert_eq!(row_ttl(&mrow), STALE_SECS);
}

/// 有界清理：过期条目丢掉，多于上限按最旧淘汰到上限。
#[test]
fn prune_items_caps_to_max_and_drops_expired() {
    let now = 1_000_000.0;
    let mut items = Map::new();
    for i in 0..10u64 {
        // k0 最新，k9 最旧
        items.insert(format!("k{i}"), json!({"at": now - i as f64}));
    }
    items.insert("old".to_string(), json!({"at": now - STALE_SECS - 1.0}));
    prune_items(&mut items, now, 5);
    assert_eq!(items.len(), 5, "应裁到上限 5 条");
    assert!(!items.contains_key("old"), "过期条目被丢");
    assert!(items.contains_key("k0") && items.contains_key("k4"), "保留最新的 5 条");
    assert!(!items.contains_key("k5"), "更旧的被淘汰");
}

/// 磁盘缓存往返：写盘后模拟新进程重新加载能读回；坏 JSON 按空缓存处理不 panic。
#[test]
fn pick_disk_cache_reloads_and_rejects_bad_json() {
    let dir = std::env::temp_dir().join(format!(
        "mh-pickdisk-{}-{}",
        std::process::id(),
        now_secs()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(PICK_FILE);
    let doc = json!({"items": {"subj:42": {"ver": PICK_VER, "at": now_secs(), "source": "age", "sid": "9", "title": "某番", "candidateOnly": true, "lines": [], "coverTried": true}}});
    mh_core::atomic::atomic_json(&path, &doc, Some(1)).unwrap();
    let loaded = read_doc(&path);
    assert!(
        loaded.get("items").and_then(Value::as_object).unwrap().contains_key("subj:42"),
        "写盘后新进程应能读回新鲜缓存"
    );
    // 坏 JSON → 空缓存（不 panic）
    std::fs::write(&path, b"{bad json").unwrap();
    let bad = read_doc(&path);
    assert!(
        bad.get("items").and_then(Value::as_object).unwrap().is_empty(),
        "坏文件按空缓存处理"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// detail-bundle 用的缓存只读路径：只取新鲜可用行，过期/未缓存返回 None（零网络）。
#[test]
fn cached_prepare_json_is_cache_only_and_respects_freshness() {
    let state = temp_state("cachedprep");
    let now = now_secs();
    let key = pick_key("某番", "", "42");
    let fresh = json!({"ver": PICK_VER, "at": now, "source": "age", "sid": "9", "subject": "42", "title": "某番", "kind": "TV", "year": "2024", "status": "", "desc": "", "cover": "", "candidateOnly": true, "lines": [], "eps": 0, "score": 100, "coverTried": true});
    pick_write(&state, &key, &fresh);
    let hit = cached_prepare_json(&state, "某番", "", "42").expect("新鲜缓存应命中");
    assert_eq!(hit["ok"], json!(true));
    assert_eq!(hit["sid"], json!("9"));
    // 过期不当作新鲜命中
    let mut old = fresh.clone();
    old["at"] = json!(now - FRESH_SECS - 60.0);
    pick_write(&state, &key, &old);
    assert!(
        cached_prepare_json(&state, "某番", "", "42").is_none(),
        "过期条目不应命中"
    );
    // 未缓存（不同 sid）→ None
    assert!(cached_prepare_json(&state, "别的", "", "999").is_none());
}
