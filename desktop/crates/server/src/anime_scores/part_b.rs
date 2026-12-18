use super::*;

impl ScoreService {
    /// 一部：定条目号 → 取条目 → 分数 + 标签 + 封面 + 简介/年份/类型。失败返回 `None`。
    pub(super) async fn fetch_one(
        &self,
        state: &Arc<AppState>,
        name: &str,
        dir: &str,
    ) -> Option<BgmMeta> {
        if now() < *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) {
            return None;
        }
        let _one = self.net.lock().await;
        let sid = self.sid_for(state, name, dir).await?;
        let url = format!("https://api.bgm.tv/v0/subjects/{sid}");
        let doc = match bgm_json_pub(state, &url, 12).await {
            Ok(v) => v,
            Err(e) => {
                *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) = now() + DOWN_SECS;
                tracing::warn!(name, error = %e, "Bangumi 取评分失败：静默 120 秒");
                return None;
            }
        };
        let score = doc
            .get("rating")
            .and_then(|r| r.get("score"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        /* 标签和分数同一次请求：`/v0/subjects/{sid}` 本来就带 tags，不多打一枪。 */
        let tags: Vec<Value> = doc
            .get("tags")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|t| {
                        let name = t.get("name").and_then(Value::as_str)?.trim();
                        if name.is_empty() {
                            return None;
                        }
                        Some(json!({
                            "name": name,
                            "count": t.get("count").and_then(Value::as_u64).unwrap_or(0),
                        }))
                    })
                    .take(20)
                    .collect()
            })
            .unwrap_or_default();
        let cover = doc
            .pointer("/images/large")
            .or_else(|| doc.pointer("/images/common"))
            .or_else(|| doc.pointer("/images/medium"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let desc = doc
            .get("summary")
            .and_then(Value::as_str)
            .map(|s| trim_chars(s, 220))
            .unwrap_or_default();
        let premiere = doc
            .get("date")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let year = if premiere.len() >= 4 && premiere.as_bytes()[..4].iter().all(|b| b.is_ascii_digit()) {
            premiere[..4].to_string()
        } else {
            String::new()
        };
        let kind = doc
            .get("platform")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let subj_eps = doc.get("eps").and_then(Value::as_u64).unwrap_or(0) as u32;
        let broadcast_end = extract_broadcast_end(&doc);
        let (bgm_eps, bgm_aired, bgm_finished) = self
            .fetch_main_eps_status(state, sid, subj_eps, &premiere, &kind, &broadcast_end)
            .await;
        if score > 0.0 {
            tracing::info!(
                name,
                sid,
                score,
                tags = tags.len(),
                bgm_eps,
                bgm_aired,
                bgm_finished,
                "BGM 评分"
            );
        }
        Some(BgmMeta {
            sid,
            score,
            tags,
            cover,
            desc,
            year,
            kind,
            bgm_eps,
            bgm_aired,
            bgm_finished,
        })
    }
    /// 查 Bangumi `type=0`（仅正片）分集表，计算正片总集数、已播数与完结态。
    pub(super) async fn fetch_main_eps_status(
        &self,
        state: &Arc<AppState>,
        sid: u64,
        subj_eps: u32,
        premiere: &str,
        platform: &str,
        broadcast_end: &str,
    ) -> (u32, u32, bool) {
        let url = format!("https://api.bgm.tv/v0/episodes?subject_id={sid}&type=0&limit=100&offset=0");
        let mut ep_total = 0u32;
        let mut ep_dates: Vec<String> = Vec::new();
        if let Ok(doc) = bgm_json_pub(state, &url, 10).await {
            let arr = doc
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            ep_total = doc
                .get("total")
                .and_then(Value::as_u64)
                .map(|n| n as u32)
                .filter(|&n| n > 0)
                .unwrap_or(arr.len() as u32);
            let tail = if ep_total > 100 {
                let offset = ep_total.saturating_sub(100);
                let tail_url = format!(
                    "https://api.bgm.tv/v0/episodes?subject_id={sid}&type=0&limit=100&offset={offset}"
                );
                bgm_json_pub(state, &tail_url, 10)
                    .await
                    .ok()
                    .and_then(|d| d.get("data").and_then(Value::as_array).cloned())
                    .unwrap_or(arr)
            } else {
                arr
            };
            ep_dates = tail
                .iter()
                .map(|e| {
                    e.get("airdate")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string()
                })
                .collect();
        }
        let today = crate::anime_aired::today();
        eval_bgm_main_status(
            subj_eps,
            premiere,
            platform,
            broadcast_end,
            ep_total,
            &ep_dates,
            &today,
        )
    }
    /// 条目号：`[bgm-N]` → 映射 root → 搜索按季挑。
    pub(super) async fn sid_for(&self, state: &Arc<AppState>, name: &str, dir: &str) -> Option<u64> {
        if let Some(sid) = bgm_sid_of(dir) {
            return Some(sid);
        }
        if let Some(sid) = mapped_root(state, name) {
            return Some(sid);
        }
        let want = season_no(name);
        for cand in series_variants(name) {
            let url = format!(
                "https://api.bgm.tv/search/subject/{}?type=2&responseGroup=small&max_results=5",
                url_encode(&cand)
            );
            let doc = match bgm_json_pub(state, &url, 12).await {
                Ok(v) => v,
                Err(e) => {
                    *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) =
                        now() + DOWN_SECS;
                    tracing::warn!(name, cand, error = %e, "Bangumi 搜条目失败：静默 120 秒");
                    return None;
                }
            };
            let list = doc
                .get("list")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if let Some(id) = pick_by_season(&list, want)
                .and_then(|it| it.get("id"))
                .and_then(Value::as_u64)
            {
                return Some(id);
            }
        }
        None
    }
}

/// `anime_bgm_series.json` 里按番名记下的 `root`（旧版挑过的那条条目号）。
pub(super) fn mapped_root(state: &AppState, name: &str) -> Option<u64> {
    let raw = std::fs::read(state.data_dir.join("anime_bgm_series.json")).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let key = format!("q:{}", mh_core::anime::name_key(name));
    doc.get(&key)
        .and_then(|row| row.get("root"))
        .and_then(Value::as_u64)
        .filter(|v| *v > 0)
}

pub(super) fn url_encode(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_ignores_bgm_tag_and_case() {
        assert_eq!(key_of("进击的巨人"), key_of("进击的巨人 [bgm-55770]"));
        assert_eq!(key_of("Steins;Gate"), key_of("steins;gate"));
    }

    #[test]
    fn state_shape_matches_frontend() {
        let s = ScoreService::new();
        let v = s.state_json();
        for k in ["busy", "pending", "done", "miss"] {
            assert!(v.get(k).is_some(), "缺 {k}");
        }
    }

    /// 没数据目录也不许 panic（首启 / data 被清空时就是这条路）。
    #[test]
    fn attach_without_file_is_noop() {
        let s = ScoreService::new();
        let mut series = vec![json!({"name": "无职转生", "online": false})];
        s.attach(Path::new("Z:\\不存在的目录"), &mut series);
        /* 读不到缓存就**不写** score 字段：列表里那格保持默认 0，
           别让前端把"没查过"和"查过 0 分"当成两回事。 */
        assert!(series[0].get("score").is_none());
    }

    #[test]
    fn eval_bgm_main_status_distinguishes_airing_finished_and_movies() {
        // 连载中：12 集正片已播 8 集，后 4 集未到放送日 -> 未完结
        let airing: Vec<String> = (1..=12)
            .map(|i| if i <= 8 { format!("2026-10-{i:02}") } else { format!("2026-12-{:02}", i + 10) })
            .collect();
        assert_eq!(
            eval_bgm_main_status(12, "2026-10-01", "TV", "", 12, &airing, "2026-12-14"),
            (12, 8, false)
        );

        // 总集数未标但 3 天前刚更新 -> 仍在连载
        let tba_airing = vec!["2026-11-20".into(), "2026-12-11".into()];
        assert_eq!(
            eval_bgm_main_status(0, "2026-10-01", "TV", "", 2, &tba_airing, "2026-12-14"),
            (2, 2, false)
        );

        // 已完结 TV 番：12 集正片均已放送 -> 已完结
        let done_tv: Vec<String> = (1..=12).map(|i| format!("2024-07-{i:02}")).collect();
        assert_eq!(
            eval_bgm_main_status(12, "2024-07-01", "TV", "", 12, &done_tv, "2026-12-14"),
            (12, 12, true)
        );

        // 已上映剧场版：正片按 1 集计且已完结
        assert_eq!(
            eval_bgm_main_status(1, "2025-09-19", "剧场版", "", 0, &[], "2026-12-14"),
            (1, 1, true)
        );

        // 未上映剧场版 -> 未完结
        assert_eq!(
            eval_bgm_main_status(1, "2027-01-10", "剧场版", "", 0, &[], "2026-12-14"),
            (1, 0, false)
        );

        // 老番缺单集日期但首播距今超过一年且无未来集 -> 已完结
        let old_eps = vec!["2005-10-05".into(), "".into(), "2005-12-28".into()];
        assert_eq!(
            eval_bgm_main_status(13, "2005-10-05", "TV", "", 13, &old_eps, "2026-12-14"),
            (13, 13, true)
        );
    }
}

