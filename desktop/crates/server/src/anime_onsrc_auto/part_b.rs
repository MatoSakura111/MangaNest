use super::*;

pub(super) async fn check_sub_url(url: &str, host: &str) -> Result<(), &'static str> {
    if url.is_empty() {
        return Err("url_empty");
    }
    if !url.starts_with("https://") {
        return Err("url_not_https");
    }
    let bare = host
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_string();
    if bare == "localhost" {
        return Err("host_blocked");
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err("host_blocked");
        }
    } else if !host_allowed(host).await {
        return Err("host_blocked");
    }
    Ok(())
}

pub(super) fn build_sub_patch(doc: &Value) -> (Map<String, Value>, usize) {
    let mut patch = Map::new();
    let mut enabled = Map::new();
    let mut seen: Vec<&'static str> = Vec::new();
    if let Some(list) = doc.get("sources").and_then(Value::as_array) {
        for it in list {
            let id = it.get("id").and_then(Value::as_str).unwrap_or("");
            let Some(site) = sites::site(id) else { continue };
            if !seen.contains(&site.id) {
                seen.push(site.id);
            }
            enabled.insert(
                id.to_string(),
                json!(it.get("enabled").and_then(Value::as_bool).unwrap_or(true)),
            );
            if let Some(base) = it.get("base").and_then(Value::as_str).map(str::trim) {
                if base.starts_with("https://") && base_allowed(site, &host_of(base)) {
                    patch.insert(site.base_cfg.to_string(), json!(base.trim_end_matches('/')));
                }
            }
        }
    } else if let Some(m) = doc.get("sources").and_then(Value::as_object) {
        for (id, v) in m {
            let Some(site) = sites::site(id) else {
                continue;
            };
            if !seen.contains(&site.id) {
                seen.push(site.id);
            }
            enabled.insert(id.clone(), json!(v.as_bool().unwrap_or(true)));
        }
    }
    if !enabled.is_empty() {
        patch.insert("animeOnsrcSources".into(), Value::Object(enabled));
    }
    (patch, seen.len())
}

/// 启动时与保存订阅后各拉一次；失败不改配置，只写状态。
pub(crate) async fn refresh_subscription(state: Arc<AppState>) {
    let cfg = state.store.config();
    let url = cfg
        .get("animeOnsrcSubscription")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let host = host_of(&url);
    let code = match check_sub_url(&url, &host).await {
        Ok(()) => "",
        Err(code) => code,
    };
    if code == "url_empty" {
        status(state.as_ref(), None, code, code_text(code), "", 0);
        return;
    }
    if !code.is_empty() {
        status(state.as_ref(), Some(false), code, code_text(code), &host, 0);
        return;
    }
    let text = match fetch_sub(&url).await {
        Ok(t) => t,
        Err(code) => {
            status(state.as_ref(), Some(false), code, code_text(code), &host, 0);
            return;
        }
    };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        status(
            state.as_ref(),
            Some(false),
            "bad_json",
            code_text("bad_json"),
            &host,
            0,
        );
        return;
    };
    let (patch, applied) = build_sub_patch(&doc);
    if applied == 0 {
        status(
            state.as_ref(),
            Some(false),
            "no_known_source",
            code_text("no_known_source"),
            &host,
            0,
        );
        return;
    }
    if !patch.is_empty() {
        // save_config 返回 Map<String, Value>，内部写盘失败已 tracing::error!。
        state.store.save_config(&patch);
    }
    status(state.as_ref(), Some(true), "ok", "", &host, applied);
}

pub(super) fn base_allowed(site: &Site, host: &str) -> bool {
    let h = host.split(':').next().unwrap_or("").trim_end_matches('.');
    match site.id {
        "girigiri" => h == "girigirilove.com" || h.ends_with(".girigirilove.com"),
        "akianime" => h == "akianime.cc" || h.ends_with(".akianime.cc"),
        "anime7" => h == "anime7.top" || h.ends_with(".anime7.top"),
        "mxdm" => h == "dcc3.com" || h.ends_with(".dcc3.com"),
        "age" => h == "agedm.io" || h.ends_with(".agedm.io"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_ip_table() {
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "192.168.1.1",
            "169.254.1.1",
            "172.16.0.1",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
        ] {
            assert!(!is_public_ip(ip.parse().expect("ip")), "{ip} 应拒绝");
        }
        for ip in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
            assert!(is_public_ip(ip.parse().expect("ip")), "{ip} 应允许");
        }
    }

    #[test]
    fn source_error_classifies() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("mh-onsrc-err-{}-{stamp}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let state = Arc::new(AppState::with_home(
            dir.clone(),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            dir.clone(),));
        let unknown = source_error(state.as_ref(), "nope");
        assert_eq!(unknown["code"], "unknown_source");
        let mut patch = Map::new();
        patch.insert("animeOnsrcSources".into(), json!({"age": false}));
        state.store.save_config(&patch);
        let disabled = source_error(state.as_ref(), "age");
        assert_eq!(disabled["code"], "source_disabled");
        let mut all = Map::new();
        all.insert("animeOnsrcEnabled".into(), json!(false));
        state.store.save_config(&all);
        let closed = source_error(state.as_ref(), "age");
        assert_eq!(closed["code"], "onsrc_closed");
        assert!(closed["error"].as_str().unwrap_or("").contains("在线源已关闭"));
    }

    fn test_state(tag: &str) -> Arc<AppState> {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("mh-onsrc-{tag}-{}-{stamp}", std::process::id()));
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
    fn ep_guard_rejects_candidate_missing_target_ep() {
        // 候选源只有 1~5 集，目标是第 8 集 → 淘汰。
        let lines = vec![json!({
            "line": 1, "vip": false,
            "eps": [{"no": 1}, {"no": 2}, {"no": 5}]
        })];
        assert!(!lines_have_ep(&lines, "8"));
        // 目标集存在则通过，且 cur 对应线路确实含该集。
        assert!(lines_have_ep(&lines, "5"));
        let got_ok = json!({"ok": true, "cur": 1});
        assert!(response_matches_ep(&got_ok, &lines, "5"));
        // cur 指向不含目标集的线路 → 淘汰，绝不静默落首集。
        let lines2 = vec![
            json!({"line": 1, "eps": [{"no": 1}]}),
            json!({"line": 2, "eps": [{"no": 8}]}),
        ];
        assert!(lines_have_ep(&lines2, "8"));
        assert!(!response_matches_ep(&got_ok, &lines2, "8"));
        // 空集列表视为不通过。
        assert!(!lines_have_ep(&[], "1"));
        // 兼容 `e` 字段名。
        let lines3 = vec![json!({"line": 3, "eps": [{"e": 8}]})];
        assert!(lines_have_ep(&lines3, "8"));
    }

    #[test]
    fn waves_keep_same_host_separate() {
        let state = test_state("waves");
        for width in [2usize, 3] {
            let flat: Vec<&'static Site> = sites::SITES.into_iter().collect();
            let total_sites = flat.len();
            let waves = build_waves(state.as_ref(), flat, width);
            assert!(waves.iter().all(|w| w.len() <= width));
            let total: usize = waves.iter().map(Vec::len).sum();
            assert_eq!(total, total_sites);
            for w in &waves {
                let mut hosts = Vec::new();
                for s in w {
                    let h = site_host(state.as_ref(), s);
                    assert!(!hosts.contains(&h), "同 host {h} 不应在同一波次");
                    hosts.push(h);
                }
            }
        }
    }

    #[tokio::test]
    async fn startup_allowed_before_first_frame_playing_blocked() {
        let state = test_state("guard");
        // 未出首帧：播放中兜底被拦，起播接力放行。
        let mut g = lock(&state.onsrc_guard);
        g.playing_at = 0.0;
        g.last_auto_at = 0.0;
        g.manual_until = 0.0;
        g.auto_count = 0;
        drop(g);
        assert_eq!(
            allow_auto_mode(state.as_ref(), false).unwrap_err().0,
            "auto_blocked"
        );
        assert!(allow_auto_mode(state.as_ref(), true).is_ok());
    }

    #[tokio::test]
    async fn stale_gen_rejected_without_side_effects() {
        // 用一个比任何并行测试都大的 gen 先推进基准，再发一个仅小 1 的旧 gen：
        // 499_999 必然小于 500_000 且不可能触发空闲重置（同一时刻连续两次进入），
        // 因此断言不依赖全局绝对数值，也不被并行测试抬高 PLAY_GEN 误伤。
        // 持全局代次测试锁：与其它读写 PLAY_GEN_STATE 的测试串行，结束后复位状态。
        // 持全局代次锁完成「推进基准 + 发过期请求 + 断言」，避免并行测试插入更大 gen。
        // 本测试为 #[tokio::test]，运行时内不可 block_on，故直接拿锁后在 async 体内 await。
        let _g = crate::onsrc_guard::gen_test_lock();
        crate::onsrc_guard::reset_play_gen_for_test();
        assert!(enter_play_gen(500_000));
        let state = test_state("gen");
        // 同口径：当前基准已是 500_000，499_999 判过期。
        assert!(!crate::onsrc_guard::is_play_gen_current(499_999));
        let got = auto_with_gen(
            state.clone(),
            "测试番",
            "1",
            "2024",
            "age",
            "subj",
            None,
            499_999,
            true,
        )
        .await;
        // 过期请求必须被拒并返回 stale_gen。
        let code = got["code"].as_str().unwrap_or("");
        assert!(code == "stale_gen", "过期请求应被拒为 stale_gen，实际 code={code}, got={got}");
        // 过期请求不得占用自动换源计数。
        let g = lock(&state.onsrc_guard);
        assert_eq!(g.auto_count, 0);
        drop(g);
        crate::onsrc_guard::reset_play_gen_for_test();
        drop(_g);
    }

    #[test]
    fn exclude_parsed_and_candidates_filtered() {
        // 数组形式：去空白、转小写、去重。
        let arr = parse_exclude(Some(&json!([" girigiri ", "AGE", "girigiri", ""])));
        assert_eq!(arr, vec!["girigiri".to_string(), "age".to_string()]);
        // 逗号字符串形式。
        let s = parse_exclude(Some(&json!("girigiri, age ,, Akianime")));
        assert_eq!(
            s,
            vec![
                "girigiri".to_string(),
                "age".to_string(),
                "akianime".to_string()
            ]
        );
        // 缺省/空值 → 空集合。
        assert!(parse_exclude(None).is_empty());
        assert!(parse_exclude(Some(&json!(""))).is_empty());
        assert!(parse_exclude(Some(&Value::Null)).is_empty());

        // 候选过滤：保留原顺序，剔除 exclude 与当前源 from。
        let ranked: Vec<&'static Site> = sites::SITES.into_iter().collect();
        let all_ids: Vec<&str> = ranked.iter().map(|s| s.id).collect();
        assert!(all_ids.len() >= 3, "至少要有 3 个源才能验证过滤");
        let (from, ex1, ex2) = (all_ids[0], all_ids[1], all_ids[2]);
        let excl = parse_exclude(Some(&json!(format!("{ex1}, {ex2}"))));
        let got = filter_candidates(ranked.clone(), from, &excl);
        let ids: Vec<&str> = got.iter().map(|s| s.id).collect();
        let expect: Vec<&str> = all_ids[3..].to_vec();
        assert_eq!(ids, expect);
        assert!(!ids.contains(&from) && !ids.contains(&ex1) && !ids.contains(&ex2));
        // 无 exclude 时等价于只排除 from，且保持 ranked_sites 顺序。
        let got2 = filter_candidates(ranked.clone(), from, &[]);
        let ids2: Vec<&str> = got2.iter().map(|s| s.id).collect();
        assert_eq!(ids2, all_ids[1..].to_vec());
        // exclude 命中不存在的 key 不影响结果。
        let got3 = filter_candidates(ranked, from, &["no-such-site".to_string()]);
        let ids3: Vec<&str> = got3.iter().map(|s| s.id).collect();
        assert_eq!(ids3, all_ids[1..].to_vec());
    }
}

