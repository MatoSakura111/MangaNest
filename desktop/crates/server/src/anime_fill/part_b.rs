use super::*;

/// 补齐缺集：直接下载进本番目录（不打开播放器、不落缓存）。
pub async fn fill(state: Arc<AppState>, name: &str, eps: &[u32], dir: &str) -> Value {
    if eps.is_empty() {
        return json!({"ok": false, "error": "没有要补的集"});
    }
    let name = name.trim();
    if name.is_empty() {
        return json!({"ok": false, "error": "没有番名"});
    }
    let save = dir.trim();
    if save.is_empty() || !Path::new(save).is_dir() {
        return json!({
            "ok": false,
            "error": format!("找不到这部番的目录：{}", if save.is_empty() { "（空）" } else { save }),
        });
    }

    // 先确保 VPN/代理探路已完成，否则首次搜索 5 个 RSS 源时 nyaa/dmhy/acgnx 会走直连直接撞墙。
    let cfg = state.config();
    let _ = crate::cloud::proxy::resolve(&mh_core::store::s(cfg.get("httpProxy"))).await;

    let r = anime_resources::search_resources(state.clone(), name, 1000).await;
    let items = r
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        anime_resources::cache_drop(name);
        return json!({
            "ok": false,
            "error": "没搜到缺的这几集的资源（字幕组可能还没发），过几天再试",
            "no": eps,
        });
    }
    let (_, local_season) = bare_query(name);
    let (singles, mut no) = pick_singles(&items, eps, local_season);
    let pack = if no.is_empty() {
        None
    } else {
        pick_pack(&state, &items, &no, 0).await
    };
    if let Some(p) = &pack {
        no.retain(|n| !p.want.iter().any(|(e, _)| e == n));
    }
    let mut plan = Plan { singles, pack, no };
    let left: Vec<u32> = eps
        .iter()
        .copied()
        .filter(|n| !plan_covers(&plan, *n))
        .collect();
    if !left.is_empty() {
        let (bare, season) = bare_query(name);
        if !bare.is_empty() && bare != name {
            let more = anime_resources::search_resources(state.clone(), &bare, 300).await;
            if let Some(items2) = more.get("items").and_then(Value::as_array) {
                if let Some(more_pack) = pick_pack(&state, items2, &left, season).await {
                    let old = plan.pack.as_ref().map(|p| p.want.len()).unwrap_or(0);
                    if more_pack.want.len() > old {
                        plan.pack = Some(more_pack);
                    }
                }
            }
        }
    }
    plan.no = eps
        .iter()
        .copied()
        .filter(|n| !plan_covers(&plan, *n))
        .collect();
    if plan.singles.is_empty() && plan.pack.is_none() {
        anime_resources::cache_drop(name);
        let (bare, _) = bare_query(name);
        if !bare.is_empty() && bare != name {
            anime_resources::cache_drop(&bare);
        }
        return json!({
            "ok": false,
            "error": "没找到缺的这几集的资源（字幕组可能还没发），过几天再试",
            "no": plan.no,
        });
    }
    match run_plan(&state, &plan, save).await {
        Ok((added, mode, hashes)) => json!({
            "ok": true,
            "mode": mode,
            "added": added,
            "no": plan.no,
            "hash": hashes.first().cloned().unwrap_or_default(),
            "dir": save,
        }),
        Err(e) => json!({"ok": false, "error": e, "no": plan.no}),
    }
}

/// 详情页或追更页一打开就把代理与两趟搜索先跑掉（后台，不阻塞、失败静默）。
pub fn warm(state: Arc<AppState>, name: String) {
    tokio::spawn(async move {
        let cfg = state.config();
        let _ = crate::cloud::proxy::resolve(&mh_core::store::s(cfg.get("httpProxy"))).await;
        let _ = anime_resources::search_resources(state.clone(), &name, 1000).await;
        let (bare, season) = bare_query(&name);
        if !bare.is_empty() && bare != name && season > 0 {
            let _ = anime_resources::search_resources(state, &bare, 300).await;
        }
    });
}

/// `POST /api/anime/fill {"name","eps","dir"}` —— 补齐缺集 / 追更。
pub async fn post_fill(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let eps: Vec<u32> = b
        .get("eps")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| {
                    v.as_u64()
                        .or_else(|| {
                            v.as_i64()
                                .and_then(|x| u32::try_from(x).ok())
                                .map(u64::from)
                        })
                        .and_then(|x| u32::try_from(x).ok())
                })
                .collect()
        })
        .unwrap_or_default();
    axum::Json(fill(state, &s_of(&b, "name"), &eps, &s_of(&b, "dir")).await).into_response()
}

/// `POST /api/anime/fill/warm {"name"}` —— 把补齐要用的搜索先在后台跑掉。
pub async fn post_fill_warm(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let name = s_of(&b, "name");
    let queued = !name.is_empty();
    if queued {
        warm(state, name);
    }
    axum::Json(json!({"ok": true, "queued": queued})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(src: &str, title: &str, seeds: u64) -> Value {
        json!({
            "src": src, "title": title, "seeders": seeds,
            "torrent": format!("https://x/{}.torrent", title.len()),
            "magnet": "",
        })
    }

    #[test]
    fn quality_trades_resolution_against_seeders() {
        let uhd = item("mikan", "[组] 某番 - 01 [2160p]", 300);
        let fhd = item("mikan", "[组] 某番 - 01 [1080p]", 300);
        let hd = item("mikan", "[组] 某番 - 01 [720p]", 300);
        assert!(quality(&uhd) > quality(&fhd));
        assert!(quality(&fhd) > quality(&hd));
        // 做种多的 720p 可以压过没人做种的 1080p
        let dead = item("acgnx", "[组] 某番 - 01 [1080p]", 0);
        assert!(
            quality(&hd) > quality(&dead),
            "200 种 720p 应该压过 0 种 1080p"
        );
    }

    #[test]
    fn bare_query_strips_only_trailing_season() {
        assert_eq!(bare_query("无职转生 第三季"), ("无职转生".into(), 3));
        assert_eq!(bare_query("无职转生 S2"), ("无职转生".into(), 2));
        assert_eq!(bare_query("无职转生 2期"), ("无职转生".into(), 2));
        assert_eq!(bare_query("无职转生 Season 3"), ("无职转生".into(), 3));
        assert_eq!(
            bare_query("无职转生 到了异世界就拿出真本事"),
            ("无职转生 到了异世界就拿出真本事".into(), 0)
        );
    }

    #[test]
    fn same_season_requires_explicit_marker() {
        assert!(same_season(3, "无职转生 第三季"));
        assert!(same_season(3, "[组] 无职转生 S03 [1080p]"));
        assert!(!same_season(3, "无职转生 S030"), "S030 不是 3");
        assert!(!same_season(3, "无职转生 第二季"));
        assert!(same_season(2, "无职转生 Ⅱ"));
        assert!(same_season(0, "什么都行"), "0 表示不限制");
    }

    /// ★ 真机 2026-11-23：本地要补第一季第 1 集，资源页里只剩 `Frieren S2 - 01`，
    /// 按"同集号 + 画质最高"选就把第二季的第 1 集下进了第一季目录。
    #[test]
    fn wrong_season_is_rejected() {
        assert_eq!(
            season_of_title("[Feibanyama] Frieren Beyond Journeys End S2 - 01 [2160p]"),
            2
        );
        assert!(
            !season_fits(0, "[组] 某番 S2 - 01 [1080p]"),
            "第一季不能补 S2"
        );
        assert!(season_fits(0, "[组] 某番 S1 - 01 [1080p]"));
        assert!(
            season_fits(0, "[组] 某番 - 01 [1080p]"),
            "没写季就按同季处理"
        );
        assert!(season_fits(2, "[组] 某番 S02 - 01 [1080p]"));
        assert!(!season_fits(2, "[组] 某番 S3 - 01 [1080p]"));
    }

    #[test]
    fn higher_season_is_not_used_for_first_season() {
        let items = vec![
            item("acgnx", "[Feibanyama] Frieren S2 - 01 [2160p]", 100),
            item("dmhy", "[组] 葬送的芙莉莲 - 01 [1080p]", 10),
        ];
        let plan = pick_singles(&items, &[1], 0);
        assert_eq!(plan.0.len(), 1);
        assert!(
            title_of(&plan.0[0].1[0]).contains("葬送的芙莉莲"),
            "必须选第一季那条：{:?}",
            plan.0[0].1
        );
    }

    #[test]
    fn single_episode_picks_the_best_quality() {
        let items = vec![
            item("mikan", "[组] 某番 - 01 [720p]", 10),
            item("acgnx", "[组] 某番 - 01 [1080p]", 30),
            item("dmhy", "[组] 某番 - 02 [1080p]", 5),
        ];
        let (singles, no) = pick_singles(&items, &[1, 2], 0);
        assert_eq!(singles.len(), 2);
        assert_eq!(singles[0].0, 1);
        assert!(
            title_of(&singles[0].1[0]).contains("1080p"),
            "同集要 1080p 那条"
        );
        assert!(no.is_empty());
    }
}

