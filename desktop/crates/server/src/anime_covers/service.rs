use super::*;

fn nonempty_file(p: &Path) -> bool {
    std::fs::metadata(p)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

impl CoverService {
    pub fn new() -> Self {
        Self {
            warm: Mutex::new(WarmState::default()),
            pool_warm: Mutex::new(PoolWarmState::default()),
            down_until: Mutex::new(0.0),
            search: Mutex::new(HashMap::new()),
            net: Mutex::new(NetState::default()),
            sem: tokio::sync::Semaphore::new(PIC_CONCURRENCY),
            hot: Mutex::new(HashMap::new()),
            inflight: Mutex::new(HashMap::new()),
        }
    }
    fn search_lock(&self, name: &str) -> Arc<tokio::sync::Mutex<()>> {
        let key = super::bgm::query_sig(name);
        let mut map = self.search.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() > 256 {
            map.retain(|_, v| Arc::strong_count(v) > 1);
        }
        Arc::clone(map.entry(key).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))))
    }
    pub fn warm_state(&self) -> Value {
        let w = self.warm.lock().unwrap_or_else(|e| e.into_inner()).clone();
        json!({"busy": w.busy, "done": w.done, "miss": w.miss, "t0": w.t0, "last": w.last})
    }
    /// 联想池封面预热的进度（前端不用，给诊断/日志看）。
    pub fn pool_warm_state(&self) -> Value {
        let w = self
            .pool_warm
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        json!({
            "busy": w.busy, "done": w.done, "miss": w.miss,
            "total": w.total, "t0": w.t0, "last": w.last
        })
    }
    pub(super) fn hot_get(&self, key: &str) -> Option<(Vec<u8>, String)> {
        let mut hot = self.hot.lock().unwrap_or_else(|e| e.into_inner());
        let ent = hot.get(key)?;
        if now() - ent.at > HOT_TTL_SECS {
            hot.remove(key);
            return None;
        }
        Some((ent.blob.as_ref().clone(), ent.mime.clone()))
    }
    pub(super) fn hot_put(&self, key: &str, blob: &[u8], mime: &str) {
        if blob.is_empty() || blob.len() > HOT_MAX_BYTES {
            return;
        }
        let mut hot = self.hot.lock().unwrap_or_else(|e| e.into_inner());
        let t = now();
        hot.retain(|_, e| t - e.at <= HOT_TTL_SECS);
        hot.remove(key);
        let mut used: usize = hot.values().map(|e| e.blob.len()).sum();
        while !hot.is_empty() && (hot.len() >= HOT_MAX || used + blob.len() > HOT_MAX_BYTES) {
            let Some(oldest) = hot
                .iter()
                .min_by(|a, b| {
                    a.1.at
                        .partial_cmp(&b.1.at)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(old) = hot.remove(&oldest) {
                used = used.saturating_sub(old.blob.len());
            }
        }
        hot.insert(
            key.to_string(),
            HotEntry {
                blob: Arc::new(blob.to_vec()),
                mime: mime.to_string(),
                at: t,
            },
        );
    }
    /// 封面磁盘缓存键：规范化 URL（镜像/档位/tracking 归一）+ 固定档宽 → `{sha1}_{width}`。
    /// 读写路径与测试夹具共用，防 canonical URL 键漂移。
    pub(super) fn cover_cache_key(url: &str, width: u32) -> String {
        format!(
            "{}_{}",
            sha1_short(&super::url::canonical_cover_url(url)),
            norm_pic_width(width)
        )
    }
    /// 磁盘上是否已有该 URL+宽度的落盘封面（预热跳过用：不读内容、不碰热缓存）。
    pub(crate) fn fit_cached(&self, state: &Arc<AppState>, url: &str, width: u32) -> bool {
        let width = norm_pic_width(width);
        let key = Self::cover_cache_key(url, width);
        let p = Self::cache_dir(state).join(format!("fit_{key}.img"));
        nonempty_file(&p)
    }
    /// 联想池 200px 封面与 60px 小图是否都已在盘上（都齐了预热直接跳过）。
    pub(crate) fn pool_cover_cached(&self, state: &Arc<AppState>, url: &str) -> bool {
        if !self.fit_cached(state, url, 200) {
            return false;
        }
        let key = Self::cover_cache_key(url, 200);
        let p = Self::cache_dir(state).join(format!("thumb_{key}_60.img"));
        nonempty_file(&p)
    }
    /// COV-01：失效全部封面派生缓存（内存热缓存 + anime_covers/*.img + 封面搜索缓存）。
    pub fn clear_cover_fail_for_dir(&self, dir: &str, path: &str) {
        let _ = (dir, path);
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        n.fails.clear();
        n.mirror_down = 0.0;
        n.origin_down = 0.0;
        *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) = 0.0;
    }
    pub fn invalidate_all(&self, state: &AppState) {
        self.hot.lock().unwrap_or_else(|e| e.into_inner()).clear();
        let dir = Self::cache_dir(state);
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.extension().and_then(|x| x.to_str()) == Some("img") {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
        let _ = std::fs::remove_file(super::bgm::search_cache_path(state));
    }
    pub(super) fn cache_dir(state: &AppState) -> PathBuf {
        let d = state.data_dir.join("anime_covers");
        let _ = std::fs::create_dir_all(&d);
        d
    }
    /// 一部番的封面：缓存 → 目录图 → Bangumi 映射 → Bangumi 搜索 → 首集内嵌。
    ///
    /// 内嵌图排最后：WEB-DL 的 `covr` 常是 16:9，拿它当整部门面
    /// 就是"随便截的一帧"，用户会直接说封面是错的。
    pub async fn series_cover(
        &self,
        state: &Arc<AppState>,
        dir: &str,
        first_ep: &str,
    ) -> Option<(Vec<u8>, String)> {
        let dir = dir.trim();
        if dir.is_empty() { return self.video_cover(state, first_ep).await; }
        let raw_name = Path::new(dir).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| dir.to_string());
        let lookup = if raw_name.trim().is_empty() { clean_name(dir) } else { raw_name.trim().to_string() };
        let base_key = series_cache_key(&lookup, dir);
        let cache_path = |sig: &str| {
            Self::cache_dir(state).join(format!("{base_key}_{}.img", core_covers::cache_key(sig)))
        };
        // 本地目录封面图（cover.jpg/poster.jpg/folder.jpg）优先。
        let folder_cover_at = |p: &Path| -> Option<(Vec<u8>, &'static str)> {
            for name in ["cover.jpg", "poster.jpg", "folder.jpg"] {
                if let Ok(blob) = std::fs::read(p.join(name)) {
                    let mime = core_covers::is_image(&blob);
                    if !mime.is_empty() {
                        return Some((blob, mime));
                    }
                }
            }
            None
        };
        if Path::new(dir).is_dir() {
            if let Some((blob, mime)) = folder_cover_at(Path::new(dir)) {
                let sig = format!("d:{}", super::model::dir_cover_stamp(dir));
                write_img(&cache_path(&sig), &blob);
                return Some((blob, mime.to_string()));
            }
        }
        // 源签名：映射 URL 优先；否则看当前搜索缓存的最终 URL
        let mapped = mapped_cover(state, &lookup, dir).filter(|u| allowed_host(u));
        let search_url = if mapped.is_none() {
            let ck = super::bgm::search_cache_key(&lookup);
            read_search_cache(state, &ck).and_then(|imgs| {
                BGM_SIZES.iter().find_map(|sz| {
                    imgs.get(*sz).and_then(Value::as_str).map(str::trim)
                        .filter(|s| !s.is_empty()).map(str::to_string)
                })
            })
        } else { None };
        let sig = if let Some(u) = mapped.as_deref() {
            format!("m:{}", sha1_short(u))
        } else if let Some(u) = search_url.as_deref() {
            format!("s:{}", sha1_short(u))
        } else { "n".to_string() };
        let cpath = cache_path(&sig);
        if let Some(hit) = read_img(&cpath) { return Some(hit); }
        // 1) 现成的 Bangumi 映射
        if let Some(url) = mapped {
            if let Some((blob, _m)) = self.fetch_image(state, &url, FIT_W, false).await {
                let mime = mime_of(&blob);
                tracing::info!(name = lookup, url, "封面：映射");
                write_img(&cpath, &blob);
                return Some((blob, mime));
            }
        }
        // 2) Bangumi 搜索（按季精确挑，不跨季回落）
        let imgs = self.bgm_images(state, &lookup).await;
        for size in BGM_SIZES {
            let Some(url) = imgs.get(*size).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else { continue; };
            if let Some((blob, _mime)) = self.fetch_image(state, url, FIT_W, false).await {
                let mime = mime_of(&blob);
                tracing::warn!(name = lookup, url, "封面：搜索兜底（映射没命中）");
                write_img(&cache_path(&format!("s:{}", sha1_short(url))), &blob);
                return Some((blob, mime));
            }
        }
        // 3) 兜底：首集内嵌封面 / 目录内第一张视频内嵌图（dir 有值但 first_ep 为空时也找得到）
        if !first_ep.trim().is_empty() {
            if let Some((blob, mime)) = core_covers::embedded_cover(Path::new(first_ep)) {
                tracing::info!(name = lookup, "封面：首集内嵌");
                write_img(&cache_path("embedded"), &blob);
                return Some((blob, mime.to_string()));
            }
        }
        let local_first = std::fs::read_dir(dir).ok().and_then(|rd| {
            let mut vids: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|x| x.path()))
                .filter(|p| p.is_file() && matches!(
                    p.extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(),
                    Some("mkv" | "mp4" | "webm" | "avi" | "mov")
                )).collect();
            vids.sort();
            vids.into_iter().next()
        });
        if let Some(vf) = local_first {
            if let Some((blob, mime)) = core_covers::embedded_cover(&vf) {
                write_img(&cache_path("embedded"), &blob);
                return Some((blob, mime.to_string()));
            }
        }
        None
    }
    /// 单个视频文件的封面（按 路径+mtime 缓存，视频重下才重解）。
    pub async fn video_cover(
        &self,
        state: &Arc<AppState>,
        video: &str,
    ) -> Option<(Vec<u8>, String)> {
        if video.trim().is_empty() {
            return None;
        }
        let p = PathBuf::from(video);
        let meta = std::fs::metadata(&p).ok()?;
        let mtime = meta.modified().ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos()).unwrap_or(0);
        let cpath = Self::cache_dir(state).join(format!(
            "{}.img",
            core_covers::cache_key(&format!(
                "v{COVER_RECIPE}|{}|{mtime}|{}",
                dir_key(&p.to_string_lossy()), meta.len()
            ))
        ));
        if let Some(hit) = read_img(&cpath) {
            return Some(hit);
        }
        let got = self.video_cover_raw(video).await?;
        write_img(&cpath, &got.0);
        Some(got)
    }
    pub(super) async fn video_cover_raw(&self, video: &str) -> Option<(Vec<u8>, String)> {
        let p = PathBuf::from(video);
        let (blob, mime) = core_covers::cover_bytes(&p)?;
        Some((blob, mime.to_string()))
    }
    pub(super) async fn bgm_images(&self, state: &Arc<AppState>, name: &str) -> Map<String, Value> {
        let name = name.trim();
        if name.is_empty() { return Map::new(); }
        let ck = super::bgm::search_cache_key(name);
        /* BE-04：缓存检查在取锁之前；同名才排队，不同番并行。 */
        if let Some(images) = read_search_cache(state, &ck) { return images; }
        if now() < *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) { return Map::new(); }
        let lock = self.search_lock(name);
        let _one = lock.lock().await;
        if let Some(images) = read_search_cache(state, &ck) { return images; }
        if now() < *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) { return Map::new(); }
        let want = season_no(name);
        let mut searched = false;
        for cand in series_variants(name) {
            let url = format!(
                "https://api.bgm.tv/search/subject/{}?type=2&responseGroup=small&max_results=5",
                url_encode(&cand)
            );
            let doc = match crate::anime_discover::bgm_json_pub(state, &url, 12).await {
                Ok(v) => v,
                Err(e) => {
                    *self.down_until.lock().unwrap_or_else(|e| e.into_inner()) = now() + DOWN_SECS;
                    tracing::warn!(name, cand, error = %e, "Bangumi 搜封面失败：静默 120 秒");
                    return Map::new();
                }
            };
            searched = true;
            let list = doc.get("list").and_then(Value::as_array).cloned().unwrap_or_default();
            if list.is_empty() { continue; }
            let picked = pick_by_season(&list, want)
                .and_then(|it| it.get("images")).and_then(Value::as_object).cloned().unwrap_or_default();
            if !picked.is_empty() {
                write_search_cache(state, &ck, &picked);
                return picked;
            }
        }
        /* META-05：真正查过且无结果才落 notfound 负缓存 3 天；网络失败走 down_until 短冷却。 */
        if searched { super::bgm::write_search_notfound(state, &ck); }
        Map::new()
    }
    /// 取一张网络图（镜像优先 / 原站兜底，自动判网），返回**已按宽度压好**的 JPEG。
    pub async fn pic(
        &self,
        state: &Arc<AppState>,
        url: &str,
        width: u32,
        fresh: bool,
    ) -> Option<(Vec<u8>, String)> {
        // 先归一到实际可拉取地址（如百度 gimg 的 https 转 http），保证缓存键与拉取地址一致。
        let url_norm = super::url::fetchable_url(url);
        let url = url_norm.as_str();
        if !allowed_host(url) {
            return None;
        }
        let width = norm_pic_width(width);
        let key = Self::cover_cache_key(url, width);

        /* 0) 内存热缓存：已压好的图直接回，省掉磁盘 read + 图片头校验。 */
        if let Some(hit) = self.hot_get(&key) {
            if width == 200 {
                self.ensure_thumb(state, &key, &hit.0).await;
            }
            return Some(hit);
        }

        /* 1) 磁盘缓存：命中后回填热缓存。 */
        let cpath = Self::cache_dir(state).join(format!("fit_{key}.img"));
        if let Some(hit) = read_img(&cpath) {
            self.hot_put(&key, &hit.0, &hit.1);
            if width == 200 {
                self.ensure_thumb(state, &key, &hit.0).await;
            }
            return Some(hit);
        }

        /* 2) 同一 URL + 宽度的请求合并。首屏卡片会同时请求同一张图好几次
        （列表、详情、悬浮预览），以前每条都去抢 8 条闸门；现在 leader 取图，
        其余只订阅结果。`retry=1` 也走同一把合并锁，避免用户连点重试打爆网络。 */
        let (tx, mut rx) = tokio::sync::watch::channel::<PicOutcome>(None);
        enum Role {
            Leader,
            Follow,
        }
        let role = {
            let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(old) = map.get(&key) {
                /* 老 leader 还在跑（自己的 rx 还活着）→ 当跟随者。
                如果它已经被取消 / 提前 drop，receiver_count 归零，直接接管。 */
                if old.receiver_count() > 0 {
                    rx = old.subscribe();
                    Role::Follow
                } else {
                    map.insert(key.clone(), tx.clone());
                    Role::Leader
                }
            } else {
                map.insert(key.clone(), tx.clone());
                Role::Leader
            }
        };
        if let Role::Follow = role {
            loop {
                if let Some(v) = rx.borrow().clone() {
                    return Some(v);
                }
                if rx.changed().await.is_err() {
                    return None;
                }
            }
        }

        let guard = InflightGuard {
            svc: self,
            key: key.clone(),
            tx,
            done: false,
        };
        let out = self.fetch_image(state, url, width, fresh).await?;
        /* fetch_image_once 已按同一宽度压过，这里不再解一遍码。 */
        let blob = out.0;
        let mime = mime_of(&blob);
        {
            let p = cpath.clone();
            let b = blob.clone();
            let _ = tokio::task::spawn_blocking(move || write_img(&p, &b)).await;
        }
        self.hot_put(&key, &blob, &mime);
        if width == 200 {
            self.ensure_thumb(state, &key, &blob).await;
        }
        guard.finish(Some((blob.clone(), mime.clone())));
        Some((blob, mime))
    }
    /// 60px 小图；CPU/写盘走 blocking。
    pub(super) async fn ensure_thumb(&self, state: &AppState, key: &str, blob: &[u8]) {
        let p = Self::cache_dir(state).join(format!("thumb_{key}_60.img"));
        /* 缩略图已存在就直接返回：不复制整块 blob、不 spawn blocking。 */
        if nonempty_file(&p) { return; }
        let blob = blob.to_vec();
        let _ = tokio::task::spawn_blocking(move || {
            if nonempty_file(&p) { return; }
            if let Some(t) = core_covers::fit_width_jpeg(&blob, 60, 80) { write_img(&p, &t); }
        }).await;
    }
    /// 联想下拉用：把已缓存的 200px 封面压成 60px，直接回 data URL。
    ///
    /// 为什么要内联：下拉是本地即时出现的，而 `<img>` 走同源 HTTP 时只有 6 条
    /// 连接 —— 源站搜索一开，缩略图全排在后面，露白底。内联后渲染即成像，
    /// 一个请求都不用发。382 条约 1.5MB，比 8.6MB 的 200px 缓存小得多。
    pub fn thumb_data_url(&self, state: &AppState, url: &str) -> Option<String> {
        let url = url.trim();
        if url.is_empty() {
            return None;
        }
        let key = Self::cover_cache_key(url, 200);
        let p = Self::cache_dir(state).join(format!("thumb_{key}_60.img"));
        /* 只读：不在 HTTP 请求里现压图（几百张会把 /titles 卡住几秒）。
        小图由预热线程在 pic 命中/新取时顺手生成。 */
        let bytes = std::fs::read(&p).ok()?;
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Some(format!("data:image/jpeg;base64,{b64}"))
    }
}
