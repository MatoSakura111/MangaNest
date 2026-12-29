use super::*;

impl Online {
    pub(super) fn backup_put(&self, key: &str, data: &Value) {
        let mut bak = self.backup_load();
        bak.insert(key.to_string(), data.clone());
        if let Err(e) =
            mh_core::atomic::atomic_json(&self.backup_path(), &Value::Object(bak), Some(1))
        {
            tracing::warn!(error = %e, "写在线源用户级备份失败");
        }
    }
    pub(super) fn kv_all(&self) -> Map<String, Value> {
        std::fs::read(&self.kv_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }
    /// 源脚本 `this.loadData('token')` 的落点。
    ///
    /// 为什么存在后端而不是 localStorage：宿主是私密模式 / WebView，
    /// localStorage 每次启动都可能是空的。存这儿才能让登录态活过重启。
    /// 规则只有一条：**本地优先，备份补缺** —— 绝不拿备份覆盖本地。
    pub fn kv_get(&self, key: &str) -> Value {
        let local = self.kv_all();
        let got = local.get(key).and_then(Value::as_object).cloned();
        if let Some(o) = got {
            if !o.is_empty() {
                return Value::Object(o);
            }
        }
        let bak = self.backup_load();
        let from_bak = bak.get(key).and_then(Value::as_object).cloned();
        if let Some(o) = from_bak {
            if !o.is_empty() {
                return Value::Object(o);
            }
        }
        if key == FAV_KEY {
 // 老备份 fav.json，迁移用
            let old = self.home.join("fav.json");
            if let Ok(b) = std::fs::read(old) {
                if let Ok(v) = serde_json::from_slice::<Value>(&b) {
                    if let Some(o) = v.as_object() {
                        return Value::Object(o.clone());
                    }
                }
            }
        }
        json!({})
    }
    pub fn kv_set(&self, key: &str, data: &Value) -> Value {
        let key = key.trim();
        if key.is_empty() {
            return json!({"ok": false, "error": "缺少 key"});
        }
        let Some(obj) = data.as_object() else {
            return json!({"ok": false, "error": "data 必须是一个对象"});
        };
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.kv_all();
        if key == FAV_KEY {
            let prev_favs = all
                .get(FAV_KEY)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let mut deleted = all
                .get(FAV_DELETED_KEY)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let now_ms = mh_core::clock::now_secs_f64() * 1000.0;
            for old_k in prev_favs.keys() {
                if !obj.contains_key(old_k) {
                    deleted.insert(old_k.clone(), json!({"deleted_at": now_ms}));
                }
            }
            for new_k in obj.keys() {
                deleted.remove(new_k);
            }
            all.insert(FAV_DELETED_KEY.to_string(), Value::Object(deleted.clone()));
            self.backup_put(FAV_DELETED_KEY, &Value::Object(deleted));
        }
        all.insert(key.to_string(), Value::Object(obj.clone()));
        if let Err(e) =
            mh_core::atomic::atomic_json(&self.kv_path, &Value::Object(all), Some(1))
        {
            return json!({"ok": false, "error": format!("写不进去：{e}")});
        }
        self.backup_put(key, data);
        json!({"ok": true})
    }
    pub fn kv_snapshot(&self) -> Map<String, Value> {
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.kv_all()
    }
    pub fn kv_replace_all(&self, all: Map<String, Value>) -> Result<(), String> {
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        mh_core::atomic::atomic_json(&self.kv_path, &Value::Object(all.clone()), Some(1))
            .map_err(|e| format!("写不进去：{e}"))?;
        let mut bak = self.backup_load();
        for (k, v) in all {
            bak.insert(k, v);
        }
        let _ = mh_core::atomic::atomic_json(&self.backup_path(), &Value::Object(bak), Some(1));
        Ok(())
    }
    // ---------------------------------------------------------------- 收藏封面
    pub(super) fn fav_dirs(&self) -> Vec<PathBuf> {
        vec![self.root.join("favcover"), self.home.join("favcover")]
    }
    pub async fn fav_cover_save(
        &self,
        cfg: &Map<String, Value>,
        key: &str,
        url: &str,
        referer: &str,
        headers: &Map<String, Value>,
    ) -> Value {
        let key = key.trim();
        if key.is_empty() || url.is_empty() {
            return json!({"ok": false, "error": "缺少 key / url"});
        }
        let (mime, raw) = match self
            .image(cfg, url, referer, None, None, true, "", headers)
            .await
        {
            (Some(m), Some(r)) => (m, r),
            _ => return json!({"ok": false, "error": "封面取不回来（源站可能要代理 / 登录）"}),
        };
        let name = format!("{}.img", sha1_hex(key));
        let mut wrote = 0;
        for d in self.fav_dirs() {
            let _ = std::fs::create_dir_all(&d);
            if std::fs::write(d.join(&name), &raw).is_ok() {
                wrote += 1;
            }
        }
        if wrote == 0 {
            return json!({"ok": false, "error": "写不进去（磁盘/权限）"});
        }
        json!({
            "ok": true, "mime": mime,
            "url": format!("/api/online/favcover?key={}", pct(key))
        })
    }
    pub fn fav_cover_get(&self, key: &str) -> (String, Option<Vec<u8>>) {
        if key.is_empty() {
            return (String::new(), None);
        }
        let name = format!("{}.img", sha1_hex(key));
        for d in self.fav_dirs() {
            if let Ok(raw) = std::fs::read(d.join(&name)) {
                if !raw.is_empty() {
                    return (sniff_mime(&raw).to_string(), Some(raw));
                }
            }
        }
        (String::new(), None)
    }
    // ---------------------------------------------------------------- 图片缓存
    pub fn purge_cache(&self) -> usize {
        let mut n = 0;
        if let Ok(rd) = std::fs::read_dir(&self.img_dir) {
            for e in rd.flatten() {
                if e.path().is_file() && std::fs::remove_file(e.path()).is_ok() {
                    n += 1;
                }
            }
        }
        n
    }
    /// 取一张图。**只缓存「前面一段」**，不是见一张存一张。
    ///
    /// 口径：封面永远缓存；正文只存前 35%（至少 3 张），
    /// 重进这一章开头是秒开的；中段以后照常返回、不落盘。不传 idx/total
    /// 就当"不知道第几张"，一律不缓存（宁可慢，也不要悄悄长胖）。
    #[allow(clippy::too_many_arguments)]
    pub async fn image(
        &self,
        cfg: &Map<String, Value>,
        url: &str,
        referer: &str,
        idx: Option<usize>,
        total: Option<usize>,
        thumb: bool,
        src: &str,
        headers: &Map<String, Value>,
    ) -> (Option<String>, Option<Vec<u8>>) {
        let url = url.trim();
        if !is_http(url) {
            return (None, None);
        }
        let mut keep = thumb;
        if !keep {
            if let (Some(i), Some(n)) = (idx, total) {
                keep = i < std::cmp::max(3, (n as f64 * 0.35) as usize);
            }
        }
        let mut extra: Vec<(String, String)> = Vec::new();
        for (k, v) in headers {
            if !v.is_null() {
                extra.push((k.clone(), s_of(Some(v))));
            }
        }
        let key = img_key(url, referer, &extra);
        let fp = self.img_dir.join(&key);
        if keep {
            if let Ok(raw) = tokio::fs::read(&fp).await {
                if !raw.is_empty() && is_image_bytes(&raw) {
                    return (Some(sniff_mime(&raw).to_string()), Some(raw));
                }
            }
            if let Some(waiter) = self.img_waiter(&key) {
                let _ = tokio::time::timeout(Duration::from_secs(12), waiter.notified()).await;
                if let Ok(raw) = tokio::fs::read(&fp).await {
                    if !raw.is_empty() && is_image_bytes(&raw) {
                        return (Some(sniff_mime(&raw).to_string()), Some(raw));
                    }
                }
            }
        }
        let route = crate::cloud::proxy::resolve(&s_of(cfg.get("httpProxy"))).await;
        if !self.url_allowed(url, src, !route.proxy.is_empty()).await {
            return (None, None);
        }
        let _inflight = keep.then(|| self.img_begin(&key));
        let Ok(_permit) = self.img_sem.acquire().await else {
            return (None, None);
        };
        let mut hdr: Vec<(String, String)> = vec![("Accept".into(), "image/*,*/*;q=0.8".into())];
        for (k, v) in &extra {
            hdr.push((k.clone(), v.clone()));
        }
        if !referer.is_empty() && !hdr.iter().any(|(k, _)| k.eq_ignore_ascii_case("referer")) {
            hdr.push(("Referer".into(), referer.to_string()));
        }
        let out = match self
            .outbound_with_proxy_limit(&route.proxy, "GET", url, hdr, None, 20, src, IMG_BODY_LIMIT)
            .await
        {
            Ok(o) if o.status < 400 => o,
            _ => return (None, None),
        };
        let raw = out.body;
        if raw.is_empty() || !is_image_bytes(&raw) {
            return (None, None);
        }
        if keep && raw.len() > 256 && tokio::fs::write(&fp, &raw).await.is_ok() {
            let should_prune = {
                let mut n = self.img_n.lock().unwrap_or_else(|e| e.into_inner());
                *n += 1;
                *n % 200 == 0
            };
            if should_prune {
                let dir = self.img_dir.clone();
                tokio::task::spawn_blocking(move || Self::prune_dir(&dir));
            }
        }
        (Some(sniff_mime(&raw).to_string()), Some(raw))
    }
    fn img_waiter(&self, key: &str) -> Option<Arc<Notify>> {
        let g = self.img_inflight.lock().unwrap_or_else(|e| e.into_inner());
        g.get(key).cloned()
    }
    fn img_begin(&self, key: &str) -> InflightGuard<'_> {
        let notify = Arc::new(Notify::new());
        {
            let mut g = self.img_inflight.lock().unwrap_or_else(|e| e.into_inner());
            g.insert(key.to_string(), Arc::clone(&notify));
        }
        InflightGuard {
            map: &self.img_inflight,
            key: key.to_string(),
            notify,
        }
    }
    /// 缓存到上限就按最旧删。慢慢来：200 张才查一次目录。
    #[allow(dead_code)]
    pub(super) fn prune(&self) {
        Self::prune_dir(&self.img_dir);
    }
    pub(super) fn prune_dir(img_dir: &Path) {
        let mut rows: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
        let mut total = 0u64;
        let Ok(rd) = std::fs::read_dir(img_dir) else {
            return;
        };
        for e in rd.flatten() {
            let Ok(md) = e.metadata() else { continue };
            if !md.is_file() {
                continue;
            }
            total += md.len();
            rows.push((md.modified().unwrap_or(UNIX_EPOCH), md.len(), e.path()));
        }
        if total <= IMG_LIMIT {
            return;
        }
        rows.sort_by_key(|(t, _, _)| *t);
        for (_, size, p) in rows {
            if total <= IMG_LIMIT * 8 / 10 {
                break;
            }
            if std::fs::remove_file(&p).is_ok() {
                total = total.saturating_sub(size);
            }
        }
    }
    // ---------------------------------------------------------------- 代发 HTTP
    pub async fn fetch(&self, cfg: &Map<String, Value>, spec: &Map<String, Value>) -> Value {
        let url = s_of(spec.get("url"));
        if !is_http(&url) {
            return json!({"ok": false, "error": "地址必须是 http / https"});
        }
        let src = s_of(spec.get("src"));
        let route = crate::cloud::proxy::resolve(&s_of(cfg.get("httpProxy"))).await;
        if !self.url_allowed(&url, &src, !route.proxy.is_empty()).await {
            return json!({"ok": false, "error": "禁止访问内网或本机地址"});
        }
        let method = {
            let m = s_of(spec.get("method")).to_uppercase();
            if m.is_empty() { "GET".to_string() } else { m }
        };
        let mut headers: Vec<(String, String)> = Vec::new();
        if let Some(h) = spec.get("headers").and_then(Value::as_object) {
            for (k, v) in h {
                if !v.is_null() {
                    headers.push((k.to_string(), s_of(Some(v))));
                }
            }
        }
        if !has_hdr(&headers, "accept") {
            headers.push(("Accept".into(), "*/*".into()));
        }
        if !has_hdr(&headers, "user-agent") {
            headers.push(("User-Agent".into(), UA.into()));
        }
        let body = match spec.get("body") {
            Some(Value::String(t)) => Some(t.clone().into_bytes()),
            Some(Value::Null) | None => None,
            Some(other) => Some(other.to_string().into_bytes()),
        };
        let tmo = spec.get("timeout").and_then(Value::as_i64).unwrap_or(25).clamp(3, 60);
        let want_bytes = spec.get("bytes").and_then(Value::as_bool).unwrap_or(false);
        let t0 = Instant::now();
        let out = match self
            .outbound_with_proxy(&route.proxy, &method, &url, headers, body, tmo as u64, &src)
            .await
        {
            Ok(o) => o,
            Err(e) => {
                let host = host_of(&url);
                let host = if host.is_empty() { url.clone() } else { host };
                let short_url: String = url.chars().take(300).collect();
                tracing::warn!(error = %e, url = %short_url, "在线源请求失败");
                return json!({"ok": false, "url": url, "error": format!("连不上 {host}（{e}）")});
            }
        };
        let slice = &out.body[..out.body.len().min(MAX_BYTES)];
        let (text, body_b64, reason) = if want_bytes {
            let b64 = base64::engine::general_purpose::STANDARD.encode(slice);
            (String::new(), Some(b64), why(out.status, ""))
        } else {
            let t = String::from_utf8_lossy(slice).to_string();
            let r = why(out.status, &t);
            (t, None, r)
        };
        let hm = fold_headers(&out.headers);
        let mut resp = json!({
            "ok": true,
            "status": out.status,
            "headers": Value::Object(hm),
            "body": text,
            "bytes": out.body.len(),
            "via": out.via,
            "final": out.final_url,
            "reason": reason,
            "ms": t0.elapsed().as_millis() as u64,
        });
        if let (Some(b64), Some(o)) = (body_b64, resp.as_object_mut()) {
            o.insert("body_b64".into(), json!(b64));
        }
        resp
    }
    /// 并发探测多个源站连通性与耗时（单源 6s 超时，最多 8 并发），供选源弹层展示实时可用状态。
    pub async fn probe(
        self: &Arc<Self>,
        cfg: &Map<String, Value>,
        items: Vec<(String, String)>,
    ) -> Value {
        let route = crate::cloud::proxy::resolve(&s_of(cfg.get("httpProxy"))).await;
        let proxy = Arc::new(route.proxy);
        let sem = Arc::new(Semaphore::new(16));
        let mut set = tokio::task::JoinSet::new();
        for (key, url) in items.into_iter().take(40) {
            let me = Arc::clone(self);
            let px = Arc::clone(&proxy);
            let gate = Arc::clone(&sem);
            set.spawn(async move {
                let Ok(_p) = gate.acquire().await else {
                    return (key, json!({"ok": false, "error": "cancelled"}));
                };
                if !is_http(&url) || !me.url_allowed(&url, &key, !px.is_empty()).await {
                    return (key, json!({"ok": false, "reason": "deny", "error": "地址不可探测"}));
                }
                let t0 = Instant::now();
                let hdr = vec![
                    ("Accept".into(), "*/*".into()),
                    ("User-Agent".into(), UA.into()),
                ];
                let res = me.outbound_once(&px, "GET", &url, hdr, 4, &key).await;
                let ms = t0.elapsed().as_millis() as u64;
                match res {
                    Ok(o) => {
                        let sample = String::from_utf8_lossy(&o.body[..o.body.len().min(4096)]);
                        let reason = why(o.status, &sample);
                        let reachable = o.status < 500 && reason != "cf" && reason != "deny";
                        (key, json!({
                            "ok": reachable,
                            "status": o.status,
                            "ms": ms,
                            "via": o.via,
                            "reason": reason,
                        }))
                    }
                    Err(e) => (key, json!({"ok": false, "ms": ms, "reason": "net", "error": e})),
                }
            });
        }
        let mut results = Map::new();
        while let Some(joined) = set.join_next().await {
            if let Ok((k, v)) = joined {
                results.insert(k, v);
            }
        }
        json!({"ok": true, "results": Value::Object(results)})
    }
}

struct InflightGuard<'a> {
    map: &'a Mutex<HashMap<String, Arc<Notify>>>,
    key: String,
    notify: Arc<Notify>,
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        let mut g = self.map.lock().unwrap_or_else(|e| e.into_inner());
        g.remove(&self.key);
        self.notify.notify_waiters();
    }
}

fn fold_headers(headers: &[(String, String)]) -> Map<String, Value> {
    let mut hm = Map::new();
    for (k, v) in headers {
        let lk = k.to_lowercase();
        match hm.get(&lk).and_then(Value::as_str) {
            Some(prev) if !prev.is_empty() => {
                hm.insert(lk, json!(format!("{prev}\n{v}")));
            }
            _ => {
                hm.insert(lk, json!(v));
            }
        }
    }
    hm
}

