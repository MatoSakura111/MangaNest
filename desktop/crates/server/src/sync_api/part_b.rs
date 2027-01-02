use super::*;

/// 解开云同步 zip：取出 `snapshot.json` 字节返回；同时把 `covers/` 下封面解包到本地（缺封面不覆盖已有）。
pub(super) fn unpack_tg_bundle(data_dir: &Path, zip_bytes: &[u8]) -> Option<Vec<u8>> {
    if zip_bytes.is_empty() || zip_bytes.len() > TG_BUNDLE_MAX_BYTES + 2 * 1024 * 1024 {
        return None;
    }
    let mut zr = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).ok()?;
    let mut snapshot: Option<Vec<u8>> = None;
    for i in 0..zr.len() {
        let Ok(mut f) = zr.by_index(i) else { continue };
        let name = f.name().replace('\\', "/");
        if name.contains("..") {
            continue;
        }
        if name == "snapshot.json" {
            let mut raw = Vec::new();
            if f.read_to_end(&mut raw).is_ok() && !raw.is_empty() {
                snapshot = Some(raw);
            }
            continue;
        }
        let Some(rest) = name.strip_prefix("covers/") else { continue };
        let Some((dir_tag, file_name)) = rest.split_once('/') else { continue };
        if file_name.is_empty() || file_name.contains('/') {
            continue;
        }
        let dest_dir = match dir_tag {
            "anime_covers" => data_dir.join("anime_covers"),
            "favcover" => data_dir.join("online").join("favcover"),
            _ => continue,
        };
        let dest = dest_dir.join(file_name);
        if dest.is_file() {
            continue;
        }
        let _ = std::fs::create_dir_all(&dest_dir);
        let mut raw = Vec::new();
        if f.read_to_end(&mut raw).is_ok() && !raw.is_empty() {
            let _ = mh_core::atomic::atomic_bytes(&dest, &raw);
        }
    }
    snapshot
}

pub(super) fn count_summary(snap: &Value) -> (usize, usize) {
    let manga_n = snap
        .get("progress")
        .and_then(|p| p.get("progress"))
        .and_then(Value::as_object)
        .map(|m| m.len())
        .unwrap_or(0);
    let anime_n = snap
        .get("anime")
        .and_then(|a| a.get("onlineWatch"))
        .and_then(Value::as_object)
        .map(|m| m.len())
        .unwrap_or(0)
        + snap
            .get("anime")
            .and_then(|a| a.get("watch"))
            .and_then(Value::as_object)
            .map(|m| m.len())
            .unwrap_or(0);
    (manga_n, anime_n)
}

pub(super) async fn upload_with_merge(
    state: &Arc<AppState>,
    backend: &RemoteBackend,
    target_id: &str,
    mut expected_etag: Option<String>,
    mut remote_val: Option<Value>,
    from_legacy: bool,
) -> Result<(Value, String, bool), String> {
    for attempt in 0..3 {
        let local = build_snapshot(state, Some(backend.secret()));
        let merged = match &remote_val {
            Some(r) => merge_snapshots(&local, r),
            None => local,
        };
        let merged_hash = semantic_hash(&merged);
        let remote_hash = remote_val.as_ref().map(semantic_hash).unwrap_or_default();
        let need_upload = remote_val.is_none()
            || merged_hash != remote_hash
            || from_legacy
            || (attempt == 0 && state.sync.is_dirty());

        if !need_upload {
            let tag = expected_etag.unwrap_or_default();
            let rev = merged.get("rev").and_then(Value::as_u64).unwrap_or(0);
            state.sync.mark_synced(target_id, &tag, &merged_hash, rev);
            return Ok((merged, tag, false));
        }

        let payload = serde_json::to_vec(&merged)
            .map_err(|e| format!("序列化同步快照失败：{e}"))?;
        let rev = merged.get("rev").and_then(Value::as_u64).unwrap_or(1);
        let prev_tag = expected_etag.clone();
        match backend.put_snapshot(payload, expected_etag.as_deref(), rev, &merged_hash).await {
            Ok(new_tag) => {
                state.sync.mark_synced(target_id, &new_tag, &merged_hash, rev);
                // 新档写入成功 → 删旧档/旧消息，失败转待清理（只告警不阻塞）。
                let pending = backend.cleanup_after_put(prev_tag.as_deref()).await;
                state.sync.push_pending_cleanup(pending);
                return Ok((merged, new_tag, true));
            }
            Err(PutError::Conflict) => {
                // 乐观锁冲突：拉取远端最新版合并后重试
                if let Some((bytes, tag, _legacy)) = backend.fetch_snapshot().await? {
                    let parsed = serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_| json!({}));
                    let norm = normalize_incoming_snapshot(&parsed);
                    let candidate = merge_snapshots(&build_snapshot(state, Some(backend.secret())), &norm);
                    let last_rev = state.sync.snapshot_state().last_applied_rev;
                    if apply_snapshot_guarded(state, &candidate, Some(backend.secret()), last_rev).is_some() {
                        state.sync.mark_applied(candidate.get("rev").and_then(Value::as_u64).unwrap_or(0));
                    }
                    expected_etag = Some(tag);
                    remote_val = Some(norm);
                    continue;
                }
                expected_etag = None;
            }
            Err(PutError::Other(e)) => return Err(e),
        }
    }
    Err("云端快照并发冲突重试次数耗尽，稍后自动重试".to_string())
}

fn sync_error_json(state: &Arc<AppState>, backend: &str, err: String) -> Value {
    let p = state.sync.snapshot_state();
    json!({
        "ok": false,
        "error": err,
        "backend": backend,
        "authInvalid": p.auth_invalid,
        "status": if p.auth_invalid { "auth_invalid" } else { "error" },
        "failCount": p.fail_count,
        "nextRetryAt": p.next_retry_at,
    })
}

/// 唯一云端探测与同步执行入口（向导完成 / 设置页保存测试 / 启动与焦点校验 / 自动防抖上传共用）。
/// 未开启 `cloudSyncEnabled` 时对所有 mode 一律早退（不触网、不改 persist）。
pub async fn sync_cloud_core(state: &Arc<AppState>, want_target: &str, mode: SyncMode) -> Value {
    let _guard = state.sync.sync_lock.lock().await;
    let cfg = state.config();
    if cfg.get("cloudSyncEnabled").and_then(Value::as_bool) != Some(true) {
        return json!({"ok": false, "disabled": true, "error": "云同步未开启"});
    }
    let manual = !want_target.trim().is_empty();
    if manual { state.sync.clear_auth_invalid(); }
    let persist = state.sync.snapshot_state();
    let Some(target) = pick_target(&cfg, want_target, &persist.target_id) else {
        return json!({"ok": false, "unconfigured": true, "error": "尚未配置 R2 / S3 / Telegram 或 WebDAV 云端仓库"});
    };
    let target_id = target.id();
    let target_label = target.label();
    if auto_retry_blocked(&persist) && !manual {
        return json!({"ok": false, "backend": target_label, "authInvalid": true, "status": "auth_invalid",
            "error": "云端凭据失效（401/403），已停止自动重试；请重新登录或更新配置后再手动同步"});
    }
    let backend = match connect_backend(state, &cfg, &target).await {
        Ok(b) => b,
        Err(e) => { state.sync.mark_failed(&e); return sync_error_json(state, &target_label, e); }
    };
    // 先重试上次失败遗留的待清理项（只告警不阻塞）。
    let pending = state.sync.snapshot_state().pending_cleanup;
    if !pending.is_empty() {
        let remain = backend.retry_pending_cleanup(&pending).await;
        state.sync.set_pending_cleanup(remain);
    }
    if mode == SyncMode::Check && !persist.dirty && persist.target_id == target_id && !persist.last_etag.is_empty() {
        match backend.head_etag().await {
            Ok(Some(tag)) if tag == persist.last_etag => {
                state.sync.mark_checked(&target_id);
                return json!({"ok": true, "backend": target_label, "target": target_id, "changed": false, "skipped": true});
            }
            Ok(_) => {}
            Err(e) => { state.sync.mark_failed(&e); return sync_error_json(state, &target_label, e); }
        }
    }
    let fetched = match backend.fetch_snapshot().await {
        Ok(v) => v,
        Err(e) => { state.sync.mark_failed(&e); return sync_error_json(state, &target_label, e); }
    };
    let (created, changed, changed_domains_json, merged_doc, etag_out, uploaded) =
        match sync_fetched_remote(state, &backend, &target_id, &persist, fetched).await {
            Ok(v) => v,
            Err(e) => { state.sync.mark_failed(&e); return sync_error_json(state, &target_label, e); }
        };
    let mut patch = Map::new();
    patch.insert("lastCloudSyncAt".into(), json!(now_ms()));
    state.store.save_config(&patch);
    let (manga_n, anime_n) = count_summary(&merged_doc);
    json!({
        "ok": true, "backend": target_label, "target": target_id, "kind": target.kind(),
        "created": created, "pulled": !created, "uploaded": uploaded,
        "changed": changed, "changedDomains": changed_domains_json,
        "etag": etag_out, "updatedAt": now_ms(), "mangaCount": manga_n, "animeCount": anime_n,
    })
}

async fn sync_fetched_remote(
    state: &Arc<AppState>,
    backend: &RemoteBackend,
    target_id: &str,
    persist: &SyncPersist,
    fetched: Option<(Vec<u8>, String, bool)>,
) -> Result<(bool, bool, Value, Value, String, bool), String> {
    match fetched {
        None => match upload_with_merge(state, backend, target_id, None, None, false).await {
            Ok((doc, tag, up)) => Ok((true, false, json!([]), doc, tag, up)),
            Err(e) => Err(e),
        },
        Some((bytes, r_etag, from_legacy)) => {
            let parsed = serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_| json!({}));
            let remote_norm = normalize_incoming_snapshot(&parsed);
            let merged = merge_snapshots(&build_snapshot(state, Some(backend.secret())), &remote_norm);
            let applied = apply_snapshot_guarded(state, &merged, Some(backend.secret()), persist.last_applied_rev);
            let changed_domains = match applied {
                Some(rep) => {
                    state.sync.mark_applied(merged.get("rev").and_then(Value::as_u64).unwrap_or(0));
                    if r_etag != persist.last_etag || semantic_hash(&remote_norm) != persist.last_hash { rep.changed_domains } else { Vec::new() }
                }
                None => Vec::new(),
            };
            match upload_with_merge(state, backend, target_id, Some(r_etag), Some(remote_norm), from_legacy).await {
                Ok((doc, tag, up)) => {
                    let changed = !changed_domains.is_empty();
                    Ok((false, changed, json!(changed_domains), doc, tag, up))
                }
                Err(e) => Err(e),
            }
        }
    }
}

/// 启动后台自动落库与指数退避重试循环。未开启云同步时直接挂起等待配置变更。
pub fn spawn_sync_loop(state: Arc<AppState>) {
    tokio::spawn(async move {
        loop {
            let cfg = state.config();
            if cfg.get("cloudSyncEnabled").and_then(Value::as_bool) != Some(true) {
                state.sync.notify.notified().await;
                continue;
            }
            let p = state.sync.snapshot_state();
            if auto_retry_blocked(&p) {
                state.sync.notify.notified().await;
                continue;
            }
            if p.dirty {
                let due = p.debounce_until_ms.max(p.next_retry_at);
                let now = now_ms();
                if now >= due {
                    let res = sync_cloud_core(&state, "", SyncMode::Flush).await;
                    if res.get("unconfigured").and_then(Value::as_bool) == Some(true) {
                        // 未配置云端时等待配置变更再试
                        state.sync.notify.notified().await;
                        continue;
                    }
                    continue;
                }
                let wait_ms = (due - now).min(60_000).max(200);
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {},
                    _ = state.sync.notify.notified() => {},
                }
            } else {
                state.sync.notify.notified().await;
            }
        }
    });
}

/// 正常退出软件时的有界刷盘同步（最多阻塞 1.2s，且在窗口隐藏后执行）。未开启云同步直接返回。
pub fn flush_on_exit_blocking(state: &Arc<AppState>) {
    let cfg = state.config();
    if cfg.get("cloudSyncEnabled").and_then(Value::as_bool) != Some(true) {
        return;
    }
    if !state.sync.is_dirty() {
        return;
    }
    let st = Arc::clone(state);
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        if let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() {
            let _ = rt.block_on(async move {
                let _ = tokio::time::timeout(
                    Duration::from_millis(1200),
                    sync_cloud_core(&st, "", SyncMode::Flush),
                )
                .await;
            });
        }
        let _ = tx.send(());
    });
    let _ = rx.recv_timeout(Duration::from_millis(1350));
}

/// `GET /api/sync/status` —— 返回可用同步通道与当前同步状态。
pub async fn get_status(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config();
    let targets = list_targets(&cfg);
    let persist = state.sync.snapshot_state();
    axum::Json(json!({
        "ok": true,
        "ready": !targets.is_empty(),
        "enabled": cfg.get("cloudSyncEnabled").and_then(Value::as_bool) == Some(true),
        "targets": targets,
        "activeTarget": persist.target_id,
        "lastSyncAt": persist.last_sync_at.max(cfg.get("lastCloudSyncAt").and_then(Value::as_u64).unwrap_or(0)),
        "lastCheckAt": persist.last_check_at,
        "dirty": persist.dirty,
        "lastError": persist.last_error,
        "etag": persist.last_etag,
        "authInvalid": persist.auth_invalid,
        "status": if persist.auth_invalid { "auth_invalid" } else if persist.last_error.is_empty() { "ok" } else { "error" },
        "failCount": persist.fail_count,
        "nextRetryAt": persist.next_retry_at,
        "lastAppliedRev": persist.last_applied_rev,
    }))
    .into_response()
}

/// `POST /api/sync/cloud` —— 统一触发云端探测、增量合并与同步（向导 / 设置页 / 自动落库共用）。
pub async fn post_cloud_sync(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let want = s(body.get("target"));
    let mode = SyncMode::from_str(&s(body.get("mode")));
    let res = sync_cloud_core(&state, &want, mode).await;
    axum::Json(res).into_response()
}

/// 一键清除云端同步数据：按目标删除云端备份、旧版遗留文件/消息，并重置本地同步状态。
/// 不要求 `cloudSyncEnabled` 为 true（关闭后也能清云端）；删除尽力而为，失败项进 `warnings` 接口仍 ok。
pub async fn clear_cloud_core(state: &Arc<AppState>, want_target: &str) -> Value {
    let _guard = state.sync.sync_lock.lock().await;
    let cfg = state.config();
    let persist = state.sync.snapshot_state();
    let Some(target) = pick_target(&cfg, want_target, &persist.target_id) else {
        return json!({"ok": false, "error": "尚未配置云端同步仓库"});
    };
    let target_id = target.id();
    let target_label = target.label();
    let backend = match connect_backend(state, &cfg, &target).await {
        Ok(b) => b,
        Err(e) => {
            return json!({"ok": false, "error": e, "backend": target_label, "target": target_id});
        }
    };
    let (removed, warnings) = backend.clear_remote(&persist).await;
    state.sync.reset_after_clear();
    json!({
        "ok": true,
        "backend": target_label,
        "target": target_id,
        "removed": removed,
        "warnings": warnings,
    })
}

/// `POST /api/sync/clear` —— 一键清除云端同步数据（可选 `{target}` 指定仓库）。
pub async fn post_cloud_clear(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let want = s(body.get("target"));
    axum::Json(clear_cloud_core(&state, &want).await).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, HttpResponseWithHeaders, Hub, Transport};
    use crate::host::NullHost;
    use std::collections::HashMap;

    struct MemS3 {
        objects: Mutex<HashMap<String, (Vec<u8>, String)>>,
        seq: Mutex<u64>,
        puts: Mutex<usize>,
        gets: Mutex<usize>,
        heads: Mutex<usize>,
        force_conflict_once: Mutex<bool>,
        fail_delete: Mutex<bool>,
    }

    impl MemS3 {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                objects: Mutex::new(HashMap::new()),
                seq: Mutex::new(0),
                puts: Mutex::new(0),
                gets: Mutex::new(0),
                heads: Mutex::new(0),
                force_conflict_once: Mutex::new(false),
                fail_delete: Mutex::new(false),
            })
        }
    }

    impl Transport for MemS3 {
        fn send<'a>(&'a self, _req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            Box::pin(async { Ok(HttpResponse { status: 200, body: Vec::new() }) })
        }

        fn send_ex<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponseWithHeaders>> {
            let key = req.url.split("/mybucket/").nth(1).unwrap_or("").split('?').next().unwrap_or("").to_string();
            let mut objs = self.objects.lock().unwrap();
            if req.method == "HEAD" {
                *self.heads.lock().unwrap() += 1;
                if let Some((_, tag)) = objs.get(&key) {
                    let tag = tag.clone();
                    return Box::pin(async move {
                        Ok(HttpResponseWithHeaders { status: 200, headers: vec![("etag".into(), tag)], body: Vec::new() })
                    });
                }
                return Box::pin(async { Ok(HttpResponseWithHeaders { status: 404, headers: Vec::new(), body: Vec::new() }) });
            }
            if req.method == "GET" && req.url.contains("list-type=2") {
                let mut xml = String::from("<ListBucketResult><IsTruncated>false</IsTruncated>");
                for (k, (b, _)) in objs.iter() {
                    if k.starts_with(SYNC_HISTORY_PREFIX) {
                        xml.push_str(&format!("<Contents><Key>{k}</Key><Size>{}</Size></Contents>", b.len()));
                    }
                }
                xml.push_str("</ListBucketResult>");
                return Box::pin(async move {
                    Ok(HttpResponseWithHeaders { status: 200, headers: Vec::new(), body: xml.into_bytes() })
                });
            }
            if req.method == "GET" {
                *self.gets.lock().unwrap() += 1;
                if let Some((b, tag)) = objs.get(&key) {
                    let (b, tag) = (b.clone(), tag.clone());
                    return Box::pin(async move {
                        Ok(HttpResponseWithHeaders { status: 200, headers: vec![("etag".into(), tag)], body: b })
                    });
                }
                return Box::pin(async { Ok(HttpResponseWithHeaders { status: 404, headers: Vec::new(), body: Vec::new() }) });
            }
            if req.method == "PUT" {
                *self.puts.lock().unwrap() += 1;
                let mut fc = self.force_conflict_once.lock().unwrap();
                if *fc {
                    *fc = false;
                    return Box::pin(async { Ok(HttpResponseWithHeaders { status: 412, headers: Vec::new(), body: Vec::new() }) });
                }
                let if_match = req.headers.iter().find(|(k, _)| k == "if-match").map(|(_, v)| v.as_str());
                if let Some(want) = if_match {
                    if let Some((_, cur)) = objs.get(&key) {
                        if cur != want {
                            return Box::pin(async { Ok(HttpResponseWithHeaders { status: 412, headers: Vec::new(), body: Vec::new() }) });
                        }
                    }
                }
                let mut s = self.seq.lock().unwrap();
                *s += 1;
                let tag = format!("\"etag-{}\"", *s);
                objs.insert(key, (req.body, tag.clone()));
                return Box::pin(async move {
                    Ok(HttpResponseWithHeaders { status: 200, headers: vec![("etag".into(), tag)], body: Vec::new() })
                });
            }
            if req.method == "DELETE" {
                if *self.fail_delete.lock().unwrap() {
                    return Box::pin(async {
                        Ok(HttpResponseWithHeaders { status: 500, headers: Vec::new(), body: Vec::new() })
                    });
                }
                objs.remove(&key);
                return Box::pin(async { Ok(HttpResponseWithHeaders { status: 204, headers: Vec::new(), body: Vec::new() }) });
            }
            Box::pin(async { Ok(HttpResponseWithHeaders { status: 400, headers: Vec::new(), body: Vec::new() }) })
        }
    }

    fn s3_state_with(dir: &Path, mem: Arc<MemS3>, manga_root: &str, enabled: Option<bool>) -> Arc<AppState> {
        let mut cfg = json!({
            "mangaRoot": manga_root,
            "stores": [{
                "key": "r2", "label": "R2", "provider": "s3",
                "endpoint": "https://acc.r2.cloudflarestorage.com",
                "region": "auto", "bucket": "mybucket",
                "accessKey": "AK", "secretKey": "SK", "prefix": "mh"
            }],
            "defaultStore": "r2"
        });
        if let Some(e) = enabled {
            cfg["cloudSyncEnabled"] = json!(e);
        }
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        AppState::with_cloud(PathBuf::from("web"), dir.to_path_buf(), Arc::new(NullHost), Hub::with_transport(mem))
    }

    fn s3_state(dir: &Path, mem: Arc<MemS3>, manga_root: &str) -> Arc<AppState> {
        s3_state_with(dir, mem, manga_root, Some(true))
    }

    #[tokio::test]
    async fn disabled_optin_short_circuits_without_network() {
        let mem = MemS3::new();
        let d = std::env::temp_dir().join(format!("mh-sync-off-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let pc = s3_state_with(&d, mem.clone(), "D:/PC/Manga", None);
        let r = sync_cloud_core(&pc, "s3:r2", SyncMode::Auto).await;
        assert_eq!(r["ok"], false, "{r}");
        assert_eq!(r["disabled"], true, "{r}");
        assert_eq!(*mem.puts.lock().unwrap(), 0, "未开启绝不触网");
        assert_eq!(*mem.gets.lock().unwrap(), 0, "未开启绝不触网");
        assert!(!pc.sync.is_dirty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn first_connect_creates_and_second_pc_pulls_in_one_request() {
        let mem = MemS3::new();
        let d1 = std::env::temp_dir().join(format!("mh-sync-pc1-{}", std::process::id()));
        let d2 = std::env::temp_dir().join(format!("mh-sync-pc2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d1);
        let _ = std::fs::remove_dir_all(&d2);
        std::fs::create_dir_all(&d1).unwrap();
        std::fs::create_dir_all(&d2).unwrap();

        let pc1 = s3_state(&d1, mem.clone(), "D:/PC1/Manga");
        pc1.store.save_config(&json!({"look": {"tone": "dark", "accent": "#00e07a"}}).as_object().cloned().unwrap());
        pc1.store.set_progress(json!({"bookId": "b1", "page": 24, "total": 100, "at": "2026-12-14T10:00:00Z"}).as_object().unwrap());

        // PC1 首次接入：云端无快照 -> 建档上传
        let r1 = sync_cloud_core(&pc1, "s3:r2", SyncMode::Auto).await;
        assert_eq!(r1["ok"], true, "{r1}");
        assert_eq!(r1["created"], true);

        // PC2 换电脑接入：只发 1 次 GET 请求拉取并合并
        let gets_before = *mem.gets.lock().unwrap();
        let pc2 = s3_state(&d2, mem.clone(), "E:/PC2/Manga");
        let r2 = sync_cloud_core(&pc2, "s3:r2", SyncMode::Auto).await;
        assert_eq!(r2["ok"], true, "{r2}");
        assert_eq!(r2["pulled"], true);
        assert_eq!(*mem.gets.lock().unwrap() - gets_before, 1, "换电脑接入只发 1 次 GET");
        assert_eq!(pc2.store.config()["mangaRoot"], "E:/PC2/Manga", "本机盘符不被覆盖");
        assert_eq!(pc2.store.config()["look"]["accent"], "#00e07a");
        assert_eq!(pc2.store.progress()["progress"]["b1"]["page"], 24);

        // Check 模式只发 1 次 HEAD（0 次 GET）
        let gets_check = *mem.gets.lock().unwrap();
        let rc = sync_cloud_core(&pc2, "s3:r2", SyncMode::Check).await;
        assert_eq!(rc["skipped"], true, "{rc}");
        assert_eq!(*mem.gets.lock().unwrap(), gets_check);

        // 模拟 If-Match 412 乐观锁冲突：自动拉取重合并并重传
        *mem.force_conflict_once.lock().unwrap() = true;
        pc2.store.set_progress(json!({"bookId": "b2", "page": 5, "total": 20, "at": "2026-12-14T11:00:00Z"}).as_object().unwrap());
        pc2.sync.mark_dirty(true);
        let r_retry = sync_cloud_core(&pc2, "s3:r2", SyncMode::Flush).await;
        assert_eq!(r_retry["ok"], true, "{r_retry}");
        assert_eq!(pc2.store.progress()["progress"]["b2"]["page"], 5);

        let _ = std::fs::remove_dir_all(&d1);
        let _ = std::fs::remove_dir_all(&d2);
    }

    fn fresh_sync_runtime(tag: &str) -> (SyncRuntime, PathBuf) {
        let dir = std::env::temp_dir().join(format!("mh-sync-rt-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        (SyncRuntime::new(&dir), dir)
    }

    #[test]
    fn disable_clears_dirty_but_keeps_etag_and_sync_time() {
        let (rt, dir) = fresh_sync_runtime("disable");
        rt.mark_synced("s3:r2", "etag-1", "hash-1", 5);
        rt.mark_dirty(true);
        assert!(rt.is_dirty());
        rt.disable();
        let p = rt.snapshot_state();
        assert!(!p.dirty, "关闭后应清 dirty");
        assert_eq!(p.dirty_since_ms, 0);
        assert_eq!(p.debounce_until_ms, 0);
        assert_eq!(p.next_retry_at, 0);
        assert_eq!(p.last_etag, "etag-1", "保留 last_etag 便于再开启增量");
        assert!(p.last_sync_at > 0, "保留 last_sync_at");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_mode_head_error_sets_backoff() {
        let (rt, dir) = fresh_sync_runtime("head");
        let b1 = rt.mark_failed("HEAD https://example/r2 500 Internal Server Error");
        let p1 = rt.snapshot_state();
        assert_eq!(p1.fail_count, 1, "HEAD 失败也必须计退避");
        assert!(b1 >= BASE_RETRY_MS);
        let b2 = rt.mark_failed("HEAD https://example/r2 500 Internal Server Error");
        let p2 = rt.snapshot_state();
        assert_eq!(p2.fail_count, 2);
        assert!(b2 > b1, "连续失败退避递增 b1={b1} b2={b2}");
        assert!(p2.next_retry_at >= p1.next_retry_at);
        assert!(!p2.last_error.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn auth_401_stops_auto_retry() {
        let (rt, dir) = fresh_sync_runtime("auth");
        rt.mark_failed("HTTP 401 Unauthorized");
        let p = rt.snapshot_state();
        assert!(p.auth_invalid, "401 应进入凭据失效终态");
        assert!(auto_retry_blocked(&p));
        rt.mark_dirty(true);
        assert!(auto_retry_blocked(&rt.snapshot_state()), "dirty 不应解除 401 终态");
        rt.clear_auth_invalid();
        assert!(!auto_retry_blocked(&rt.snapshot_state()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rate_429_respects_retry_after() {
        let (rt, dir) = fresh_sync_runtime("rate");
        let b = rt.mark_failed("HTTP 429 Too Many Requests; Retry-After: 120");
        let p = rt.snapshot_state();
        assert!(b >= 120_000, "应遵守 Retry-After 而不是固定 30s backoff={b}");
        assert!(p.next_retry_at >= now_ms().saturating_add(120_000));
        assert!(!p.auth_invalid);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_tg_mid_reads_message_id() {
        assert_eq!(parse_tg_mid(Some("tg:42:fileU")), Some(42));
        assert_eq!(parse_tg_mid(Some("tg:0:fileU")), None, "0 表示没有 message_id");
        assert_eq!(parse_tg_mid(None), None);
        assert_eq!(parse_tg_mid(Some("garbage")), None);
    }

    #[test]
    fn tg_caption_has_use_tag_rev_and_sha() {
        let cap = tg_caption(7, "abcdef1234567890");
        assert!(cap.contains("MangaNest 云同步备份"), "{cap}");
        assert!(cap.contains(TG_CAPTION_TAG), "{cap}");
        assert!(cap.contains("rev=7"), "{cap}");
        assert!(cap.contains("sha=abcdef123456"), "{cap}");
        assert!(TG_DOC_NAME.ends_with(".zip"), "单文档应为 zip");
        assert!(SYNC_OBJ_KEY.ends_with(".json"));
    }

    #[test]
    fn s3_chinese_key_uri_encoded() {
        let enc = mh_core::sigv4::uri_encode(SYNC_OBJ_KEY, true);
        assert!(enc.starts_with("MangaNest-"), "{enc}");
        assert!(enc.ends_with(".json"), "{enc}");
        assert!(enc.contains("%E4%BA%91"), "云 应百分号编码：{enc}");
        assert!(!enc.contains('云'), "中文键必须被 uri_encode：{enc}");
    }

    #[test]
    fn tg_bundle_pack_unpack_roundtrip() {
        let src = std::env::temp_dir().join(format!("mh-bundle-src-{}", std::process::id()));
        let dst = std::env::temp_dir().join(format!("mh-bundle-dst-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dst);
        std::fs::create_dir_all(src.join("anime_covers")).unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        std::fs::write(src.join("anime_covers").join("a.jpg"), b"COVERBYTES").unwrap();
        let snapshot = br#"{"rev":3,"progress":{}}"#.to_vec();

        let zip_bytes = pack_tg_bundle(&src, &snapshot);
        // 确认是有效 zip 且含 snapshot.json 与封面
        {
            let mut zr = zip::ZipArchive::new(std::io::Cursor::new(&zip_bytes)).expect("应生成 zip");
            let names: Vec<String> = (0..zr.len()).map(|i| zr.by_index(i).unwrap().name().to_string()).collect();
            assert!(names.contains(&"snapshot.json".to_string()), "{names:?}");
            assert!(names.contains(&"covers/anime_covers/a.jpg".to_string()), "{names:?}");
        }
        let got = unpack_tg_bundle(&dst, &zip_bytes).expect("应能解开");
        assert_eq!(got, snapshot, "快照字节应原样取回");
        assert_eq!(std::fs::read(dst.join("anime_covers").join("a.jpg")).unwrap(), b"COVERBYTES", "封面应解包到本地");
        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dst);
    }

    #[tokio::test]
    async fn pending_cleanup_keeps_other_backend_descriptors() {
        let be = RemoteBackend::WebDav {
            mount: webdav::Mount {
                id: "x".into(),
                name: "x".into(),
                url: "http://127.0.0.1:9".into(),
                username: String::new(),
                password: String::new(),
                kind: "manga".into(),
            },
            proxy: String::new(),
            secret: String::new(),
        };
        let items = vec!["s3:foo".to_string(), "tg:5".to_string()];
        let remain = be.retry_pending_cleanup(&items).await;
        assert_eq!(remain, items, "非本通道的待清理项应原样保留");
    }

    #[test]
    fn ordered_clear_keys_new_then_legacy_then_history() {
        let keys = ordered_clear_keys(vec![
            "manganest-sync/history/a.json".to_string(),
            SYNC_OBJ_KEY.to_string(),
            "manganest-sync/history/b.json".to_string(),
        ]);
        assert_eq!(keys[0], SYNC_OBJ_KEY, "先删新单对象");
        assert_eq!(keys[1], SYNC_OBJ_KEY_LEGACY, "再删旧固定键");
        assert_eq!(keys[2], "manganest-sync/history/a.json");
        assert_eq!(keys[3], "manganest-sync/history/b.json");
        assert_eq!(keys.len(), 4, "新键重复项应去重：{keys:?}");
    }

    #[test]
    fn tg_clear_ids_dedups_and_handles_no_record() {
        let ids = tg_clear_ids("tg:42:fileU", 42, Some(99));
        assert_eq!(ids, vec![42, 99], "etag/记录/置顶去重合并：{ids:?}");
        assert!(tg_clear_ids("", 0, None).is_empty(), "无记录时无消息可删");
        assert!(tg_clear_ids("garbage", 0, None).is_empty());
        assert!(
            TG_LEGACY_COVERS_WARNING.contains("手动删一次"),
            "{TG_LEGACY_COVERS_WARNING}"
        );
    }

    fn fresh_clear_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-sync-clear-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[tokio::test]
    async fn clear_resets_persist_keeps_enabled_and_removes_objects() {
        let mem = MemS3::new();
        let d = fresh_clear_dir("reset");
        let pc = s3_state(&d, mem.clone(), "D:/PC/Manga");
        // 预置一条旧历史对象，验证会被列出并删除
        mem.objects.lock().unwrap().insert(
            format!("{SYNC_HISTORY_PREFIX}old.json"),
            (b"{}".to_vec(), "\"h\"".to_string()),
        );
        // 制造脏状态与已同步标记
        pc.sync.mark_synced("s3:r2", "tg:7:fileU", "hash-1", 5);
        pc.sync.mark_dirty(true);
        assert!(pc.sync.is_dirty());

        let r = clear_cloud_core(&pc, "s3:r2").await;
        assert_eq!(r["ok"], true, "{r}");
        let removed: Vec<String> = r["removed"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert!(removed.contains(&format!("s3:{SYNC_OBJ_KEY}")), "删新键：{removed:?}");
        assert!(removed.contains(&format!("s3:{SYNC_OBJ_KEY_LEGACY}")), "删旧键：{removed:?}");
        assert!(
            removed.contains(&format!("s3:{SYNC_HISTORY_PREFIX}old.json")),
            "删旧历史：{removed:?}"
        );

        let p = pc.sync.snapshot_state();
        assert!(!p.dirty, "清完 dirty=false");
        assert_eq!(p.dirty_since_ms, 0);
        assert_eq!(p.debounce_until_ms, 0);
        assert_eq!(p.next_retry_at, 0);
        assert_eq!(p.last_sync_at, 0);
        assert_eq!(p.last_check_at, 0);
        assert_eq!(p.last_etag, "");
        assert_eq!(p.last_hash, "");
        assert_eq!(p.last_rev, 0);
        assert_eq!(p.last_applied_rev, 0);
        assert_eq!(p.last_tg_message_id, 0);
        assert!(p.pending_cleanup.is_empty());
        assert_eq!(
            pc.store.config().get("cloudSyncEnabled").and_then(Value::as_bool),
            Some(true),
            "保留用户 opt-in 选择"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn clear_delete_failure_goes_to_warnings_but_ok() {
        let mem = MemS3::new();
        *mem.fail_delete.lock().unwrap() = true;
        let d = fresh_clear_dir("fail");
        let pc = s3_state(&d, mem.clone(), "D:/PC/Manga");
        let r = clear_cloud_core(&pc, "s3:r2").await;
        assert_eq!(r["ok"], true, "删除失败接口仍 ok：{r}");
        assert!(
            !r["warnings"].as_array().unwrap().is_empty(),
            "删除失败应进 warnings：{r}"
        );
        assert_eq!(
            r["removed"].as_array().unwrap().len(),
            0,
            "全部删除失败时 removed 为空：{r}"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn clear_unconfigured_returns_error() {
        let mem = MemS3::new();
        let d = fresh_clear_dir("unconf");
        let cfg = json!({"mangaRoot": "D:/PC/Manga"});
        std::fs::write(d.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let pc = AppState::with_cloud(
            PathBuf::from("web"),
            d.to_path_buf(),
            Arc::new(NullHost),
            Hub::with_transport(mem),
        );
        let r = clear_cloud_core(&pc, "").await;
        assert_eq!(r["ok"], false, "{r}");
        assert_eq!(r["error"], "尚未配置云端同步仓库", "{r}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
