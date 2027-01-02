use super::*;

pub(super) const SYNC_OBJ_KEY: &str = "manganest-sync/snapshot.json";

pub(super) const SYNC_HISTORY_PREFIX: &str = "manganest-sync/history/";

pub(super) const SYNC_HISTORY_KEEP: usize = 3;

pub(super) const S3_SYNC_BUDGET_BYTES: u64 = 95 * 1024 * 1024;

pub(super) const TG_DOC_NAME: &str = "manganest-sync-snapshot.json";

pub(super) const TG_CAPTION_TAG: &str = "[manganest-sync]";

pub(super) const TG_COVER_PACK_NAME: &str = "manganest-sync-covers.zip";

pub(super) const TG_COVER_MAX_BYTES: usize = 30 * 1024 * 1024;

pub(super) const DEBOUNCE_MS: u64 = 20_000;

pub(super) const MAX_WAIT_MS: u64 = 120_000;

pub(super) const BASE_RETRY_MS: u64 = 30_000;

pub(super) const MAX_RETRY_MS: u64 = 600_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncMode {
    Auto,
    Check,
    Flush,
}

impl SyncMode {
    pub(super) fn from_str(v: &str) -> Self {
        match v.trim().to_lowercase().as_str() {
            "check" => Self::Check,
            "flush" | "push" => Self::Flush,
            _ => Self::Auto,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPersist {
    pub dirty: bool,
    pub dirty_since_ms: u64,
    pub debounce_until_ms: u64,
    pub last_sync_at: u64,
    pub last_check_at: u64,
    pub last_etag: String,
    pub last_hash: String,
    pub last_rev: u64,
    pub target_id: String,
    pub fail_count: u32,
    pub next_retry_at: u64,
    pub last_error: String,
    pub cover_pack_hash: String,
    pub cover_pack_file_id: String,
    #[serde(default)]
    pub last_applied_rev: u64,
    #[serde(default)]
    pub auth_invalid: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SyncErrorClass {
    Auth,
    Rate,
    Network,
}

/// 按错误状态码分流：401/403 凭据失效、429 限流（解析 Retry-After）、其余网络/服务错误。
pub(super) fn classify_sync_error(err: &str) -> SyncErrorClass {
    let lower = err.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
        || lower.contains("credential")
        || lower.contains("凭据")
    {
        return SyncErrorClass::Auth;
    }
    if lower.contains("429")
        || lower.contains("too many requests")
        || lower.contains("rate limit")
        || lower.contains("throttl")
    {
        return SyncErrorClass::Rate;
    }
    SyncErrorClass::Network
}

/// 从错误文本提取 Retry-After 秒数并换算毫秒。
pub(super) fn retry_after_ms(err: &str) -> Option<u64> {
    let lower = err.to_ascii_lowercase();
    let idx = lower.find("retry-after")?;
    let rest = &err[idx + "retry-after".len()..];
    let digits: String = rest
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let secs: u64 = digits.parse().ok()?;
    if secs == 0 {
        return None;
    }
    Some(secs.saturating_mul(1000))
}

pub(super) fn auto_retry_blocked(p: &SyncPersist) -> bool {
    p.auth_invalid
}

pub struct SyncRuntime {
    pub(super) state_path: PathBuf,
    pub(super) inner: Mutex<SyncPersist>,
    pub(super) sync_lock: AsyncMutex<()>,
    pub(super) cover_sync_lock: AsyncMutex<()>,
    pub(super) notify: Notify,
}

pub(super) fn now_ms() -> u64 {
    (now_secs_f64() * 1000.0) as u64
}

impl SyncRuntime {
    pub fn new(data_dir: &Path) -> Self {
        let state_path = data_dir.join("sync_state.json");
        let persist = std::fs::read(&state_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<SyncPersist>(&b).ok())
            .unwrap_or_default();
        Self {
            state_path,
            inner: Mutex::new(persist),
            sync_lock: AsyncMutex::new(()),
            cover_sync_lock: AsyncMutex::new(()),
            notify: Notify::new(),
        }
    }

    pub(super) fn save_locked(&self, p: &SyncPersist) {
        if let Ok(v) = serde_json::to_value(p) {
            if let Err(e) = atomic_json(&self.state_path, &v, Some(1)) {
                tracing::warn!(path = %self.state_path.display(), error = %e, "写 sync_state.json 失败");
            }
        }
    }

    pub fn snapshot_state(&self) -> SyncPersist {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn is_dirty(&self) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).dirty
    }

    /// 标记本地有新改动；`immediate = false` 走 20s 防抖 + 120s 兜底，`true` 立即唤醒同步。
    pub fn mark_dirty(&self, immediate: bool) {
        let now = now_ms();
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.dirty = true;
            if g.dirty_since_ms == 0 {
                g.dirty_since_ms = now;
            }
            let deadline = if immediate {
                now
            } else {
                now.saturating_add(DEBOUNCE_MS)
                    .min(g.dirty_since_ms.saturating_add(MAX_WAIT_MS))
            };
            g.debounce_until_ms = deadline;
            if immediate {
                g.next_retry_at = 0;
            }
            self.save_locked(&g);
        }
        self.notify.notify_one();
    }

    pub(super) fn mark_synced(&self, target_id: &str, etag: &str, hash: &str, rev: u64) {
        let now = now_ms();
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.dirty = false;
        g.dirty_since_ms = 0;
        g.debounce_until_ms = 0;
        g.last_sync_at = now;
        g.last_check_at = now;
        g.last_etag = etag.to_string();
        g.last_hash = hash.to_string();
        g.last_rev = rev;
        g.target_id = target_id.to_string();
        g.fail_count = 0;
        g.next_retry_at = 0;
        g.last_error.clear();
        g.auth_invalid = false;
        if rev > g.last_applied_rev {
            g.last_applied_rev = rev;
        }
        self.save_locked(&g);
    }

    pub(super) fn mark_checked(&self, target_id: &str) {
        let now = now_ms();
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.last_check_at = now;
        if !target_id.is_empty() {
            g.target_id = target_id.to_string();
        }
        self.save_locked(&g);
    }

    pub(super) fn mark_failed(&self, err: &str) -> u64 {
        let now = now_ms();
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.fail_count = g.fail_count.saturating_add(1).min(10);
        let shift = g.fail_count.saturating_sub(1).min(5);
        let exp = BASE_RETRY_MS.saturating_mul(1u64 << shift).min(MAX_RETRY_MS);
        let class = classify_sync_error(err);
        let backoff = match class {
            SyncErrorClass::Auth => {
                g.auth_invalid = true;
                MAX_RETRY_MS
            }
            SyncErrorClass::Rate => {
                let ra = retry_after_ms(err).unwrap_or(0);
                let wait = if ra > 0 {
                    ra.saturating_add((ra / 10).max(1_000))
                } else {
                    exp.saturating_add(BASE_RETRY_MS / 3)
                };
                wait.min(24 * 3_600_000)
            }
            SyncErrorClass::Network => exp,
        };
        g.next_retry_at = now.saturating_add(backoff);
        g.last_error = err.chars().take(200).collect();
        self.save_locked(&g);
        backoff
    }

    pub(super) fn mark_applied(&self, rev: u64) {
        if rev == 0 {
            return;
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if rev > g.last_applied_rev {
            g.last_applied_rev = rev;
            self.save_locked(&g);
        }
    }

    /// 显式配置变更/手动触发时解除 401 终态；自动循环仍被 `auto_retry_blocked` 挡住。
    pub(super) fn clear_auth_invalid(&self) {
        let changed = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.auth_invalid {
                g.auth_invalid = false;
                g.fail_count = 0;
                g.next_retry_at = 0;
                g.last_error.clear();
                self.save_locked(&g);
                true
            } else {
                false
            }
        };
        if changed {
            self.notify.notify_one();
        }
    }

    pub(super) fn update_cover_pack(&self, hash: &str, file_id: &str) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.cover_pack_hash = hash.to_string();
        g.cover_pack_file_id = file_id.to_string();
        self.save_locked(&g);
    }
}

pub(super) enum SyncTarget {
    S3(Map<String, Value>),
    Telegram(Map<String, Value>),
    WebDav(webdav::Mount),
}

impl SyncTarget {
    pub(super) fn id(&self) -> String {
        match self {
            Self::S3(r) => format!("s3:{}", s(r.get("key"))),
            Self::Telegram(r) => format!("tg:{}", s(r.get("key"))),
            Self::WebDav(m) => format!("webdav:{}", m.id),
        }
    }

    pub(super) fn label(&self) -> String {
        match self {
            Self::S3(r) => format!("S3/R2 · {}", s(r.get("label"))),
            Self::Telegram(r) => format!("Telegram · {}", s(r.get("label"))),
            Self::WebDav(m) => format!("WebDAV · {}", m.name),
        }
    }

    pub(super) fn kind(&self) -> &'static str {
        match self {
            Self::S3(_) => "s3",
            Self::Telegram(_) => "telegram",
            Self::WebDav(_) => "webdav",
        }
    }
}

pub(super) fn s3_valid(r: &Map<String, Value>) -> bool {
    let ep = s(r.get("endpoint"));
    let bk = s(r.get("bucket"));
    let ak = s(r.get("accessKey"));
    let sk = s(r.get("secretKey"));
    let cf = s(r.get("cfToken"));
    s(r.get("provider")) == "s3"
        && !ep.is_empty()
        && !bk.is_empty()
        && ((!ak.is_empty() && !sk.is_empty()) || !cf.is_empty())
}

pub(super) fn tg_valid(r: &Map<String, Value>) -> bool {
    s(r.get("provider")) != "s3" && !s(r.get("botToken")).is_empty() && !s(r.get("chatId")).is_empty()
}

pub(super) fn target_by_id(cfg: &Map<String, Value>, id: &str) -> Option<SyncTarget> {
    if let Some(wd_id) = id.strip_prefix("webdav:") {
        return webdav::mounts_from_cfg(cfg)
            .into_iter()
            .find(|m| m.id == wd_id)
            .map(SyncTarget::WebDav);
    }
    let stores = mh_core::store::normalize_stores(cfg);
    if let Some(key) = id.strip_prefix("s3:") {
        return stores.into_iter().find(|r| s(r.get("key")) == key && s3_valid(r)).map(SyncTarget::S3);
    }
    if let Some(key) = id.strip_prefix("tg:") {
        return stores.into_iter().find(|r| s(r.get("key")) == key && tg_valid(r)).map(SyncTarget::Telegram);
    }
    None
}

pub(super) fn pick_target(cfg: &Map<String, Value>, want: &str, saved_id: &str) -> Option<SyncTarget> {
    if !want.trim().is_empty() {
        if let Some(t) = target_by_id(cfg, want.trim()) {
            return Some(t);
        }
    }
    if !saved_id.is_empty() {
        if let Some(t) = target_by_id(cfg, saved_id) {
            return Some(t);
        }
    }
    let stores = mh_core::store::normalize_stores(cfg);
    let def = s(cfg.get("defaultStore"));
    if !def.is_empty() {
        if let Some(row) = stores.iter().find(|r| s(r.get("key")) == def) {
            if s3_valid(row) {
                return Some(SyncTarget::S3(row.clone()));
            }
            if tg_valid(row) {
                return Some(SyncTarget::Telegram(row.clone()));
            }
        }
    }
    if let Some(r) = stores.iter().find(|r| s3_valid(r)) {
        return Some(SyncTarget::S3(r.clone()));
    }
    if let Some(r) = stores.iter().find(|r| tg_valid(r)) {
        return Some(SyncTarget::Telegram(r.clone()));
    }
    webdav::mounts_from_cfg(cfg).into_iter().next().map(SyncTarget::WebDav)
}

pub(super) fn list_targets(cfg: &Map<String, Value>) -> Vec<Value> {
    let mut out = Vec::new();
    for row in mh_core::store::normalize_stores(cfg) {
        if s3_valid(&row) {
            out.push(json!({
                "id": format!("s3:{}", s(row.get("key"))),
                "kind": "s3",
                "label": format!("S3/R2 · {}", s(row.get("label"))),
            }));
        } else if tg_valid(&row) {
            out.push(json!({
                "id": format!("tg:{}", s(row.get("key"))),
                "kind": "telegram",
                "label": format!("Telegram · {}", s(row.get("label"))),
            }));
        }
    }
    for m in webdav::mounts_from_cfg(cfg) {
        out.push(json!({
            "id": format!("webdav:{}", m.id),
            "kind": "webdav",
            "label": format!("WebDAV · {}", m.name),
        }));
    }
    out
}

pub(super) enum RemoteBackend {
    S3 { client: Arc<S3Client>, secret: String },
    Tg { drv: TgDriver, secret: String },
    WebDav { mount: webdav::Mount, proxy: String, secret: String },
}

pub(super) async fn connect_backend(state: &AppState, cfg: &Map<String, Value>, target: &SyncTarget) -> Result<RemoteBackend, String> {
    match target {
        SyncTarget::S3(row) => {
            let key = s(row.get("key"));
            let drv = state.cloud.driver(cfg, &key).await?;
            let tr = state.cloud.transport(cfg, 30).await;
            let mut ak = s(row.get("accessKey"));
            let mut sk = s(row.get("secretKey"));
            let cf_tok = s(row.get("cfToken"));
            let cf_acc = s(row.get("cfAccount"));
            if !cf_tok.is_empty() && !cf_acc.is_empty() && ak.chars().count() != 32 {
                let (a, b, _) = crate::cloud::cfr2::s3_keys(&cf_acc, &cf_tok, tr.as_ref()).await?;
                ak = a;
                sk = b;
            }
            let s3_drv = S3Driver::from_row_keys(row, tr, &ak, &sk)?;
            let _ = drv;
            let secret = format!("s3:{}|{}|{}", s(row.get("bucket")), ak, sk);
            Ok(RemoteBackend::S3 { client: Arc::clone(s3_drv.client()), secret })
        }
        SyncTarget::Telegram(row) => {
            let tr = state.cloud.transport(cfg, 30).await;
            let drv = TgDriver::from_row(cfg, row, tr)?;
            let secret = format!("tg:{}|{}", drv.channel(), s(row.get("botToken")));
            Ok(RemoteBackend::Tg { drv, secret })
        }
        SyncTarget::WebDav(mount) => {
            let proxy = s(cfg.get("httpProxy"));
            let secret = format!("wd:{}|{}|{}", mount.url, mount.username, mount.password);
            Ok(RemoteBackend::WebDav { mount: mount.clone(), proxy, secret })
        }
    }
}

impl RemoteBackend {
    pub(super) fn secret(&self) -> &str {
        match self {
            Self::S3 { secret, .. } | Self::Tg { secret, .. } | Self::WebDav { secret, .. } => secret,
        }
    }

    pub(super) async fn head_etag(&self) -> Result<Option<String>, String> {
        match self {
            Self::S3 { client, .. } => client.head_etag(SYNC_OBJ_KEY).await,
            Self::WebDav { mount, proxy, .. } => webdav::head_etag(mount, SYNC_OBJ_KEY, proxy).await,
            Self::Tg { drv, .. } => {
                let chat = drv.client().get_chat(drv.channel()).await?;
                Ok(tg_pinned_doc(&chat).map(|(_, _, tag)| tag))
            }
        }
    }

    pub(super) async fn fetch_snapshot(&self) -> Result<Option<(Vec<u8>, String)>, String> {
        match self {
            Self::S3 { client, .. } => client.get_with_etag(SYNC_OBJ_KEY).await,
            Self::WebDav { mount, proxy, .. } => {
                Ok(webdav::get_text_with_etag(mount, SYNC_OBJ_KEY, proxy).await?.map(|(t, e)| (t.into_bytes(), e)))
            }
            Self::Tg { drv, .. } => {
                let chat = drv.client().get_chat(drv.channel()).await?;
                let Some((fid, _, tag)) = tg_pinned_doc(&chat) else {
                    return Ok(None);
                };
                let bytes = drv.client().fetch(&fid).await?;
                Ok(Some((bytes, tag)))
            }
        }
    }

    pub(super) async fn save_history(&self, prev_bytes: &[u8], rev: u64) {
        if prev_bytes.is_empty() {
            return;
        }
        let hist_key = format!("{SYNC_HISTORY_PREFIX}snapshot-{rev}.json");
        match self {
            Self::S3 { client, .. } => {
                let _ = client.put(&hist_key, prev_bytes.to_vec(), "application/json; charset=utf-8").await;
                if let Ok(objs) = client.list_prefix(SYNC_HISTORY_PREFIX, 100).await {
                    prune_s3_history(client, objs).await;
                }
            }
            Self::WebDav { mount, proxy, .. } => {
                let txt = String::from_utf8_lossy(prev_bytes);
                let _ = webdav::put_text(mount, &hist_key, &txt, proxy).await;
            }
            Self::Tg { .. } => {
                // Telegram 频道消息天然保留历史文档，无需额外复制。
            }
        }
    }

    pub(super) async fn put_snapshot(&self, payload: Vec<u8>, if_match: Option<&str>, rev: u64, hash: &str) -> Result<String, PutError> {
        match self {
            Self::S3 { client, .. } => {
                client.put_conditional(SYNC_OBJ_KEY, payload, "application/json; charset=utf-8", if_match).await
            }
            Self::WebDav { mount, proxy, .. } => {
                let txt = String::from_utf8_lossy(&payload);
                webdav::put_text_conditional(mount, SYNC_OBJ_KEY, &txt, if_match, proxy).await
            }
            Self::Tg { drv, .. } => {
                if let Some(expected) = if_match.map(str::trim).filter(|x| !x.is_empty()) {
                    if let Ok(chat) = drv.client().get_chat(drv.channel()).await {
                        if let Some((_, _, cur_tag)) = tg_pinned_doc(&chat) {
                            if cur_tag != expected {
                                return Err(PutError::Conflict);
                            }
                        }
                    }
                }
                let short = &hash[..hash.len().min(12)];
                let cap = format!("{TG_CAPTION_TAG} rev={rev} sha={short}");
                let sent = drv
                    .client()
                    .send_document(drv.channel(), TG_DOC_NAME, payload, &cap)
                    .await
                    .map_err(PutError::Other)?;
                if let Some(mid) = sent.message_id {
                    let _ = drv.client().pin_chat_message(drv.channel(), mid).await;
                    return Ok(format!("tg:{mid}:{}", sent.file_id));
                }
                Ok(format!("tg:0:{}", sent.file_id))
            }
        }
    }
}

pub(super) async fn prune_s3_history(client: &S3Client, mut objs: Vec<(String, u64)>) {
    objs.sort_by(|a, b| b.0.cmp(&a.0));
    let mut kept_bytes: u64 = 0;
    for (idx, (key, sz)) in objs.into_iter().enumerate() {
        let over_count = idx >= SYNC_HISTORY_KEEP;
        let over_budget = kept_bytes.saturating_add(sz) > S3_SYNC_BUDGET_BYTES;
        if over_count || over_budget {
            let _ = client.delete(&key).await;
        } else {
            kept_bytes = kept_bytes.saturating_add(sz);
        }
    }
}

pub(super) fn tg_pinned_doc(chat: &Value) -> Option<(String, u64, String)> {
    let pin = chat.get("pinned_message")?.as_object()?;
    let msg_id = pin.get("message_id").and_then(Value::as_u64).unwrap_or(0);
    let doc = pin.get("document")?.as_object()?;
    let fid = doc.get("file_id").and_then(Value::as_str).unwrap_or("").to_string();
    if fid.is_empty() {
        return None;
    }
    let fname = doc.get("file_name").and_then(Value::as_str).unwrap_or("");
    let cap = pin.get("caption").and_then(Value::as_str).unwrap_or("");
    if !cap.contains(TG_CAPTION_TAG) && fname != TG_DOC_NAME {
        return None;
    }
    let uniq = doc.get("file_unique_id").and_then(Value::as_str).unwrap_or(&fid);
    let ver = format!("tg:{msg_id}:{uniq}");
    Some((fid, msg_id, ver))
}

pub(super) fn cover_dirs(data_dir: &Path) -> Vec<(&'static str, PathBuf)> {
    vec![
        ("anime_covers", data_dir.join("anime_covers")),
        ("favcover", data_dir.join("online").join("favcover")),
    ]
}

pub(super) fn pack_tg_covers(data_dir: &Path) -> Option<(Vec<u8>, String)> {
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for (prefix, dir) in cover_dirs(data_dir) {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_file() {
                if let Some(name) = p.file_name().and_then(|x| x.to_str()) {
                    files.push((format!("{prefix}/{name}"), p));
                }
            }
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    if files.is_empty() {
        return None;
    }
    let mut cursor = std::io::Cursor::new(Vec::new());
    let mut zw = zip::ZipWriter::new(&mut cursor);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored);
    let mut total = 0usize;
    for (rel, path) in files {
        let Ok(raw) = std::fs::read(&path) else { continue };
        if raw.is_empty() || total.saturating_add(raw.len()) > TG_COVER_MAX_BYTES {
            continue;
        }
        if zw.start_file(&rel, opts).is_ok() && zw.write_all(&raw).is_ok() {
            total += raw.len();
        }
    }
    if total == 0 || zw.finish().is_err() {
        return None;
    }
    let buf = cursor.into_inner();
    let hash = sha256_hex(&buf);
    Some((buf, hash))
}

