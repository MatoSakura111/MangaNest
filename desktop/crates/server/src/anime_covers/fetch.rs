use super::*;

/// BE-01：图片解码/缩放/JPEG 编码是纯 CPU，挪到 blocking 线程池，别占 tokio worker。
async fn fit_width_jpeg_async(body: Vec<u8>, width: u32) -> Vec<u8> {
    let copied = body.clone();
    match tokio::task::spawn_blocking(move || core_covers::fit_width_jpeg(&copied, width, 90)).await {
        Ok(Some(fitted)) => fitted,
        Ok(None) => body,
        Err(e) => {
            tracing::warn!(error = %e, "封面缩放 blocking 任务失败，回退原图");
            body
        }
    }
}

impl CoverService {
    /// 单张图取回：失败记忆 → 并发闸门 → 镜像 / 原站竞速或单发 → 熔断记账。
    ///
    /// 宽度口径镜像只支持 `/r/200`，`/r/480` 一律 400。
    /// 宽度先按 200/320/480 档归一；≤200 走 `/r/200`，>200 走 `/r/400`
    /// 再在本地压到目标档宽（原图 403）。
    pub(super) async fn fetch_image(
        &self,
        state: &Arc<AppState>,
        url: &str,
        width: u32,
        fresh: bool,
    ) -> Option<(Vec<u8>, String)> {
        let width = norm_pic_width(width);
        let fail_key = format!("{url}|{width}");
        if !fresh && self.pic_failed(&fail_key) {
            return None;
        }

        let murl = mirror_url(url, width);
        let ourl = if murl.as_deref() == Some(url) {
            None
        } else {
            Some(url.to_string())
        };
        if murl.is_none() && ourl.is_none() {
            return None;
        }

        let _permit = self.sem.acquire().await.ok()?;
        let (prefer, race, mirror_ok, origin_ok) = {
            let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
            let t = now();
            let due = t >= n.next_race;
            if due {
                n.next_race = t + PIC_RACE_SECS;
            }
            (
                n.prefer,
                due || n.prefer == Pick::Unknown,
                t >= n.mirror_down,
                t >= n.origin_down,
            )
        };

        // 全局链路熔断只约束 Bangumi/海外云传输链路；源站图床直连拉取不被其它源的超时连坐。
        let global_guard = is_cloud_image_host(url) || murl.is_some();
        let has_mirror = murl.is_some() && (!global_guard || mirror_ok);
        let has_origin = ourl.is_some() && (!global_guard || origin_ok);
        if !has_mirror && !has_origin {
            return None;
        }

        // 双线程竞速：开 VPN 时原站先回、没开时镜像先回，先成功者胜。
        // 竞速期间另一条请求被 drop（reqwest 会取消），不记失败。
        if race && global_guard && has_mirror && has_origin {
            let (Some(mu), Some(ou)) = (murl.as_deref(), ourl.as_deref()) else {
                return None;
            };
            let got = self.race_image(state, mu, ou, width).await;
            if got.is_some() {
                self.note_ok(&fail_key);
            } else {
                self.note_fail(&fail_key);
            }
            return got;
        }

        // 已知网络走向：按 prefer 单发，失败再换另一条（3s + 5s = 8s 上限）。
        let order = if prefer == Pick::Origin && global_guard {
            [Pick::Origin, Pick::Mirror]
        } else {
            [Pick::Mirror, Pick::Origin]
        };
        for p in order {
            let cand = match p {
                Pick::Mirror => murl.as_deref().filter(|_| mirror_ok),
                Pick::Origin => ourl.as_deref().filter(|_| origin_ok),
                Pick::Unknown => None,
            };
            let Some(cand) = cand else { continue };
            match self.fetch_image_once(state, cand, width).await {
                Ok(v) => {
                    self.note_winner(p);
                    self.note_ok(&fail_key);
                    return Some(v);
                }
                Err(FetchFail::Down) => self.note_down(p),
                Err(FetchFail::Content) => {}
            }
        }
        self.note_fail(&fail_key);
        None
    }
    /// 镜像与原站竞速；先成功的一方决定后续偏好，另一条请求被丢弃。
    pub(super) async fn race_image(
        &self,
        state: &Arc<AppState>,
        mirror: &str,
        origin: &str,
        width: u32,
    ) -> Option<(Vec<u8>, String)> {
        let m = self.fetch_image_once(state, mirror, width);
        let o = self.fetch_image_once(state, origin, width);
        tokio::pin!(m, o);
        tokio::select! {
            result = &mut m => match result {
                Ok(v) => { self.note_winner(Pick::Mirror); Some(v) }
                Err(f) => {
                    if f == FetchFail::Down { self.note_down(Pick::Mirror); }
                    match o.await {
                        Ok(v) => { self.note_winner(Pick::Origin); Some(v) }
                        Err(f) => {
                            if f == FetchFail::Down { self.note_down(Pick::Origin); }
                            None
                        }
                    }
                }
            },
            result = &mut o => match result {
                Ok(v) => { self.note_winner(Pick::Origin); Some(v) }
                Err(f) => {
                    if f == FetchFail::Down { self.note_down(Pick::Origin); }
                    match m.await {
                        Ok(v) => { self.note_winner(Pick::Mirror); Some(v) }
                        Err(f) => {
                            if f == FetchFail::Down { self.note_down(Pick::Mirror); }
                            None
                        }
                    }
                }
            },
        }
    }
    /// 失败分两类：只有真正的网络 / 链路失败才配 `note_down`。
    /// HTTP 4xx / 5xx、空响应、HTML 错误页都只是这张图的问题。
    pub(super) async fn fetch_image_once(
        &self,
        state: &Arc<AppState>,
        url: &str,
        width: u32,
    ) -> Result<(Vec<u8>, String), FetchFail> {
        /* 源站图床（ani7 / girigiri / akianime / 百度）有两个坑：
        ① UA 不是浏览器 → 403；② 证书链残缺 → 云传输一个字节都拿不到。
        所以源站图走 `onsrc_http::net_image`（浏览器 UA + 免校验 + no_proxy），
        Bangumi / 镜像仍走云传输。 */
        if let Some(r) = referer_of(url) {
            let furl = super::url::fetchable_url(url);
            let body = crate::onsrc_http::net_image(&furl, Some(&r), SRC_IMAGE_TIMEOUT_SECS)
                .await
                .map_err(|_e| {
                    /* 已登记的源站图床拉取失败同样只算 Content：不让单源防盗链挂掉整屏封面。 */
                    FetchFail::Content
                })?;
            if body.is_empty() || core_covers::is_image(&body).is_empty() {
                return Err(FetchFail::Content);
            }
            let mime = mime_of(&body);
            let blob = fit_width_jpeg_async(body, width).await;
            if blob.is_empty() { return Err(FetchFail::Content); }
            return Ok((blob, mime));
        }
        /* 未注册的通用公网图床（如 mdzypic.com）：直连浏览器 UA + 免校验拉取（不带系统
           代理），比走云传输更快更稳。海外图床（bgm/anibt/anilist）仍走下面的云传输。 */
        if !is_cloud_image_host(url) {
            let furl = super::url::fetchable_url(url);
            let refr = generic_referer(&furl);
            let body = crate::onsrc_http::net_image(&furl, refr.as_deref(), SRC_IMAGE_TIMEOUT_SECS)
                .await
                .map_err(|_e| {
                    // 单张源站图片拉不到只是这张图的问题（Content），不触发全局 Down 熔断连坐其它封面。
                    FetchFail::Content
                })?;
            if body.is_empty() || core_covers::is_image(&body).is_empty() {
                return Err(FetchFail::Content);
            }
            let mime = mime_of(&body);
            let blob = fit_width_jpeg_async(body, width).await;
            if blob.is_empty() { return Err(FetchFail::Content); }
            return Ok((blob, mime));
        }
        let cfg = state.config();
        let tr = state.cloud.transport(&cfg, PIC_TIMEOUT_SECS).await;
        let headers = vec![("accept".into(), "image/*".into())];
        let resp = tr
            .send(HttpRequest {
                method: "GET".into(),
                url: url.to_string(),
                headers,
                body: Vec::new(),
            })
            .await
            .map_err(|_| FetchFail::Down)?;
        if !resp.ok() || core_covers::is_image(&resp.body).is_empty() {
            return Err(FetchFail::Content); // 404 / 返回 HTML 错误页：这张图的事，不熔断
        }
        // 镜像的 /r/200 与 /r/400 已经缩过；原图档在本地再压一次（只缩不放）
        let mime = mime_of(&resp.body);
        let blob = fit_width_jpeg_async(resp.body, width).await;
        if blob.is_empty() { return Err(FetchFail::Content); }
        Ok((blob, mime))
    }
    pub(super) fn pic_failed(&self, key: &str) -> bool {
        let n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        n.fails.get(key).map(|t| now() < *t).unwrap_or(false)
    }
    pub(super) fn note_fail(&self, key: &str) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        if n.fails.len() >= PIC_FAILS_MAX {
            let t = now();
            n.fails.retain(|_, until| *until > t);
            if n.fails.len() >= PIC_FAILS_MAX {
                if let Some(k) = n
                    .fails
                    .iter()
                    .min_by(|a, b| {
                        a.1.partial_cmp(b.1)
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
                    .map(|(k, _)| k.clone())
                {
                    n.fails.remove(&k);
                }
            }
        }
        n.fails.insert(key.to_string(), now() + PIC_FAIL_SECS);
    }
    pub(super) fn note_ok(&self, key: &str) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        n.fails.remove(key);
    }
    pub(super) fn note_winner(&self, p: Pick) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        n.prefer = p;
        match p {
            Pick::Mirror => n.mirror_down = 0.0,
            Pick::Origin => n.origin_down = 0.0,
            Pick::Unknown => {}
        }
    }
    pub(super) fn note_down(&self, p: Pick) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        let until = now() + PIC_DOWN_SECS;
        match p {
            Pick::Mirror => n.mirror_down = until,
            Pick::Origin => n.origin_down = until,
            Pick::Unknown => {}
        }
    }
}
