use super::*;

/// 按**当前磁盘**重算每一部的缺口；目录已经不在了就整条丢掉。
pub(super) fn refresh_missing(items: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for it in items {
        let dir = it.get("dir").and_then(Value::as_str).unwrap_or("");
        if dir.is_empty() || !std::path::Path::new(dir).is_dir() {
            continue;
        }
        let aired = it.get("aired").and_then(Value::as_u64).unwrap_or(0) as u32;
        let have = local_eps(dir);
        let missing: Vec<u32> = if aired > 0 {
            (1..=aired).filter(|n| !have.contains(n)).collect()
        } else {
            Vec::new()
        };
        if missing.is_empty() {
            continue;
        }
        let mut row = it.clone();
        if let Some(o) = row.as_object_mut() {
            o.insert("missing".into(), json!(missing));
            o.insert(
                "have".into(),
                json!(if have.is_empty() {
                    it.get("have").and_then(Value::as_u64).unwrap_or(0)
                } else {
                    have.len() as u64
                }),
            );
        }
        out.push(row);
    }
    out
}

/// 本周在播 ∩ 本地已有 → 用 Bangumi 已放送集数算真缺口。
pub(super) async fn season_updates(state: Arc<AppState>) -> Value {
    let season = season_calendar(Arc::clone(&state), false, true).await;
    if !season.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return json!({"ok": false, "items": [], "at": "",
                      "error": season.get("error").cloned().unwrap_or(json!("取不到季度表"))});
    }
    // 番名 → (星期几, bgm id)
    let mut onair: Vec<(String, String, u64)> = Vec::new();
    for d in season
        .get("days")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        let wd = d
            .get("cn")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        for it in d
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            let sid = it.get("id").and_then(Value::as_u64).unwrap_or(0);
            for key in ["name", "jp"] {
                let n = it.get(key).and_then(Value::as_str).unwrap_or("");
                if !n.is_empty() {
                    onair.push((anime::clean_name(n), wd.clone(), sid));
                }
            }
        }
    }

    // 本地有哪些番（复用动画页同一份分组结果，口径不分叉）
    let cfg = state.config();
    let payload = state.anime.list_payload(&cfg, &state.data_dir);
    let series = payload
        .get("series")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut pairs: Vec<(String, String, String, u64, Vec<u32>)> = Vec::new();
    for s in &series {
        let nm = anime::clean_name(s.get("name").and_then(Value::as_str).unwrap_or(""));
        if nm.is_empty() {
            continue;
        }
        if let Some((_, wd, sid)) = onair
            .iter()
            .find(|(k, _, _)| !k.is_empty() && (k.contains(&nm) || nm.contains(k.as_str())))
        {
            let eps: Vec<u32> = s
                .get("eps")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|e| e.get("e").and_then(Value::as_u64))
                        .filter(|v| *v > 0)
                        .map(|v| v as u32)
                        .collect()
                })
                .unwrap_or_default();
            pairs.push((
                s.get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                s.get("dir")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                wd.clone(),
                *sid,
                eps,
            ));
        }
    }

    // 命中的通常就一两部，并发拉放送日期
    let sids: Vec<u64> = pairs.iter().map(|p| p.3).filter(|s| *s > 0).collect();
    let mut set = tokio::task::JoinSet::new();
    for sid in sids {
        let st = Arc::clone(&state);
        set.spawn(async move { (sid, aired_episodes(&st, sid).await) });
    }
    let mut aired: HashMap<u64, (u32, u32)> = HashMap::new();
    while let Some(Ok((sid, v))) = set.join_next().await {
        aired.insert(sid, v);
    }
    // 有命中却一集放送数都拿不到 = 网络不通。这时候回 ok 会把"没更新"写进今天的
    // 缓存，用户一整天都看不到提示；明确报错让 daily 不写 day，下次进来重试。
    if !aired.is_empty() && aired.values().all(|(a, _)| *a == 0) {
        return json!({"ok": false, "items": [], "at": "",
                      "error": "Bangumi 连不上（放送集数取不到）"});
    }

    let mut items = Vec::new();
    for (name, dir, weekday, sid, eps) in pairs {
        let (a, total) = aired.get(&sid).copied().unwrap_or((0, 0));
        let have: HashSet<u32> = eps.into_iter().collect();
        let missing: Vec<u32> = if a > 0 {
            (1..=a).filter(|n| !have.contains(n)).collect()
        } else {
            Vec::new()
        };
        items.push(json!({
            "name": name, "dir": dir, "weekday": weekday,
            "have": have.len(), "aired": a, "total": total,
            "missing": missing,
        }));
    }
    json!({"ok": true, "items": items, "at": season.get("at").cloned().unwrap_or(json!(""))})
}

pub(super) fn read_updates(state: &AppState) -> Value {
    std::fs::read(updates_path(state))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}))
}

pub(super) fn notice_dismissed(state: &AppState) -> bool {
    state
        .config()
        .get("animeNoticeDay")
        .and_then(Value::as_str)
        .map(|d| d == clock::today())
        .unwrap_or(false)
}

/// 当天第一次调用 → 真算一次；之后当天读缓存（缺哪几集仍按现在的盘重算）。
pub(super) async fn daily_updates(state: Arc<AppState>) -> Value {
    let today = clock::today();
    let doc = read_updates(&state);
    let dismissed = notice_dismissed(&state);
    if doc.get("day").and_then(Value::as_str) == Some(today.as_str()) {
        let items = doc
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let count = items.len();
        /* 先把缓存回给页面；缺失集数在后台刷新再写回。
        以前这里 await 本地扫描，目录多 / 盘慢时追更窗口一直转。 */
        if !UPD_BUSY.swap(true, Ordering::SeqCst) {
            let st = Arc::clone(&state);
            let snap = items.clone();
            tokio::spawn(async move {
                let fresh = tokio::task::spawn_blocking(move || refresh_missing(&snap))
                    .await
                    .unwrap_or_default();
                let mut d = read_updates(&st);
                if let Some(o) = d.as_object_mut() {
                    o.insert("items".into(), Value::Array(fresh));
                }
                let _ = mh_core::atomic::atomic_json(&updates_path(&st), &d, None);
                UPD_BUSY.store(false, Ordering::SeqCst);
            });
        }
        return json!({
            "ok": true, "day": today, "fresh": false,
            "at": doc.get("at").cloned().unwrap_or(json!("")),
            "items": items, "count": count, "dismissed": dismissed,
        });
    }
    // 自动检查**不阻塞页面**：放送集数要出网，首次可能十几秒；让用户盯着空页等
    // 就是 2026-11-20 那条抱怨（「首次加载得等不少时间…认为卡住了」）。
    // 这里丢后台算，算完落盘；下次进动画页就能看到提示。
    if UPD_BUSY.swap(true, Ordering::SeqCst) {
        return json!({"ok": true, "day": today, "fresh": false, "pending": true,
                      "items": [], "count": 0, "dismissed": dismissed});
    }
    {
        let st = Arc::clone(&state);
        tokio::spawn(async move {
            compute_daily(&st).await;
            UPD_BUSY.store(false, Ordering::SeqCst);
        });
    }
    return json!({"ok": true, "day": today, "fresh": false, "pending": true,
                  "items": [], "count": 0, "dismissed": dismissed});
}

/// 真算一遍并落盘（后台线程跑，不占请求）。
pub(super) async fn compute_daily(state: &Arc<AppState>) {
    let today = clock::today();
    let res = season_updates(Arc::clone(state)).await;

    if !res.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        // 失败**不写 day**：下一次进动画页会再试，而不是一整天都当已经查过
        let d = json!({"at": "", "items": [],
                       "error": res.get("error").cloned().unwrap_or(json!("追更失败"))});
        let _ = mh_core::atomic::atomic_json(&updates_path(state), &d, None);
        return;
    }

    let snap: Vec<Value> = res
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|x| {
            x.get("missing")
                .and_then(Value::as_array)
                .map(|m| !m.is_empty())
                .unwrap_or(false)
        })
        .collect();
    let at = clock::hhmm();
    let doc = json!({"day": today, "at": at, "items": snap, "error": ""});
    let _ = mh_core::atomic::atomic_json(&updates_path(&state), &doc, None);

    // 发现缺集就提前在后台预热代理与 BT 资源索引，用户点「补缺集」时直接命中缓存。
    for it in snap.iter().take(6) {
        if let Some(n) = it.get("name").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
            crate::anime_fill::warm(Arc::clone(state), n.to_string());
        }
    }

    let _ = today;
    let _ = tokio::task::spawn_blocking(move || refresh_missing(&snap)).await;
}

pub(super) fn q1(q: &HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

/// `GET /api/anime/season`
pub async fn get_season(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    warm_covers(Arc::clone(&state));
    let allow_stale = q1(&q, "fresh") != "1";
    axum::Json(season_calendar(state, false, allow_stale).await).into_response()
}

/// `GET /api/anime/shelf`
pub async fn get_shelf(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    warm_covers(Arc::clone(&state));
    let allow_stale = q1(&q, "fresh") != "1";
    axum::Json(shelf(state, false, allow_stale).await).into_response()
}

/// `GET /api/anime/updates` —— `?fresh=1` 真心算一遍，不带就当天缓存。
pub async fn get_updates(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if q1(&q, "fresh") == "1" {
        return axum::Json(season_updates(state).await).into_response();
    }
    axum::Json(daily_updates(state).await).into_response()
}

/// `POST /api/anime/updates/dismiss` —— 今天的提示不再冒出来。
pub async fn post_updates_dismiss(State(state): State<Arc<AppState>>) -> Response {
    let day = clock::today();
    let mut patch = Map::new();
    patch.insert("animeNoticeDay".into(), json!(day));
    state.store.save_config(&patch);
    axum::Json(json!({"ok": true, "day": day})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-disc-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn state_at(data: &std::path::Path) -> Arc<AppState> {
        std::fs::write(data.join("config.json"), br#"{"mangaRoot":"D:/lib"}"#).unwrap();
        AppState::with_cloud(
            PathBuf::from("web"),
            data.to_path_buf(),
            Arc::new(NullHost),
            Hub::real(),
        )
    }

    #[test]
    fn calendar_payload_maps_to_frontend_shape() {
        let raw = json!([{
            "weekday": {"en": "Mon", "cn": "星期一", "ja": "月耀日", "id": 1},
            "items": [
                {"id": 1, "name": "日本語名", "name_cn": "中文名", "url": "https://bgm.tv/subject/1",
                 "images": {"large": "L.jpg", "common": "C.jpg"}, "rating": {"score": 8.2}},
                {"id": 2, "name": "无中文名", "images": {"common": "C2.jpg"},
                 "rating": {"score": 0}}
            ]
        }]);
        let doc = season_doc(&raw);
        assert_eq!(doc["ok"], true);
        let d0 = &doc["days"][0];
        assert_eq!(d0["cn"], "星期一");
        assert_eq!(d0["items"][0]["name"], "中文名");
        assert_eq!(d0["items"][0]["jp"], "日本語名");
        assert_eq!(d0["items"][0]["cover"], "L.jpg", "优先 large");
        assert_eq!(d0["items"][0]["score"], 8.2);
        assert_eq!(d0["items"][1]["name"], "无中文名", "没中文名回原名");
        assert_eq!(d0["items"][1]["cover"], "C2.jpg");
        // url 缺失时按 id 拼
        assert_eq!(d0["items"][1]["url"], "https://bgm.tv/subject/2");
    }

    #[test]
    fn quarters_group_by_season_not_by_list_order() {
        let items = vec![
            json!({"date": "2026-04-03", "name": "四月"}),
            json!({"date": "2026-01-10", "name": "一月"}),
            json!({"date": "2025-10-01", "name": "十月"}),
            json!({"date": "", "name": "未定"}),
            json!({"date": "2026-06-20", "name": "四月二"}),
        ];
        let q = quarters_of(&items);
        let labels: Vec<&str> = q.iter().map(|x| x["label"].as_str().unwrap()).collect();
        assert_eq!(
            labels,
            vec![
                "2026 年 4 月番",
                "2026 年 1 月番",
                "2025 年 10 月番",
                "日期未定"
            ]
        );
        // 组内保持原顺序
        assert_eq!(q[0]["items"][0]["name"], "四月");
        assert_eq!(q[0]["items"][1]["name"], "四月二");

        let y = years_of(&items);
        let yl: Vec<&str> = y.iter().map(|x| x["label"].as_str().unwrap()).collect();
        assert_eq!(yl, vec!["2026 年", "2025 年", "年份未定"]);
    }

    #[test]
    fn fresh_and_stale_caches_are_told_apart() {
        let data = tmp("cachedoc");
        let st = state_at(&data);

        // 新鲜：直接可用，`ts` 不外泄
        let fresh = json!({"ok": true, "at": "11-23 00:00", "ts": now(),
                           "days": [{"cn": "星期一", "items": [{"id": 1}]}]});
        std::fs::write(
            data.join("anime_season.json"),
            serde_json::to_vec(&fresh).unwrap(),
        )
        .unwrap();
        let (f, b) = season_from_disk(&st);
        assert!(f.is_some() && b.is_none());
        assert!(f.unwrap().get("ts").is_none(), "ts 不该给前端");

        // 过期：当兜底用（stale），不能当新鲜
        let old = json!({"ok": true, "at": "11-20 00:00", "ts": now() - SEASON_TTL - 10.0,
                         "days": [{"cn": "星期一", "items": [{"id": 1}]}]});
        std::fs::write(
            data.join("anime_season.json"),
            serde_json::to_vec(&old).unwrap(),
        )
        .unwrap();
        let (f, b) = season_from_disk(&st);
        assert!(f.is_none() && b.is_some());

        // 空 days 不算缓存（断网时写下的空表不能被当成"已经取过"）
        let empty = json!({"ok": true, "ts": now(), "days": []});
        std::fs::write(
            data.join("anime_season.json"),
            serde_json::to_vec(&empty).unwrap(),
        )
        .unwrap();
        let (f, b) = season_from_disk(&st);
        assert!(f.is_none() && b.is_none());

        // 榜单同理：三项全空 → 不算缓存
        let empty_shelf = json!({"ok": true, "ts": now(),
                                 "groups": {"top": {"items": []}, "classic": {"items": []},
                                            "recommend": {"items": []}}});
        std::fs::write(
            data.join("anime_shelf.json"),
            serde_json::to_vec(&empty_shelf).unwrap(),
        )
        .unwrap();
        let (f, b) = shelf_from_disk(&st);
        assert!(f.is_none() && b.is_none());

        // 只剩推荐、没有排行 → 半空，不算有效
        let half = json!({"ok": true, "ts": now(),
                          "groups": {"top": {"items": []}, "classic": {"items": []},
                                     "recommend": {"items": [{"id": 1}]}}});
        std::fs::write(
            data.join("anime_shelf.json"),
            serde_json::to_vec(&half).unwrap(),
        )
        .unwrap();
        let (f, b) = shelf_from_disk(&st);
        assert!(f.is_none() && b.is_none());

        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn gap_is_recomputed_from_disk_not_from_snapshot() {
        let root = tmp("gap");
        let book = root.join("某番");
        std::fs::create_dir_all(book.join("Season 01")).unwrap();
        for f in [
            "某番 - S01E01.mp4",
            "某番 - S01E02.mkv",
            "某番 - S01E04.mp4",
        ] {
            std::fs::write(book.join("Season 01").join(f), b"x").unwrap();
        }
        let items = vec![
            json!({"name": "某番", "dir": book.to_string_lossy(), "aired": 5, "have": 1}),
            json!({"name": "已删掉的番", "dir": root.join("不存在").to_string_lossy(),
                   "aired": 3, "have": 3}),
            json!({"name": "已齐", "dir": book.to_string_lossy(), "aired": 2, "have": 2}),
        ];
        let out = refresh_missing(&items);
        assert_eq!(out.len(), 1, "已删的整条丢掉、已齐的不报：{out:?}");
        assert_eq!(out[0]["name"], "某番");
        assert_eq!(out[0]["missing"], json!([3, 5]));
        assert_eq!(out[0]["have"], 3);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_shelf_prefers_current_recipe_prebaked_over_old_disk_cache() {
        let old_disk = json!({"ok": true, "at": "old", "groups": {"top": {"items": [1]}}});
        let prebaked = json!({"ok": true, "recipe": SHELF_RECIPE, "at": "pre", "groups": {"top": {"items": [1, 2]}}});
        let got = pick_stale_shelf(Some(old_disk.clone()), Some(prebaked.clone())).unwrap();
        assert_eq!(got["at"], "pre", "旧口径磁盘缓存不应盖过新口径预烘数据");

        let new_disk = json!({"ok": true, "recipe": SHELF_RECIPE, "at": "disk-v2"});
        let got2 = pick_stale_shelf(Some(new_disk), Some(prebaked)).unwrap();
        assert_eq!(got2["at"], "disk-v2", "同口径过期磁盘缓存优先于构建期预烘");

        let got3 = pick_stale_shelf(Some(old_disk), None).unwrap();
        assert_eq!(got3["at"], "old", "无预烘时仍退回旧磁盘缓存");

        let previous_recipe = json!({"ok": true, "recipe": SHELF_RECIPE - 1, "at": "static"});
        let got4 = pick_stale_shelf(None, Some(previous_recipe)).unwrap();
        assert_eq!(got4["at"], "static", "旧口径随包榜单也应立即展示，后台再升级");
    }

    #[tokio::test]
    async fn old_recipe_prebaked_shelf_does_not_wait_for_network() {
        let data = tmp("prebaked-immediate");
        let web = data.join("web");
        let st = AppState::with_home(
            web.clone(),
            data.clone(),
            Arc::new(NullHost),
            Hub::real(),
            data.join("online"),
        );
        let baked = web.join("prebaked");
        std::fs::create_dir_all(&baked).unwrap();
        std::fs::write(
            baked.join("bgm-shelf.json"),
            serde_json::to_vec(&json!({
                "ok": true, "recipe": SHELF_RECIPE - 1, "at": "static",
                "groups": {"top": {"items": [{"id": 1}]}}
            })).unwrap(),
        ).unwrap();
        let doc = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            shelf(Arc::clone(&st), false, true),
        ).await.expect("随包榜单必须先返回，实时刷新不能阻塞请求");
        assert_eq!(doc["at"], "static");
        assert_eq!(doc["stale"], true);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn tag_memory_cache_is_bounded_to_newest_entries() {
        let mut g: HashMap<String, (f64, Value)> = HashMap::new();
        tag_cache_put(&mut g, "new".into(), 1000.0, json!({"x": 1}));
        tag_cache_put(&mut g, "old".into(), 1.0, json!({"x": 2}));
        for i in 0..(TAG_MEM_MAX + 15) {
            tag_cache_put(&mut g, format!("t#{i}"), 2000.0 + i as f64, json!({"i": i}));
        }
        assert_eq!(g.len(), TAG_MEM_MAX);
        assert!(!g.contains_key("old"));
        assert!(!g.contains_key("new"));
        assert!(!g.contains_key("t#0"));
        assert!(g.contains_key(&format!("t#{}", TAG_MEM_MAX + 14)));
    }

    #[test]
    fn bgm_api_prefers_mirror_then_origin() {
        let u = "https://api.bgm.tv/search/subject/x?type=2";
        let m = "https://bgmapi.anibt.net/search/subject/x?type=2";
        assert_eq!(bgm_url_order(u), vec![m.to_string(), u.to_string()]);
        // 非 Bangumi 域名不改写
        assert_eq!(
            bgm_url_order("https://example.com/x"),
            vec!["https://example.com/x".to_string()]
        );
    }

    #[tokio::test]
    async fn dismiss_writes_today_into_config() {
        use tower::ServiceExt;
        let data = tmp("dismiss");
        let st = state_at(&data);
        let resp = crate::app(Arc::clone(&st))
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/anime/updates/dismiss")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let got = st.config();
        assert_eq!(
            got.get("animeNoticeDay").and_then(Value::as_str),
            Some(clock::today().as_str())
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 预烤封面在本地缺图（安装包不带 covers/）时必须回落到 cover_remote，
    /// 否则前端拿到 `/prebaked/covers/...` 全是 404，首屏三榜 / 标签页封面空白。
    #[test]
    fn prebaked_covers_fall_back_to_remote_when_local_missing() {
        let mut doc = json!({
            "ok": true,
            "days": [{ "items": [
                { "id": 1, "cover": "/prebaked/covers/a.jpg", "cover_remote": "https://lain.bgm.tv/pic/cover/l/aa/a.jpg" },
                { "id": 2, "cover": "/prebaked/covers/b.jpg" }
            ]}],
            "groups": { "recommend": { "items": [
                { "id": 3, "cover": "/prebaked/covers/c.jpg", "cover_remote": "https://bgmimg.anibt.net/pic/cover/l/c.jpg" }
            ]}},
            "items": [
                { "id": 4, "cover": "/prebaked/covers/d.jpg", "cover_remote": "https://bgmimg.anibt.net/pic/cover/l/d.jpg" },
                { "id": 5, "cover": "https://lain.bgm.tv/pic/cover/l/e.jpg", "cover_remote": "https://x/y.jpg" }
            ]
        });
        let n = use_remote_prebaked_covers(&mut doc);
        assert_eq!(n, 3, "只有带 cover_remote 的本地路径才改写");
        assert_eq!(doc["days"][0]["items"][0]["cover"], "https://lain.bgm.tv/pic/cover/l/aa/a.jpg");
        assert_eq!(doc["days"][0]["items"][1]["cover"], "/prebaked/covers/b.jpg");
        assert_eq!(doc["groups"]["recommend"]["items"][0]["cover"], "https://bgmimg.anibt.net/pic/cover/l/c.jpg");
        assert_eq!(doc["items"][0]["cover"], "https://bgmimg.anibt.net/pic/cover/l/d.jpg");
        assert_eq!(doc["items"][1]["cover"], "https://lain.bgm.tv/pic/cover/l/e.jpg", "本来就是远程的不动");
        // 幂等：再跑一次不再改写
        assert_eq!(use_remote_prebaked_covers(&mut doc), 0);
    }
}

