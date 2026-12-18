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
        let photos = res
            .get("photo")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if photos.is_empty() {
            return Err("sendPhoto 成功但没回 photo 数组".to_string());
        }
        // 多档尺寸里挑**最大**的一档：file_id 每档不同，挑错了手机上就是糊的。
        let best = photos
            .iter()
            .max_by_key(|p| {
                let w = p.get("width").and_then(Value::as_u64).unwrap_or(0);
                let h = p.get("height").and_then(Value::as_u64).unwrap_or(0);
                (
                    w * h,
                    p.get("file_size").and_then(Value::as_u64).unwrap_or(0),
                )
            })
            .cloned()
            .unwrap_or(Value::Null);
        let fid = best
            .get("file_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if fid.is_empty() {
            return Err("sendPhoto 没拿到 file_id".to_string());
        }
        Ok(PhotoRef {
            file_id: fid,
            message_id: res.get("message_id").and_then(Value::as_u64),
            size: best.get("file_size").and_then(Value::as_u64).unwrap_or(0),
        })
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

    /// 下载到磁盘：先写 `.part` 再改名 —— 断在半路不会留下半个文件被当成好的。
    pub async fn save_to(&self, file_id: &str, dest: &Path) -> DResult<u64> {
        let data = self.fetch(file_id).await?;
        if let Some(dir) = dest.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = format!("{}.part", dest.display());
        std::fs::write(&tmp, &data).map_err(|e| format!("写 {tmp} 失败：{e}"))?;
        std::fs::rename(&tmp, dest).map_err(|e| format!("改名到 {} 失败：{e}", dest.display()))?;
        Ok(data.len() as u64)
    }
}

#[derive(Debug, Clone)]
pub struct PhotoRef {
    pub file_id: String,
    pub message_id: Option<u64>,
    pub size: u64,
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

