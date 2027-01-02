use super::*;

pub(super) fn unpack_tg_covers(data_dir: &Path, zip_bytes: &[u8]) {
    if zip_bytes.is_empty() || zip_bytes.len() > TG_COVER_MAX_BYTES + 1024 * 1024 {
        return;
    }
    let Ok(mut zr) = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)) else {
        return;
    };
    for i in 0..zr.len() {
        let Ok(mut f) = zr.by_index(i) else { continue };
        let name = f.name().replace('\\', "/");
        if name.contains("..") || (!name.starts_with("anime_covers/") && !name.starts_with("favcover/")) {
            continue;
        }
        let Some((dir_tag, file_name)) = name.split_once('/') else { continue };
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
}

/// 远端封面包需要下载解包的条件：有 fileId 且 hash 与当前记录不同；返回 `(fileId, sha256)`。
pub(super) fn tg_cover_remote_to_apply(
    remote_pack: Option<&Value>,
    cur_hash: &str,
) -> Option<(String, String)> {
    let pack = remote_pack?;
    let fid = s(pack.get("fileId"));
    let r_hash = s(pack.get("sha256"));
    if fid.is_empty() || r_hash == cur_hash {
        return None;
    }
    Some((fid, r_hash))
}

/// 本地打包 hash 与已同步记录不同才需要上传，避免并发任务重复上传同一 zip。
pub(super) fn tg_cover_needs_upload(hash: &str, cur_hash: &str) -> bool {
    hash != cur_hash
}

pub(super) fn schedule_tg_cover_sync(state: Arc<AppState>, row: Map<String, Value>, remote_pack: Option<Value>) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let _guard = state.sync.cover_sync_lock.lock().await;
        let cfg = state.config();
        let tr = state.cloud.transport(&cfg, 45).await;
        let Ok(drv) = TgDriver::from_row(&cfg, &row, tr) else { return };
        // 拿到串行锁后重新读取最新状态，后到任务能看到前一个任务已更新的 hash 并跳过。
        let cur = state.sync.snapshot_state();

        if let Some((fid, r_hash)) = tg_cover_remote_to_apply(remote_pack.as_ref(), &cur.cover_pack_hash) {
            if let Ok(bytes) = drv.client().fetch(&fid).await {
                let data_dir = state.data_dir.clone();
                let _ = tokio::task::spawn_blocking(move || unpack_tg_covers(&data_dir, &bytes)).await;
                state.sync.update_cover_pack(&r_hash, &fid);
                return;
            }
        }

        let data_dir = state.data_dir.clone();
        let packed = tokio::task::spawn_blocking(move || pack_tg_covers(&data_dir))
            .await
            .ok()
            .flatten();
        if let Some((zip_bytes, hash)) = packed {
            let latest = state.sync.snapshot_state();
            if tg_cover_needs_upload(&hash, &latest.cover_pack_hash) {
                let cap = format!("[manganest-sync-covers] sha={}", &hash[..hash.len().min(12)]);
                if let Ok(sent) = drv.client().send_document(drv.channel(), TG_COVER_PACK_NAME, zip_bytes, &cap).await {
                    state.sync.update_cover_pack(&hash, &sent.file_id);
                }
            }
        }
    });
}

pub(super) fn attach_tg_cover_meta(state: &SyncRuntime, doc: &mut Value, is_tg: bool) {
    if !is_tg {
        return;
    }
    let st = state.snapshot_state();
    if !st.cover_pack_file_id.is_empty() && !st.cover_pack_hash.is_empty() {
        if let Some(o) = doc.as_object_mut() {
            o.insert(
                "tgCoverPack".into(),
                json!({
                    "fileId": st.cover_pack_file_id,
                    "sha256": st.cover_pack_hash,
                }),
            );
        }
    }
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
    mut prev_remote_bytes: Vec<u8>,
    mut remote_val: Option<Value>,
) -> Result<(Value, String, bool), String> {
    let is_tg = matches!(backend, RemoteBackend::Tg { .. });
    for attempt in 0..3 {
        let local = build_snapshot(state, Some(backend.secret()));
        let mut merged = match &remote_val {
            Some(r) => merge_snapshots(&local, r),
            None => local,
        };
        attach_tg_cover_meta(&state.sync, &mut merged, is_tg);
        let merged_hash = semantic_hash(&merged);
        let remote_hash = remote_val.as_ref().map(semantic_hash).unwrap_or_default();
        let need_upload = remote_val.is_none()
            || merged_hash != remote_hash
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
        if !prev_remote_bytes.is_empty() {
            backend.save_history(&prev_remote_bytes, rev.saturating_sub(1)).await;
        }
        match backend.put_snapshot(payload, expected_etag.as_deref(), rev, &merged_hash).await {
            Ok(new_tag) => {
                state.sync.mark_synced(target_id, &new_tag, &merged_hash, rev);
                return Ok((merged, new_tag, true));
            }
            Err(PutError::Conflict) => {
                // 乐观锁冲突：拉取远端最新版合并后重试
                if let Some((bytes, tag)) = backend.fetch_snapshot().await? {
                    let parsed = serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_| json!({}));
                    let norm = normalize_incoming_snapshot(&parsed);
                    let candidate = merge_snapshots(&build_snapshot(state, Some(backend.secret())), &norm);
                    let last_rev = state.sync.snapshot_state().last_applied_rev;
                    if apply_snapshot_guarded(state, &candidate, Some(backend.secret()), last_rev).is_some() {
                        state.sync.mark_applied(candidate.get("rev").and_then(Value::as_u64).unwrap_or(0));
                    }
                    expected_etag = Some(tag);
                    prev_remote_bytes = bytes;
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
pub async fn sync_cloud_core(state: &Arc<AppState>, want_target: &str, mode: SyncMode) -> Value {
    let _guard = state.sync.sync_lock.lock().await;
    let cfg = state.config();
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
    let (created, changed, changed_domains_json, merged_doc, remote_pack, etag_out, uploaded) =
        match sync_fetched_remote(state, &backend, &target_id, &persist, fetched).await {
            Ok(v) => v,
            Err(e) => { state.sync.mark_failed(&e); return sync_error_json(state, &target_label, e); }
        };
    if let SyncTarget::Telegram(row) = &target {
        schedule_tg_cover_sync(Arc::clone(state), row.clone(), remote_pack);
    }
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
    fetched: Option<(Vec<u8>, String)>,
) -> Result<(bool, bool, Value, Value, Option<Value>, String, bool), String> {
    match fetched {
        None => match upload_with_merge(state, backend, target_id, None, Vec::new(), None).await {
            Ok((doc, tag, up)) => Ok((true, false, json!([]), doc, None, tag, up)),
            Err(e) => Err(e),
        },
        Some((bytes, r_etag)) => {
            let parsed = serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_| json!({}));
            let remote_norm = normalize_incoming_snapshot(&parsed);
            let merged = merge_snapshots(&build_snapshot(state, Some(backend.secret())), &remote_norm);
            let applied = apply_snapshot_guarded(state, &merged, Some(backend.secret()), persist.last_applied_rev);
            let r_pack = remote_norm.get("tgCoverPack").cloned();
            let changed_domains = match applied {
                Some(rep) => {
                    state.sync.mark_applied(merged.get("rev").and_then(Value::as_u64).unwrap_or(0));
                    if r_etag != persist.last_etag || semantic_hash(&remote_norm) != persist.last_hash { rep.changed_domains } else { Vec::new() }
                }
                None => Vec::new(),
            };
            match upload_with_merge(state, backend, target_id, Some(r_etag), bytes, Some(remote_norm)).await {
                Ok((doc, tag, up)) => {
                    let changed = !changed_domains.is_empty();
                    Ok((false, changed, json!(changed_domains), doc, r_pack, tag, up))
                }
                Err(e) => Err(e),
            }
        }
    }
}

/// 启动后台自动落库与指数退避重试循环。
pub fn spawn_sync_loop(state: Arc<AppState>) {
    tokio::spawn(async move {
        loop {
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

/// 正常退出软件时的有界刷盘同步（最多阻塞 1.2s，且在窗口隐藏后执行）。
pub fn flush_on_exit_blocking(state: &Arc<AppState>) {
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
                objs.remove(&key);
                return Box::pin(async { Ok(HttpResponseWithHeaders { status: 204, headers: Vec::new(), body: Vec::new() }) });
            }
            Box::pin(async { Ok(HttpResponseWithHeaders { status: 400, headers: Vec::new(), body: Vec::new() }) })
        }
    }

    fn s3_state(dir: &Path, mem: Arc<MemS3>, manga_root: &str) -> Arc<AppState> {
        let cfg = json!({
            "mangaRoot": manga_root,
            "stores": [{
                "key": "r2", "label": "R2", "provider": "s3",
                "endpoint": "https://acc.r2.cloudflarestorage.com",
                "region": "auto", "bucket": "mybucket",
                "accessKey": "AK", "secretKey": "SK", "prefix": "mh"
            }],
            "defaultStore": "r2"
        });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        AppState::with_cloud(PathBuf::from("web"), dir.to_path_buf(), Arc::new(NullHost), Hub::with_transport(mem))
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
    fn cover_sync_dedupe_decisions() {
        let pack = json!({"fileId": "f1", "sha256": "h1"});
        assert_eq!(
            tg_cover_remote_to_apply(Some(&pack), "h0"),
            Some(("f1".to_string(), "h1".to_string())),
            "远端包 hash 不同且 fileId 非空应下载"
        );
        assert_eq!(tg_cover_remote_to_apply(Some(&pack), "h1"), None, "同 hash 不重复下载");
        assert_eq!(tg_cover_remote_to_apply(None, "h0"), None);
        let no_fid = json!({"fileId": "", "sha256": "h1"});
        assert_eq!(tg_cover_remote_to_apply(Some(&no_fid), "h0"), None);

        assert!(tg_cover_needs_upload("h2", "h1"));
        assert!(!tg_cover_needs_upload("h1", "h1"), "同 hash 不重复上传");
    }

    #[tokio::test]
    async fn cover_sync_lock_serializes_same_hash_to_one_upload() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (rt, dir) = fresh_sync_runtime("cover-serial");
        let rt = Arc::new(rt);
        let uploads = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let hash = "cover-hash-1";
        let mut handles = Vec::new();
        for _ in 0..2 {
            let rt = Arc::clone(&rt);
            let uploads = Arc::clone(&uploads);
            let barrier = Arc::clone(&barrier);
            handles.push(tokio::spawn(async move {
                barrier.wait().await;
                let _guard = rt.cover_sync_lock.lock().await;
                tokio::task::yield_now().await;
                let cur = rt.snapshot_state();
                if tg_cover_needs_upload(hash, &cur.cover_pack_hash) {
                    uploads.fetch_add(1, Ordering::SeqCst);
                    rt.update_cover_pack(hash, "file-1");
                }
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(uploads.load(Ordering::SeqCst), 1, "并发触发同一 hash 只上传一次");
        assert_eq!(rt.snapshot_state().cover_pack_hash, hash);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

