use super::*;

/// 只重试这个次数的上限（现版默认 3）。
pub(super) const DEFAULT_RETRIES: u32 = 3;

pub(super) type DelayFn = Arc<dyn Fn(u64) -> Duration + Send + Sync>;

/// Bot API 客户端。
pub struct TgClient {
    pub(super) token: String,
    pub(super) base: String,
    pub(super) transport: Arc<dyn Transport>,
    pub(super) retries: u32,
    pub(super) delay: DelayFn,
}

impl TgClient {
    pub fn new(token: &str, base: Option<&str>, transport: Arc<dyn Transport>) -> Self {
        let base = base
            .map(|b| b.trim().trim_end_matches('/'))
            .filter(|b| !b.is_empty())
            .unwrap_or("https://api.telegram.org")
            .to_string();
        Self {
            token: token.trim().to_string(),
            base,
            transport,
            retries: DEFAULT_RETRIES,
            delay: Arc::new(|secs| Duration::from_secs(secs)),
        }
    }

    pub fn with_retries(mut self, n: u32) -> Self {
        self.retries = n;
        self
    }

    /// 测试注入：把"等 N 秒"换成记录 + 立即返回。
    pub fn with_delay(mut self, f: DelayFn) -> Self {
        self.delay = f;
        self
    }

    pub(super) fn url(&self, method: &str) -> String {
        format!("{}/bot{}/{}", self.base, self.token, method)
    }

    /// 调一个 JSON 接口。`files` 非空时走 multipart。
    pub(super) async fn call(
        &self,
        method: &str,
        params: &[(String, String)],
        files: Option<&[(String, String, Vec<u8>)]>,
    ) -> DResult<Value> {
        let (body, ctype) = match files {
            Some(f) if !f.is_empty() => multipart(params, f),
            _ => (
                params
                    .iter()
                    .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
                    .collect::<Vec<_>>()
                    .join("&")
                    .into_bytes(),
                "application/x-www-form-urlencoded".to_string(),
            ),
        };
        let req = HttpRequest {
            method: "POST".to_string(),
            url: self.url(method),
            headers: vec![("content-type".to_string(), ctype)],
            body,
        };

        let mut last = String::new();
        for attempt in 0..=self.retries {
            match self.transport.send(req.clone()).await {
                Ok(resp) => {
                    let got = match parse_json(&resp.body) {
                        Ok(v) => v,
                        Err(e) => return Err(e),
                    };
                    if got.get("ok").and_then(Value::as_bool) == Some(true) {
                        return Ok(got.get("result").cloned().unwrap_or(Value::Null));
                    }
                    let desc = got
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let retry_after = got
                        .pointer("/parameters/retry_after")
                        .and_then(Value::as_u64)
                        .or_else(|| retry_after_secs(&desc));
                    if let Some(secs) = retry_after {
                        if attempt < self.retries {
                            let wait = secs.clamp(1, 30) + 1;
                            last = desc.clone();
                            self.wait(wait).await;
                            continue;
                        }
                        return Err(if desc.is_empty() {
                            format!("Telegram 限流（retry after {secs}s）")
                        } else {
                            desc
                        });
                    }
                    return Err(if desc.is_empty() {
                        "Telegram 返回 ok=false".to_string()
                    } else {
                        desc
                    });
                }
                Err(e) => {
                    last = e.clone();
                    if attempt < self.retries && is_connect_error(&e) {
                        self.wait(1 + attempt as u64).await;
                        continue;
                    }
                    return Err(e);
                }
            }
        }
        Err(if last.is_empty() {
            format!("调用 {method} 失败")
        } else {
            last
        })
    }

    pub(super) async fn wait(&self, secs: u64) {
        let d = (self.delay)(secs);
        if !d.is_zero() {
            tokio::time::sleep(d).await;
        }
    }

    pub async fn get_me(&self) -> DResult<Value> {
        self.call("getMe", &[], None).await
    }

    pub async fn get_chat(&self, chat_id: &str) -> DResult<Value> {
        self.call("getChat", &[("chat_id".into(), chat_id.into())], None)
            .await
    }

    /// 置顶消息（静默通知），用于固定频道内的云同步快照指针。
    pub async fn pin_chat_message(&self, chat_id: &str, message_id: u64) -> DResult<()> {
        self.call(
            "pinChatMessage",
            &[
                ("chat_id".into(), chat_id.into()),
                ("message_id".into(), message_id.to_string()),
                ("disable_notification".into(), "true".into()),
            ],
            None,
        )
        .await?;
        Ok(())
    }

    /// 查某个成员在这个频道里的身份。自检要用它判"机器人是不是管理员"——
    /// 非管理员不能生成有效链接。
    pub async fn get_chat_member(&self, chat_id: &str, user_id: i64) -> DResult<Value> {
        self.call(
            "getChatMember",
            &[
                ("chat_id".into(), chat_id.into()),
                ("user_id".into(), user_id.to_string()),
            ],
            None,
        )
        .await
    }

    /// 调一次 `deleteMessage` 并按 telegram 语义归类（不自动重试，由 `delete_messages` 控制）。
    pub(crate) async fn delete_message_once(&self, chat_id: &str, message_id: u64) -> DelMsgOutcome {
        let params = [
            ("chat_id".to_string(), chat_id.to_string()),
            ("message_id".to_string(), message_id.to_string()),
        ];
        let body = params
            .iter()
            .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
            .collect::<Vec<_>>()
            .join("&")
            .into_bytes();
        let req = HttpRequest {
            method: "POST".to_string(),
            url: self.url("deleteMessage"),
            headers: vec![(
                "content-type".to_string(),
                "application/x-www-form-urlencoded".to_string(),
            )],
            body,
        };
        let resp = match self.transport.send(req).await {
            Ok(r) => r,
            Err(e) => return DelMsgOutcome::NetErr(e),
        };
        let got = match parse_json(&resp.body) {
            Ok(v) => v,
            Err(e) => return DelMsgOutcome::NetErr(e),
        };
        if got.get("ok").and_then(Value::as_bool) == Some(true) {
            return DelMsgOutcome::Done;
        }
        let desc = got
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("Telegram 返回 ok=false")
            .to_string();
        let low = desc.to_lowercase();
        if low.contains("message to delete not found") || low.contains("message_id_invalid") {
            return DelMsgOutcome::Gone;
        }
        if let Some(secs) = got
            .pointer("/parameters/retry_after")
            .and_then(Value::as_u64)
            .or_else(|| retry_after_secs(&desc))
        {
            return DelMsgOutcome::RateLimit(secs);
        }
        DelMsgOutcome::Failed(desc)
    }

    /// 调一次官方批量 `deleteMessages`（Telegram 允许每次最多 100 条同一聊天消息）。
    pub(crate) async fn delete_messages_batch_once(&self, chat_id: &str, ids: &[u64]) -> DelMsgOutcome {
        let list = ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let params = [
            ("chat_id".to_string(), chat_id.to_string()),
            ("message_ids".to_string(), format!("[{list}]")),
        ];
        let body = params
            .iter()
            .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
            .collect::<Vec<_>>()
            .join("&")
            .into_bytes();
        let req = HttpRequest {
            method: "POST".to_string(),
            url: self.url("deleteMessages"),
            headers: vec![(
                "content-type".to_string(),
                "application/x-www-form-urlencoded".to_string(),
            )],
            body,
        };
        let resp = match self.transport.send(req).await {
            Ok(r) => r,
            Err(e) => return DelMsgOutcome::NetErr(e),
        };
        let got = match parse_json(&resp.body) {
            Ok(v) => v,
            Err(e) => return DelMsgOutcome::NetErr(e),
        };
        if got.get("ok").and_then(Value::as_bool) == Some(true) {
            return DelMsgOutcome::Done;
        }
        let desc = got
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("Telegram 返回 ok=false")
            .to_string();
        if let Some(secs) = got
            .pointer("/parameters/retry_after")
            .and_then(Value::as_u64)
            .or_else(|| retry_after_secs(&desc))
        {
            return DelMsgOutcome::RateLimit(secs);
        }
        DelMsgOutcome::Failed(desc)
    }

    /// 批量删频道消息：优先用官方 `deleteMessages` 每批 50 条一次请求；某批存在删不动的旧消息时
    /// 仅对该批退回逐条 `deleteMessage` 精确区分已删/不可删。连续网络超时/断连达到熔断阈值立即中止，
    /// 并把未处理的 id 全部放进 `failed_ids`（绝不把未删成的误算成成功去清账本）。
    #[cfg(test)]
    pub(crate) async fn delete_messages(
        &self,
        chat_id: &str,
        message_ids: &[u64],
        gap_ms: u64,
    ) -> DeleteMsgsResult {
        self.delete_messages_progress(chat_id, message_ids, gap_ms, None)
            .await
    }

    /// 单批（<=50 条）逐条精确删除与 429/网络重试；连续 3 次网络失败返回 Err 交上层熔断。
    async fn delete_chunk_sequential(
        &self,
        chat_id: &str,
        chunk: &[u64],
        gap_ms: u64,
        out: &mut DeleteMsgsResult,
        done: &mut usize,
        on_progress: &Option<Arc<dyn Fn(usize, usize, usize) + Send + Sync>>,
    ) -> Result<(), String> {
        let mut net_streak = 0u32;
        for id in chunk {
            let mut retried = false;
            loop {
                match self.delete_message_once(chat_id, *id).await {
                    DelMsgOutcome::Done | DelMsgOutcome::Gone => {
                        out.deleted += 1;
                        net_streak = 0;
                        break;
                    }
                    DelMsgOutcome::RateLimit(secs) if !retried => {
                        retried = true;
                        self.wait(secs.clamp(1, 60)).await;
                    }
                    DelMsgOutcome::RateLimit(secs) => {
                        out.failed_ids.push(*id);
                        out.errors.push(format!("消息 {id}：Telegram 限流（retry after {secs}s）"));
                        net_streak = 0;
                        break;
                    }
                    DelMsgOutcome::Failed(err) => {
                        out.failed_ids.push(*id);
                        out.errors.push(format!("消息 {id}：{}", err.chars().take(60).collect::<String>()));
                        net_streak = 0;
                        break;
                    }
                    DelMsgOutcome::NetErr(err) => {
                        net_streak += 1;
                        if net_streak >= 3 {
                            return Err(format!("网络连接 Telegram 连续失败（{err}），已中止剩余删除，请检查代理后重试"));
                        }
                        self.wait(1).await;
                    }
                }
            }
            *done += 1;
            if let Some(cb) = on_progress {
                cb(*done, out.deleted, out.failed_ids.len());
            }
            if gap_ms > 0 {
                tokio::time::sleep(Duration::from_millis(gap_ms)).await;
            }
        }
        Ok(())
    }

    async fn delete_messages_batch_retry(&self, chat_id: &str, chunk: &[u64]) -> DelMsgOutcome {
        let mut retried_429 = false;
        let mut retried_net = false;
        loop {
            let got = self.delete_messages_batch_once(chat_id, chunk).await;
            match &got {
                DelMsgOutcome::RateLimit(secs) if !retried_429 => {
                    retried_429 = true;
                    self.wait((*secs).clamp(1, 60)).await;
                }
                DelMsgOutcome::NetErr(_) if !retried_net => {
                    retried_net = true;
                    self.wait(1).await;
                }
                _ => return got,
            }
        }
    }

    pub(crate) async fn delete_messages_progress(
        &self,
        chat_id: &str,
        message_ids: &[u64],
        gap_ms: u64,
        on_progress: Option<Arc<dyn Fn(usize, usize, usize) + Send + Sync>>,
    ) -> DeleteMsgsResult {
        let mut uniq = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for id in message_ids {
            if seen.insert(*id) {
                uniq.push(*id);
            }
        }
        let total_n = uniq.len();
        let mut out = DeleteMsgsResult::default();
        let mut done = 0usize;

        macro_rules! notify {
            () => {
                if let Some(cb) = &on_progress {
                    cb(done, out.deleted, out.failed_ids.len());
                }
            };
        }
        macro_rules! abort_net {
            ( $err:expr ) => {{
                for rem in uniq.iter().skip(done) {
                    if !out.failed_ids.contains(rem) {
                        out.failed_ids.push(*rem);
                    }
                }
                out.errors.push($err);
                notify!();
            }};
        }

        for (ci, chunk) in uniq.chunks(50).enumerate() {
            match self.delete_messages_batch_retry(chat_id, chunk).await {
                DelMsgOutcome::Done | DelMsgOutcome::Gone => {
                    out.deleted += chunk.len();
                    done += chunk.len();
                    notify!();
                }
                DelMsgOutcome::RateLimit(secs) => {
                    for id in chunk {
                        out.failed_ids.push(*id);
                    }
                    out.errors.push(format!(
                        "批量删除被 Telegram 限流（retry after {secs}s），本批 {} 条未删",
                        chunk.len()
                    ));
                    done += chunk.len();
                    notify!();
                }
                DelMsgOutcome::NetErr(e) => {
                    abort_net!(format!("网络连接 Telegram 连续失败（{e}），已中止剩余删除，请检查代理后重试"));
                    break;
                }
                DelMsgOutcome::Failed(_) => {
                    if let Err(msg) = self
                        .delete_chunk_sequential(chat_id, chunk, gap_ms, &mut out, &mut done, &on_progress)
                        .await
                    {
                        abort_net!(msg);
                        break;
                    }
                }
            }
            if (ci + 1) * 50 < total_n {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
        out
    }

    pub async fn send_photo(
        &self,
        chat_id: &str,
        data: Vec<u8>,
        filename: &str,
        caption: &str,
    ) -> DResult<PhotoRef> {
        if data.is_empty() {
            return Err("空图片，不发".to_string());
        }
        let mut params = vec![("chat_id".to_string(), chat_id.to_string())];
        if !caption.is_empty() {
            params.push(("caption".into(), clip(caption, 1000)));
        }
        let files = vec![("photo".to_string(), filename.to_string(), data)];
        let res = self.call("sendPhoto", &params, Some(&files)).await?;
        let fid = largest_photo_file_id(&res)
            .ok_or_else(|| "sendPhoto 没拿到 file_id".to_string())?;
        let size = res
            .get("photo")
            .and_then(Value::as_array)
            .and_then(|photos| {
                photos.iter().max_by_key(|p| {
                    let w = p.get("width").and_then(Value::as_u64).unwrap_or(0);
                    let h = p.get("height").and_then(Value::as_u64).unwrap_or(0);
                    (
                        w * h,
                        p.get("file_size").and_then(Value::as_u64).unwrap_or(0),
                    )
                })
            })
            .and_then(|p| p.get("file_size").and_then(Value::as_u64))
            .unwrap_or(0);
        Ok(PhotoRef {
            file_id: fid,
            message_id: res.get("message_id").and_then(Value::as_u64),
            size,
        })
    }

    /// 把 2..=10 张照片作为一个相册发出，返回与 `photos` 同序的引用。
    pub async fn send_media_group(
        &self,
        chat_id: &str,
        photos: Vec<(String, Vec<u8>)>,
        caption: &str,
    ) -> DResult<Vec<PhotoRef>> {
        if photos.len() < 2 || photos.len() > 10 {
            return Err("sendMediaGroup 需要 2..=10 张照片".to_string());
        }
        let cap = clip(caption, 1000);
        let mut media = Vec::with_capacity(photos.len());
        for (i, _) in photos.iter().enumerate() {
            let mut item = json!({"type": "photo", "media": format!("attach://mn{i}")});
            if i == 0 && !cap.is_empty() {
                item["caption"] = json!(cap);
            }
            media.push(item);
        }
        let media_json = serde_json::to_string(&media)
            .map_err(|e| format!("media 序列化失败：{e}"))?;
        let params = vec![
            ("chat_id".to_string(), chat_id.to_string()),
            ("media".to_string(), media_json),
        ];
        let files: Vec<(String, String, Vec<u8>)> = photos
            .into_iter()
            .enumerate()
            .map(|(i, (name, data))| (format!("mn{i}"), name, data))
            .collect();
        let res = self.call("sendMediaGroup", &params, Some(&files)).await?;
        let arr = res
            .as_array()
            .ok_or_else(|| "sendMediaGroup 返回的不是数组".to_string())?;
        if arr.len() != files.len() {
            return Err(format!(
                "sendMediaGroup 返回条数不符：发 {} 条回 {} 条",
                files.len(),
                arr.len()
            ));
        }
        let mut out = Vec::with_capacity(arr.len());
        for msg in arr {
            let fid = largest_photo_file_id(msg)
                .ok_or_else(|| "sendMediaGroup 有照片没拿到 file_id".to_string())?;
            let size = msg
                .get("photo")
                .and_then(Value::as_array)
                .and_then(|ps| {
                    ps.iter().max_by_key(|p| {
                        let w = p.get("width").and_then(Value::as_u64).unwrap_or(0);
                        let h = p.get("height").and_then(Value::as_u64).unwrap_or(0);
                        (w * h, p.get("file_size").and_then(Value::as_u64).unwrap_or(0))
                    })
                })
                .and_then(|p| p.get("file_size").and_then(Value::as_u64))
                .unwrap_or(0);
            out.push(PhotoRef {
                file_id: fid,
                message_id: msg.get("message_id").and_then(Value::as_u64),
                size,
            });
        }
        Ok(out)
    }

    pub async fn send_document(
        &self,
        chat_id: &str,
        filename: &str,
        data: Vec<u8>,
        caption: &str,
    ) -> DResult<PhotoRef> {
        if data.is_empty() {
            return Err("空文件，不发".to_string());
        }
        let mut params = vec![("chat_id".to_string(), chat_id.to_string())];
        if !caption.is_empty() {
            params.push(("caption".into(), clip(caption, 1000)));
        }
        let files = vec![("document".to_string(), filename.to_string(), data)];
        let res = self.call("sendDocument", &params, Some(&files)).await?;
        let doc = res.get("document").cloned().unwrap_or(Value::Null);
        let fid = doc
            .get("file_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if fid.is_empty() {
            return Err("上传成功但没拿到 file_id".to_string());
        }
        Ok(PhotoRef {
            file_id: fid,
            message_id: res.get("message_id").and_then(Value::as_u64),
            size: doc.get("file_size").and_then(Value::as_u64).unwrap_or(0),
        })
    }

    /// 按 `file_id` 取回字节。超限时 Telegram 回 `file is too big`。
    pub async fn fetch(&self, file_id: &str) -> DResult<Vec<u8>> {
        let info = self
            .call("getFile", &[("file_id".into(), file_id.into())], None)
            .await?;
        let fp = info
            .get("file_path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if fp.is_empty() {
            return Err("getFile 没回 file_path".to_string());
        }
        let url = format!("{}/file/bot{}/{}", self.base, self.token, fp);
        let resp = self
            .transport
            .send(HttpRequest {
                method: "GET".to_string(),
                url,
                headers: Vec::new(),
                body: Vec::new(),
            })
            .await?;
        if !resp.ok() {
            return Err(format!("下载失败：HTTP {}", resp.status));
        }
        Ok(resp.body)
    }

    /// 下载到磁盘：走原子落盘（唯一临时文件 + sync_all + rename），断在半路不会留下半个文件。
    pub async fn save_to(&self, file_id: &str, dest: &Path) -> DResult<u64> {
        let data = self.fetch(file_id).await?;
        mh_core::atomic::atomic_bytes(dest, &data)
            .map_err(|e| format!("写入 {} 失败：{e}", dest.display()))?;
        Ok(data.len() as u64)
    }
}

/// 从一条含 `photo` 数组的消息里挑像素最大的一档 `file_id`。
pub(super) fn largest_photo_file_id(msg: &Value) -> Option<String> {
    let photos = msg.get("photo").and_then(Value::as_array)?;
    let best = photos.iter().max_by_key(|p| {
        let w = p.get("width").and_then(Value::as_u64).unwrap_or(0);
        let h = p.get("height").and_then(Value::as_u64).unwrap_or(0);
        (
            w * h,
            p.get("file_size").and_then(Value::as_u64).unwrap_or(0),
        )
    })?;
    let fid = best.get("file_id").and_then(Value::as_str).unwrap_or("");
    if fid.is_empty() {
        None
    } else {
        Some(fid.to_string())
    }
}

#[derive(Debug, Clone)]
pub struct PhotoRef {
    pub file_id: String,
    pub message_id: Option<u64>,
    pub size: u64,
}

/// 单条 `deleteMessage` 的结果归类。
pub(crate) enum DelMsgOutcome {
    Done,
    Gone,
    RateLimit(u64),
    Failed(String),
    /// 网络层失败（连接超时/重置/非 JSON 代理页）：可触发连续失败熔断
    NetErr(String),
}

/// 批量删消息的结果（`failed_ids` 是要保留在账本 `pageMsgIds` 里的 id）。
#[derive(Debug, Clone, Default)]
pub(crate) struct DeleteMsgsResult {
    pub(crate) deleted: usize,
    pub(crate) failed_ids: Vec<u64>,
    pub(crate) errors: Vec<String>,
}

pub(crate) fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).collect()
}

/// Telegram 的 JSON。**非 JSON 也要说清楚**（回一段 HTML 错误页时最有用的线索）。
pub(super) fn parse_json(raw: &[u8]) -> DResult<Value> {
    serde_json::from_slice(raw).map_err(|_| {
        let head = String::from_utf8_lossy(&raw[..raw.len().min(200)]).to_string();
        format!("返回不是 JSON：{head}")
    })
}

pub(super) fn is_connect_error(msg: &str) -> bool {
    let low = msg.to_lowercase();
    low.contains("连不上")
        || low.contains("timed out")
        || low.contains("timeout")
        || low.contains("connection")
        || low.contains("下载失败")
}

/// `"Too Many Requests: retry after 7"` → 7
pub(super) fn retry_after_secs(desc: &str) -> Option<u64> {
    let low = desc.to_lowercase();
    let at = low.find("retry after ")? + "retry after ".len();
    let digits: String = desc[at..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

/// `application/x-www-form-urlencoded` 的值编码。
///
/// 用 `%20` 而不是 `+`：两种 Telegram 都收，但 `%20` 不会在日志里被看成空格。
pub(crate) fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub(super) static BOUNDARY_SEQ: AtomicU64 = AtomicU64::new(0);

/// 手搓 multipart/form-data（现版 `tg._multipart` 的等价实现）。
pub(super) fn multipart(
    fields: &[(String, String)],
    files: &[(String, String, Vec<u8>)],
) -> (Vec<u8>, String) {
    let n = BOUNDARY_SEQ.fetch_add(1, Ordering::Relaxed);
    let boundary = format!("----mhbe{}{}", std::process::id(), n);
    let mut out: Vec<u8> = Vec::new();
    for (k, v) in fields {
        let head =
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n");
        out.extend_from_slice(head.as_bytes());
    }
    for (name, filename, data) in files {
        let head = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        );
        out.extend_from_slice(head.as_bytes());
        out.extend_from_slice(data);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (out, format!("multipart/form-data; boundary={boundary}"))
}

/// 一个 Telegram 频道库。
pub struct TgDriver {
    pub(super) key: String,
    pub(super) label: String,
    pub(super) client: Arc<TgClient>,
    pub(super) channel: String,
    pub(super) workers_base: String,
    pub(super) kind: String,
}

impl TgDriver {
    pub fn from_row(
        cfg: &Map<String, Value>,
        row: &Map<String, Value>,
        transport: Arc<dyn Transport>,
    ) -> DResult<Self> {
        let sv = |k: &str| {
            row.get(k)
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let key = {
            let k = sv("key");
            if k.is_empty() {
                "main".to_string()
            } else {
                k
            }
        };
        let token = sv("botToken");
        if token.is_empty() {
            return Err(format!("库「{key}」没填 Bot Token"));
        }
        let channel = sv("chatId");
        if channel.is_empty() {
            return Err(format!("库「{key}」没填频道 ID"));
        }
        let base = cfg
            .get("tgApiBase")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let client = TgClient::new(
            &token,
            if base.is_empty() { None } else { Some(&base) },
            transport,
        );
        Ok(Self {
            key,
            label: {
                let l = sv("label");
                if l.is_empty() {
                    "Telegram".to_string()
                } else {
                    l
                }
            },
            client: Arc::new(client),
            channel,
            workers_base: sv("workersBase"),
            kind: {
                let k = sv("kind");
                if k.is_empty() {
                    "pages".to_string()
                } else {
                    k
                }
            },
        })
    }

    pub fn client(&self) -> &Arc<TgClient> {
        &self.client
    }
}

