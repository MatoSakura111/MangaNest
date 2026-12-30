use super::*;

impl ScoreService {
    /// 一部：定条目号 → 取条目 → 分数 + 标签 + 封面 + 简介/年份/类型。
    pub(super) async fn fetch_one(
        &self,
        state: &Arc<AppState>,
        name: &str,
        dir: &str,
    ) -> FetchOutcome {
        if now() < *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) {
            return FetchOutcome::NetworkFail;
        }
        let _one = self.net.lock().await;
        let sid = match self.sid_for(state, name, dir).await {
            Some(s) => s,
            None => {
                return if now() < *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) {
                    FetchOutcome::NetworkFail
                } else {
                    FetchOutcome::NotFound
                };
            }
        };
        self.fetch_subject_doc(state, sid).await
    }

    /// 按已知 Bangumi id 直接抓详情（不重新搜名字），供 `subject_by_sid` 复用同一套解析。
    pub(super) async fn fetch_by_sid(&self, state: &Arc<AppState>, sid: u64) -> FetchOutcome {
        if now() < *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) {
            return FetchOutcome::NetworkFail;
        }
        let _one = self.net.lock().await;
        self.fetch_subject_doc(state, sid).await
    }

    /// 抓 `/v0/subjects/{sid}` 组装 BgmMeta（调用方已持 `net` 锁，保证出网串行）。
    async fn fetch_subject_doc(&self, state: &Arc<AppState>, sid: u64) -> FetchOutcome {
        let url = format!("https://api.bgm.tv/v0/subjects/{sid}");
        let doc = match bgm_json_pub(state, &url, 12).await {
            Ok(v) => v,
            Err(e) => {
                *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) = now() + DOWN_SECS;
                tracing::warn!(sid, error = %e, "Bangumi 取评分失败：静默 120 秒");
                return FetchOutcome::NetworkFail;
            }
        };
        let score = doc.get("rating").and_then(|r| r.get("score")).and_then(Value::as_f64).unwrap_or(0.0);
        let tags: Vec<Value> = doc.get("tags").and_then(Value::as_array).map(|a| {
            a.iter().filter_map(|t| {
                let name = t.get("name").and_then(Value::as_str)?.trim();
                if name.is_empty() { return None; }
                Some(json!({
                    "name": name,
                    "count": t.get("count").and_then(Value::as_u64).unwrap_or(0),
                }))
            }).take(20).collect()
        }).unwrap_or_default();
        let cover = doc.pointer("/images/large").or_else(|| doc.pointer("/images/common"))
            .or_else(|| doc.pointer("/images/medium")).and_then(Value::as_str).unwrap_or("").to_string();
        let desc = doc.get("summary").and_then(Value::as_str).map(|s| trim_chars(s, 220)).unwrap_or_default();
        let premiere = doc.get("date").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let year = if premiere.len() >= 4 && premiere.as_bytes()[..4].iter().all(|b| b.is_ascii_digit()) {
            premiere[..4].to_string()
        } else { String::new() };
        let kind = doc.get("platform").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let subj_eps = doc.get("eps").and_then(Value::as_u64).unwrap_or(0) as u32;
        let broadcast_end = extract_broadcast_end(&doc);
        let (bgm_eps, bgm_aired, bgm_finished) = self
            .fetch_main_eps_status(state, sid, subj_eps, &premiere, &kind, &broadcast_end).await;
        if score > 0.0 {
            tracing::info!(sid, score, tags = tags.len(), bgm_eps, bgm_aired, bgm_finished, "BGM 评分");
        }
        FetchOutcome::Found(BgmMeta { sid, score, tags, cover, desc, year, kind, bgm_eps, bgm_aired, bgm_finished })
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
    /// 条目号：手填 manual > `[bgm-N]` > 旧映射 root > 搜索按季精确挑。
    pub(super) async fn sid_for(&self, state: &Arc<AppState>, name: &str, dir: &str) -> Option<u64> {
        if let Some(sid) = manual_sid(&state.data_dir, name, dir) {
            return Some(sid);
        }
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
            if let Some(id) = pick_by_season_q(&list, want, &cand)
                .and_then(|it| it.get("id"))
                .and_then(Value::as_u64)
            {
                return Some(id);
            }
        }
        None
    }

    /// 供 `anime_aired` 无 sid 名称解析兜底：直接复用 [`ScoreService::sid_for`] 的
    /// manual > `[bgm-N]` > 旧映射 root > Bangumi 关键词搜索整套逻辑（不改其内部超时/优先级）。
    /// 调用方负责在外层用 `tokio::time::timeout` 限时，防首次冷查过久拖慢请求。
    pub(crate) async fn sid_for_lookup(&self, state: &Arc<AppState>, name: &str) -> Option<u64> {
        self.sid_for(state, name, "").await
    }

    /// 供后台预热判断：该 sid 的 subject 元数据是否已在缓存里新鲜。
    /// 新鲜时 [`ScoreService::subject`] 会 1ms 内存返回、不出网；据此决定是否需要额外节流。
    pub(crate) fn subject_sid_fresh(&self, data_dir: &Path, sid: u64) -> bool {
        self.fresh_row_by_sid(data_dir, sid, now()).is_some()
    }

    /// META-03：bind/unbind 后清掉该番名的派生评分缓存（内存 + `anime_scores.json`）。
    pub fn purge_cached(&self, data_dir: &Path, name: &str) -> bool {
        let nk = mh_core::anime::name_key(name);
        if nk.is_empty() {
            return false;
        }
        // snapshot 先把磁盘读进内存缓存；读失败/损坏时不缓存空表（沿用 part_a 语义）。
        let _ = self.ensure_loaded(data_dir);
        let mut g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let Some(map) = g.as_mut() else {
            return false;
        };
        let q_exact = format!("q:{nk}");
        let q_prefix = format!("q:{nk}|");
        map.retain(|k, row| {
            if k == &q_exact || k.starts_with(&q_prefix) {
                return false;
            }
            row.get("name_key").and_then(Value::as_str) != Some(nk.as_str())
        });
        *self.sid_index.lock().unwrap_or_else(|e| e.into_inner()) = rebuild_sid_index(map);
        let obj: Map<String, Value> = map.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let path = data_dir.join(SCORE_FILE);
        match mh_core::atomic::atomic_json(&path, &Value::Object(obj), Some(1)) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("anime_scores: bind/unbind 清理 {} 失败：{e}", path.display());
                false
            }
        }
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

/// META-03：给其它模块读 manual 绑定 sid 的公开薄包装（part_a 的读取函数是 `pub(super)`）。
pub fn manual_sid_of(data_dir: &Path, name: &str, dir: &str) -> Option<u64> {
    manual_sid(data_dir, name, dir)
}

/// 解析请求体里的 `sid`/`bgmSid`：数字或数字字符串，必须 > 0。
pub fn parse_bind_sid(v: &Value) -> Option<u64> {
    let n = match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    };
    n.filter(|&x| x > 0)
}

fn bind_lookup_keys(name: &str, dir: &str) -> Vec<String> {
    manual_lookup_keys(name, dir)
}

fn bind_write_keys(name: &str, dir: &str) -> Vec<String> {
    let mut keys = Vec::new();
    let nk = manual_name_key(name);
    if !nk.is_empty() {
        keys.push(nk);
    }
    let d = dir.trim();
    if !d.is_empty() {
        keys.push(d.to_string());
    }
    keys
}

/// 读取绑定文件；兼容旧的顶层平铺格式，统一迁入 `{version, items}`。
/// 文件损坏返回 `Err`（不拿空表覆盖旧字节）。
fn load_bind_doc(path: &Path) -> Result<Value, String> {
    match std::fs::read(path) {
        Ok(raw) => {
            let mut doc: Value = serde_json::from_slice(&raw)
                .map_err(|e| format!("anime_bind.json 解析失败：{e}"))?;
            let obj = doc
                .as_object_mut()
                .ok_or_else(|| "anime_bind.json 不是 JSON 对象".to_string())?;
            if !obj.get("items").map(Value::is_object).unwrap_or(false) {
                let old = std::mem::take(obj);
                let mut items = Map::new();
                for (k, v) in old {
                    if k != "version" && k != "items" {
                        items.insert(k, v);
                    }
                }
                obj.insert("items".into(), Value::Object(items));
            }
            if !obj.contains_key("version") {
                obj.insert("version".into(), json!(1));
            }
            Ok(doc)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok(json!({"version": 1, "items": {}}))
        }
        Err(e) => Err(format!("读 anime_bind.json 失败：{e}")),
    }
}

fn write_bind_doc(path: &Path, doc: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(doc)
        .map_err(|e| format!("序列化 anime_bind.json 失败：{e}"))?;
    mh_core::atomic::atomic_bytes(path, &bytes)
        .map_err(|e| format!("写 anime_bind.json 失败：{e}"))
}

/// 纯逻辑：把 manual 绑定写进已加载的 `anime_bind.json` 文档。
fn apply_bind_doc(doc: &mut Value, name: &str, dir: &str, sid: u64, at: f64) -> Result<(), String> {
    if sid == 0 {
        return Err("bgmSid 必须是正整数".into());
    }
    let keys = bind_write_keys(name, dir);
    if keys.is_empty() {
        return Err("缺少番名或目录".into());
    }
    let items = doc
        .get_mut("items")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| "anime_bind.json 结构异常".to_string())?;
    let row = json!({"sid": sid, "source": "manual", "at": at});
    for k in keys {
        items.insert(k, row.clone());
    }
    Ok(())
}

/// 纯逻辑：仅移除匹配键上的 manual 行（保留其它来源的行），返回移除条数。
fn apply_unbind_doc(doc: &mut Value, name: &str, dir: &str) -> usize {
    let keys = bind_lookup_keys(name, dir);
    let Some(items) = doc.get_mut("items").and_then(Value::as_object_mut) else {
        return 0;
    };
    let mut removed = 0usize;
    for k in keys {
        let is_manual = items
            .get(&k)
            .and_then(|r| r.get("source"))
            .and_then(Value::as_str)
            == Some("manual");
        if is_manual && items.remove(&k).is_some() {
            removed += 1;
        }
    }
    removed
}

/// 清掉旧版 `anime_bgm_series.json` 里该番名的 `root` 死绑定，避免解绑后又落回旧映射。
fn clear_legacy_root(data_dir: &Path, name: &str) -> Result<(), String> {
    let nk = mh_core::anime::name_key(name);
    if nk.is_empty() {
        return Ok(());
    }
    let path = data_dir.join("anime_bgm_series.json");
    let raw = match std::fs::read(&path) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("读 anime_bgm_series.json 失败：{e}")),
    };
    let mut doc: Value = serde_json::from_slice(&raw)
        .map_err(|e| format!("解析 anime_bgm_series.json 失败：{e}"))?;
    let key = format!("q:{nk}");
    let mut changed = false;
    if let Some(row) = doc.get_mut(&key).and_then(Value::as_object_mut) {
        if row.remove("root").is_some() {
            changed = true;
        }
    }
    if changed {
        mh_core::atomic::atomic_json(&path, &doc, Some(1))
            .map_err(|e| format!("写 anime_bgm_series.json 失败：{e}"))?;
    }
    Ok(())
}

fn after_bind_change(state: &AppState, name: &str) {
    if let Err(e) = clear_legacy_root(&state.data_dir, name) {
        tracing::warn!(name, error = %e, "清理旧 Bangumi 映射失败");
    }
    state.scores.purge_cached(&state.data_dir, name);
    state.covers.invalidate_all(state);
}

/// `POST /api/anime/bind`：手动绑定 Bangumi sid（原子写盘成功后才清派生缓存）。
pub fn bind_manual(state: &AppState, name: &str, dir: &str, sid: u64) -> Result<Value, String> {
    let name = name.trim();
    let dir = dir.trim();
    let path = state.data_dir.join("anime_bind.json");
    let mut doc = load_bind_doc(&path)?;
    apply_bind_doc(&mut doc, name, dir, sid, now())?;
    write_bind_doc(&path, &doc)?;
    after_bind_change(state, name);
    Ok(json!({"ok": true, "name": name, "dir": dir, "sid": sid, "source": "manual"}))
}

/// `POST /api/anime/unbind`：解除 manual 绑定并清派生缓存，回到自动匹配。
pub fn unbind_manual(state: &AppState, name: &str, dir: &str) -> Result<Value, String> {
    let name = name.trim();
    let dir = dir.trim();
    let path = state.data_dir.join("anime_bind.json");
    let mut doc = load_bind_doc(&path)?;
    let removed = apply_unbind_doc(&mut doc, name, dir);
    if removed > 0 {
        write_bind_doc(&path, &doc)?;
    }
    after_bind_change(state, name);
    Ok(json!({"ok": true, "name": name, "dir": dir, "removed": removed}))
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
        assert_eq!(key_of("进击的巨人", ""), key_of("进击的巨人 [bgm-55770]", ""));
        assert_eq!(key_of("Steins;Gate", ""), key_of("steins;gate", ""));
        assert_ne!(key_of("某番 第一季", ""), key_of("某番 第六季", ""));
        assert_eq!(key_of("某番", "D:/a/[bgm-55770]"), "sid:55770");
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

    #[test]
    fn parse_bind_sid_rejects_non_positive_and_non_numeric() {
        assert_eq!(parse_bind_sid(&json!(42)), Some(42));
        assert_eq!(parse_bind_sid(&json!(" 42 ")), Some(42));
        assert_eq!(parse_bind_sid(&json!(0)), None);
        assert_eq!(parse_bind_sid(&json!("0")), None);
        assert_eq!(parse_bind_sid(&json!(-3)), None);
        assert_eq!(parse_bind_sid(&json!("-3")), None);
        assert_eq!(parse_bind_sid(&json!("abc")), None);
        assert_eq!(parse_bind_sid(&json!(null)), None);
    }

    #[test]
    fn manual_bind_and_unbind_roundtrip_clears_manual_rows() {
        let d = std::env::temp_dir().join(format!("mh-bind-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let path = d.join("anime_bind.json");
        let mut doc = load_bind_doc(&path).unwrap();
        apply_bind_doc(&mut doc, "某番", "D:/a/[bgm-1]", 123, 99.0).unwrap();
        write_bind_doc(&path, &doc).unwrap();
        assert_eq!(manual_sid(&d, "某番", "D:/a/[bgm-1]"), Some(123));
        assert_eq!(manual_sid(&d, "某番", ""), Some(123));
        assert_eq!(manual_sid_of(&d, "某番 第三季", ""), Some(123));
        assert_eq!(manual_sid(&d, "别的番", ""), None);
        assert!(is_manual_locked(&d, "某番", ""));

        let mut doc2 = load_bind_doc(&path).unwrap();
        let removed = apply_unbind_doc(&mut doc2, "某番", "D:/a/[bgm-1]");
        assert!(removed >= 1);
        write_bind_doc(&path, &doc2).unwrap();
        assert_eq!(manual_sid(&d, "某番", "D:/a/[bgm-1]"), None);
        assert_eq!(manual_sid(&d, "某番", ""), None);
        assert!(!is_manual_locked(&d, "某番", ""));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn invalid_bind_doc_or_path_returns_err_without_panic() {
        let d = std::env::temp_dir().join(format!("mh-bind-bad-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join("anime_bind.json");
        std::fs::write(&p, b"{bad json").unwrap();
        assert!(load_bind_doc(&p).is_err(), "损坏文件不能默默当空表");
        let dir_path = d.join("as-dir");
        std::fs::create_dir_all(&dir_path).unwrap();
        assert!(write_bind_doc(&dir_path, &json!({"items": {}})).is_err());
        let mut doc = json!({"version": 1, "items": {}});
        assert!(apply_bind_doc(&mut doc, "某番", "", 0, 1.0).is_err());
        assert!(apply_bind_doc(&mut doc, "", "", 5, 1.0).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}

