use super::*;

/// 云端唯一对象：S3/WebDAV 直接一个 UTF-8 中文名 JSON，用途一眼可读（键需 uri_encode）。
pub(super) const SYNC_OBJ_KEY: &str = "MangaNest-云同步备份.json";

/// 旧版固定键（仅用于一次性回退读取与迁移清理，绝不再写）。
pub(super) const SYNC_OBJ_KEY_LEGACY: &str = "manganest-sync/snapshot.json";

/// 旧版历史前缀（仅用于清理旧档，不再写历史）。
pub(super) const SYNC_HISTORY_PREFIX: &str = "manganest-sync/history/";

/// Telegram 单条置顶文档：快照 + 封面合成的单个 zip。
pub(super) const TG_DOC_NAME: &str = "MangaNest-云同步备份.zip";

/// 旧版 Telegram 文档名（回退识别旧 JSON 快照时用）。
pub(super) const TG_DOC_NAME_LEGACY: &str = "manganest-sync-snapshot.json";

pub(super) const TG_CAPTION_TAG: &str = "[manganest-sync]";

/// Telegram 旧版遗留的未置顶封面包消息无法通过 Bot API 枚举历史，清除时如实提示用户手动删一次。
pub(super) const TG_LEGACY_COVERS_WARNING: &str =
    "Telegram 旧版遗留的未置顶封面包消息无法通过 Bot API 自动删除，请在频道中手动删一次";

/// 合并 zip（snapshot + 封面）总大小上限：Bot API getFile 下载上限 20MB，留余量到 18MB。
pub(super) const TG_BUNDLE_MAX_BYTES: usize = 18 * 1024 * 1024;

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
    #[serde(default)]
    pub last_tg_message_id: u64,
    #[serde(default)]
    pub pending_cleanup: Vec<String>,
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

    /// 关闭云同步（真门禁）：清 dirty / 防抖 / 重试 / 错误态，保留 last_sync_at、last_etag 以便再开启时增量。
    pub fn disable(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.dirty = false;
        g.dirty_since_ms = 0;
        g.debounce_until_ms = 0;
        g.next_retry_at = 0;
        g.fail_count = 0;
        g.last_error.clear();
        g.auth_invalid = false;
        self.save_locked(&g);
    }

    /// 一键清除云端数据后重置本地同步状态：清空同步进度标记并清 dirty/防抖/重试，避免清完立刻又自动重传。
    /// 只动 `sync_state.json`；`cloudSyncEnabled` 存在 config.json，不在此清理，用户选择天然保留。
    pub fn reset_after_clear(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.dirty = false;
        g.dirty_since_ms = 0;
        g.debounce_until_ms = 0;
        g.last_sync_at = 0;
        g.last_check_at = 0;
        g.last_etag.clear();
        g.last_hash.clear();
        g.last_rev = 0;
        g.fail_count = 0;
        g.next_retry_at = 0;
        g.last_error.clear();
        g.auth_invalid = false;
        g.last_tg_message_id = 0;
        g.pending_cleanup.clear();
        g.last_applied_rev = 0;
        self.save_locked(&g);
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
        g.last_tg_message_id = parse_tg_mid(Some(etag)).unwrap_or(0);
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

    /// 追加待清理项（去重），落盘下次同步开头重试。
    pub(super) fn push_pending_cleanup(&self, items: Vec<String>) {
        if items.is_empty() {
            return;
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut changed = false;
        for it in items {
            if !it.is_empty() && !g.pending_cleanup.contains(&it) {
                g.pending_cleanup.push(it);
                changed = true;
            }
        }
        if changed {
            self.save_locked(&g);
        }
    }

    /// 用重试后仍失败的剩余项覆盖待清理列表。
    pub(super) fn set_pending_cleanup(&self, items: Vec<String>) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.pending_cleanup != items {
            g.pending_cleanup = items;
            self.save_locked(&g);
        }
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
    Tg { drv: TgDriver, secret: String, data_dir: PathBuf },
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
            Ok(RemoteBackend::Tg { drv, secret, data_dir: state.data_dir.clone() })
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

    /// 读云端快照。第三项 `from_legacy` 为真表示读到的是旧版键/旧版 JSON 文档（需迁移）。
    pub(super) async fn fetch_snapshot(&self) -> Result<Option<(Vec<u8>, String, bool)>, String> {
        match self {
            Self::S3 { client, .. } => {
                if let Some((b, e)) = client.get_with_etag(SYNC_OBJ_KEY).await? {
                    return Ok(Some((b, e, false)));
                }
                if let Some((b, e)) = client.get_with_etag(SYNC_OBJ_KEY_LEGACY).await? {
                    return Ok(Some((b, e, true)));
                }
                Ok(None)
            }
            Self::WebDav { mount, proxy, .. } => {
                if let Some((t, e)) = webdav::get_text_with_etag(mount, SYNC_OBJ_KEY, proxy).await? {
                    return Ok(Some((t.into_bytes(), e, false)));
                }
                if let Some((t, e)) = webdav::get_text_with_etag(mount, SYNC_OBJ_KEY_LEGACY, proxy).await? {
                    return Ok(Some((t.into_bytes(), e, true)));
                }
                Ok(None)
            }
            Self::Tg { drv, data_dir, .. } => {
                let chat = drv.client().get_chat(drv.channel()).await?;
                let Some((fid, _, tag)) = tg_pinned_doc(&chat) else {
                    return Ok(None);
                };
                let bytes = drv.client().fetch(&fid).await?;
                // 新格式是单 zip（含 snapshot.json + covers/）；旧格式是裸 JSON 文档。
                if let Some(snap) = unpack_tg_bundle(data_dir, &bytes) {
                    return Ok(Some((snap, tag, false)));
                }
                if serde_json::from_slice::<Value>(&bytes).is_ok() {
                    return Ok(Some((bytes, tag, true)));
                }
                Ok(Some((bytes, tag, false)))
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
            Self::Tg { drv, data_dir, .. } => {
                if let Some(expected) = if_match.map(str::trim).filter(|x| !x.is_empty()) {
                    if let Ok(chat) = drv.client().get_chat(drv.channel()).await {
                        if let Some((_, _, cur_tag)) = tg_pinned_doc(&chat) {
                            if cur_tag != expected {
                                return Err(PutError::Conflict);
                            }
                        }
                    }
                }
                let data_dir = data_dir.clone();
                let payload_for_zip = payload.clone();
                let zip_bytes = tokio::task::spawn_blocking(move || pack_tg_bundle(&data_dir, &payload_for_zip))
                    .await
                    .map_err(|e| PutError::Other(format!("封包线程失败：{e}")))?;
                let cap = tg_caption(rev, hash);
                let sent = drv
                    .client()
                    .send_document(drv.channel(), TG_DOC_NAME, zip_bytes, &cap)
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

    /// 新档写入成功后删除旧档/旧消息；失败项返回（落 pending_cleanup，下次重试）。只告警不阻塞。
    pub(super) async fn cleanup_after_put(&self, prev_tg_tag: Option<&str>) -> Vec<String> {
        let mut pending = Vec::new();
        match self {
            Self::S3 { client, .. } => {
                if let Err(e) = client.delete(SYNC_OBJ_KEY_LEGACY).await {
                    tracing::warn!(error = %e, "删除旧 S3 快照键失败，转待清理");
                    pending.push(format!("s3:{SYNC_OBJ_KEY_LEGACY}"));
                }
                match client.list_prefix(SYNC_HISTORY_PREFIX, 1000).await {
                    Ok(objs) => {
                        for (k, _) in objs {
                            if let Err(e) = client.delete(&k).await {
                                tracing::warn!(error = %e, key = %k, "删除旧 S3 历史失败，转待清理");
                                pending.push(format!("s3:{k}"));
                            }
                        }
                    }
                    Err(e) => tracing::warn!(error = %e, "列旧 S3 历史失败，跳过本次清理"),
                }
            }
            Self::WebDav { mount, proxy, .. } => {
                if let Err(e) = webdav::delete(mount, SYNC_OBJ_KEY_LEGACY, proxy).await {
                    tracing::warn!(error = %e, "删除旧 WebDAV 快照失败，转待清理");
                    pending.push(format!("webdav:{SYNC_OBJ_KEY_LEGACY}"));
                }
                if let Ok(entries) = webdav::propfind(mount, SYNC_HISTORY_PREFIX).await {
                    for ent in entries {
                        if ent.is_dir || ent.rel.is_empty() {
                            continue;
                        }
                        if let Err(e) = webdav::delete(mount, &ent.rel, proxy).await {
                            tracing::warn!(error = %e, path = %ent.rel, "删除旧 WebDAV 历史失败，转待清理");
                            pending.push(format!("webdav:{}", ent.rel));
                        }
                    }
                }
            }
            Self::Tg { drv, .. } => {
                if let Some(mid) = parse_tg_mid(prev_tg_tag) {
                    let r = drv.client().delete_messages_progress(drv.channel(), &[mid], 200, None).await;
                    if r.failed_ids.contains(&mid) {
                        tracing::warn!(mid, "删除旧 Telegram 云同步文档失败，转待清理");
                        pending.push(format!("tg:{mid}"));
                    }
                }
            }
        }
        pending
    }

    /// 一键清除云端备份：按目标删除单对象、旧版固定键与旧历史，尽力而为。
    /// 每步失败只记入 `warnings` 不整体失败；返回 `(removed, warnings)`。
    pub(super) async fn clear_remote(&self, persist: &SyncPersist) -> (Vec<String>, Vec<String>) {
        let mut removed = Vec::new();
        let mut warnings = Vec::new();
        match self {
            Self::S3 { client, .. } => {
                let history = match client.list_prefix(SYNC_HISTORY_PREFIX, 1000).await {
                    Ok(objs) => objs.into_iter().map(|(k, _)| k).collect::<Vec<_>>(),
                    Err(e) => {
                        warnings.push(format!("列出旧历史文件失败：{e}"));
                        Vec::new()
                    }
                };
                for key in ordered_clear_keys(history) {
                    match client.delete(&key).await {
                        Ok(_) => removed.push(format!("s3:{key}")),
                        Err(e) => warnings.push(format!("删除 s3:{key} 失败：{e}")),
                    }
                }
            }
            Self::WebDav { mount, proxy, .. } => {
                let history = match webdav::propfind(mount, SYNC_HISTORY_PREFIX).await {
                    Ok(entries) => entries
                        .into_iter()
                        .filter(|e| !e.is_dir && !e.rel.is_empty())
                        .map(|e| e.rel)
                        .collect::<Vec<_>>(),
                    Err(e) => {
                        warnings.push(format!("列出旧历史文件失败：{e}"));
                        Vec::new()
                    }
                };
                for rel in ordered_clear_keys(history) {
                    match webdav::delete(mount, &rel, proxy).await {
                        Ok(_) => removed.push(format!("webdav:{rel}")),
                        Err(e) => warnings.push(format!("删除 webdav:{rel} 失败：{e}")),
                    }
                }
            }
            Self::Tg { drv, .. } => {
                let pinned_mid = match drv.client().get_chat(drv.channel()).await {
                    Ok(chat) => tg_pinned_doc(&chat).map(|(_, mid, _)| mid),
                    Err(_) => None,
                };
                let ids = tg_clear_ids(&persist.last_etag, persist.last_tg_message_id, pinned_mid);
                if !ids.is_empty() {
                    let r = drv
                        .client()
                        .delete_messages_progress(drv.channel(), &ids, 200, None)
                        .await;
                    for id in &ids {
                        if r.failed_ids.contains(id) {
                            warnings.push(format!("Telegram 消息 {id} 删除失败"));
                        } else {
                            removed.push(format!("tg:{id}"));
                        }
                    }
                }
                warnings.push(TG_LEGACY_COVERS_WARNING.to_string());
            }
        }
        (removed, warnings)
    }

    /// 同步开头先重试待清理项；返回仍失败/非本通道的剩余项。
    pub(super) async fn retry_pending_cleanup(&self, items: &[String]) -> Vec<String> {
        let mut remain = Vec::new();
        for it in items {
            match self.try_cleanup_item(it).await {
                Ok(true) => {}
                _ => remain.push(it.clone()),
            }
        }
        remain
    }

    async fn try_cleanup_item(&self, item: &str) -> Result<bool, String> {
        if let Some(key) = item.strip_prefix("s3:") {
            if let Self::S3 { client, .. } = self {
                client.delete(key).await?;
                return Ok(true);
            }
            return Ok(false);
        }
        if let Some(path) = item.strip_prefix("webdav:") {
            if let Self::WebDav { mount, proxy, .. } = self {
                webdav::delete(mount, path, proxy).await?;
                return Ok(true);
            }
            return Ok(false);
        }
        if let Some(mid_s) = item.strip_prefix("tg:") {
            if let Self::Tg { drv, .. } = self {
                if let Ok(mid) = mid_s.parse::<u64>() {
                    let r = drv.client().delete_messages_progress(drv.channel(), &[mid], 0, None).await;
                    if r.failed_ids.contains(&mid) {
                        return Err("Telegram 待清理消息仍删不掉".to_string());
                    }
                    return Ok(true);
                }
            }
            return Ok(false);
        }
        Ok(false)
    }
}

/// 一键清除时删除键的固定顺序：新单对象 → 旧版固定键 → 旧历史前缀下逐个。
pub(super) fn ordered_clear_keys(history: Vec<String>) -> Vec<String> {
    let mut keys = vec![SYNC_OBJ_KEY.to_string(), SYNC_OBJ_KEY_LEGACY.to_string()];
    for k in history {
        if !k.is_empty() && !keys.contains(&k) {
            keys.push(k);
        }
    }
    keys
}

/// 汇总一键清除需要删除的 Telegram 消息 id：本地记录的 `last_etag` / `last_tg_message_id`，
/// 加上 `getChat` 当前置顶消息 id；去重、剔除 0（无消息 id 视作没有）。
pub(super) fn tg_clear_ids(last_etag: &str, last_tg_message_id: u64, pinned_mid: Option<u64>) -> Vec<u64> {
    let mut ids: Vec<u64> = Vec::new();
    let mut push = |id: u64| {
        if id != 0 && !ids.contains(&id) {
            ids.push(id);
        }
    };
    if let Some(mid) = parse_tg_mid(Some(last_etag)) {
        push(mid);
    }
    push(last_tg_message_id);
    if let Some(mid) = pinned_mid {
        push(mid);
    }
    ids
}

/// 从 Telegram 版本标签 `tg:{message_id}:{uniq}` 解析出旧消息 id。
pub(super) fn parse_tg_mid(tag: Option<&str>) -> Option<u64> {
    let rest = tag?.trim().strip_prefix("tg:")?;
    let mid: u64 = rest.split(':').next()?.parse().ok()?;
    if mid == 0 {
        None
    } else {
        Some(mid)
    }
}

/// Telegram 单条置顶文档的 caption：可读用途 + rev/sha + 机器识别 tag。
pub(super) fn tg_caption(rev: u64, hash: &str) -> String {
    let short = &hash[..hash.len().min(12)];
    format!("MangaNest 云同步备份（阅读进度·追番·收藏·设置） rev={rev} sha={short} {TG_CAPTION_TAG}")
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
    if !cap.contains(TG_CAPTION_TAG) && fname != TG_DOC_NAME && fname != TG_DOC_NAME_LEGACY {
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

/// 把快照 JSON 与封面目录合成单个 zip（`snapshot.json` + `covers/...`），总大小 ≤ TG_BUNDLE_MAX_BYTES。
/// 快照必须保留；封面超限则丢弃多余封面（不因封面过大导致整包失败）。
pub(super) fn pack_tg_bundle(data_dir: &Path, snapshot: &[u8]) -> Vec<u8> {
    let mut cursor = std::io::Cursor::new(Vec::new());
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored);
    let mut total = snapshot.len();
    let mut failed = false;
    {
        let mut zw = zip::ZipWriter::new(&mut cursor);
        if zw.start_file("snapshot.json", opts).is_err() || zw.write_all(snapshot).is_err() {
            failed = true;
        } else {
            let mut files: Vec<(String, PathBuf)> = Vec::new();
            for (prefix, dir) in cover_dirs(data_dir) {
                let Ok(rd) = std::fs::read_dir(&dir) else { continue };
                for ent in rd.flatten() {
                    let p = ent.path();
                    if p.is_file() {
                        if let Some(name) = p.file_name().and_then(|x| x.to_str()) {
                            files.push((format!("covers/{prefix}/{name}"), p));
                        }
                    }
                }
            }
            files.sort_by(|a, b| a.0.cmp(&b.0));
            for (rel, path) in files {
                let Ok(raw) = std::fs::read(&path) else { continue };
                if raw.is_empty() {
                    continue;
                }
                if total.saturating_add(raw.len()) > TG_BUNDLE_MAX_BYTES {
                    tracing::warn!(rel = %rel, "封面使云同步包超过 18MB，已丢弃该封面");
                    continue;
                }
                if zw.start_file(&rel, opts).is_ok() && zw.write_all(&raw).is_ok() {
                    total += raw.len();
                }
            }
        }
        let _ = zw.finish();
    }
    if failed {
        // 极端降级：至少能发出裸快照（正常不会走到）。读取端会按旧 JSON 识别兼容。
        return snapshot.to_vec();
    }
    cursor.into_inner()
}
