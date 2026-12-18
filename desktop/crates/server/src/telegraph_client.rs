//! telegra.ph 客户端（联网部分；切页与节点在 `mh_core::telegraph`）。
//!
//! 三条限制都踩过（现版 `telegraph.py` 文件头）：
//! 1. `content` 上限 **64 KB**（JSON 序列化之后）。按 `pageBudgetBytes` 切页，
//!    别只按张数切。
//! 2. `title` 上限 **256 字符**，日文书名很容易超。
//! 3. 没 token 时先 `createAccount` 拿一个 —— 它**只返回一次**，拿到就必须写进
//!    `config.json`；只在内存里用，下次启动会再开一个新号，旧页面全都改不了。
//!
//! **editPage 不许退化成 createPage**：URL 一变，用户已经发出去/收藏的链接全部失效。
//! 这是这一类里最严重的一种。

use std::sync::Arc;

use serde_json::{json, Value};

use mh_core::telegraph::{clip_title, page_url};

use crate::cloud::tg::{clip, form_encode};
use crate::cloud::{BoxFut, DResult, HttpRequest, Transport};

const DEFAULT_API: &str = "https://api.telegra.ph";

pub struct TelegraphClient {
    base: String,
    transport: Arc<dyn Transport>,
}

#[derive(Debug, Clone)]
pub struct CreatedPage {
    pub path: String,
    pub url: String,
    pub title: String,
}

impl TelegraphClient {
    pub fn new(transport: Arc<dyn Transport>) -> Self {
        Self {
            base: DEFAULT_API.to_string(),
            transport,
        }
    }

    /// 测试/自建反代用。
    pub fn with_base(mut self, base: &str) -> Self {
        let b = base.trim().trim_end_matches('/');
        if !b.is_empty() {
            self.base = b.to_string();
        }
        self
    }

    /// 接口全是 POST + form-urlencoded。
    async fn call(&self, method: &str, params: &[(String, String)]) -> DResult<Value> {
        let body = params
            .iter()
            .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
            .collect::<Vec<_>>()
            .join("&")
            .into_bytes();
        let resp = self
            .transport
            .send(HttpRequest {
                method: "POST".to_string(),
                url: format!("{}/{method}", self.base),
                headers: vec![(
                    "content-type".to_string(),
                    "application/x-www-form-urlencoded".to_string(),
                )],
                body,
            })
            .await?;
        let got: Value = serde_json::from_slice(&resp.body).map_err(|_| {
            let head = String::from_utf8_lossy(&resp.body[..resp.body.len().min(200)]).to_string();
            format!("返回不是 JSON：{head}")
        })?;
        if got.get("ok").and_then(Value::as_bool) != Some(true) {
            let why = got
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("telegra.ph 返回 ok=false");
            return Err(why.to_string());
        }
        Ok(got.get("result").cloned().unwrap_or(Value::Null))
    }

    pub fn create_account<'a>(
        &'a self,
        author_name: &'a str,
    ) -> BoxFut<'a, DResult<String>> {
        Box::pin(async move {
            let name = if author_name.trim().is_empty() {
                "MangaNest"
            } else {
                author_name.trim()
            };
            let res = self
                .call(
                    "createAccount",
                    &[
                        ("author_name".into(), clip(name, 128)),
                        ("short_name".into(), clip(name, 32)),
                    ],
                )
                .await?;
            let token = res
                .get("access_token")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if token.is_empty() {
                return Err("createAccount 没回 access_token".to_string());
            }
            Ok(token)
        })
    }

    pub fn create_page<'a>(
        &'a self,
        token: &'a str,
        title: &'a str,
        content: &'a Value,
        author: &'a str,
    ) -> BoxFut<'a, DResult<CreatedPage>> {
        Box::pin(async move {
            if token.trim().is_empty() {
                return Err("没有 telegra.ph token（先在设置页填，或让它自动开户）".to_string());
            }
            let mut params = vec![
                ("access_token".to_string(), token.trim().to_string()),
                ("title".to_string(), clip_title(title)),
                (
                    "content".to_string(),
                    serde_json::to_string(content).unwrap_or_else(|_| "[]".to_string()),
                ),
                ("return_content".to_string(), "false".to_string()),
            ];
            if !author.trim().is_empty() {
                params.push(("author_name".into(), clip(author, 128)));
            }
            let res = self.call("createPage", &params).await?;
            let path = res
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if path.is_empty() {
                return Err("createPage 没回 path（页面可能没建成）".to_string());
            }
            Ok(CreatedPage {
                url: res
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| page_url(&path)),
                title: res
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| title.to_string()),
                path,
            })
        })
    }

    /// 改已有页面。**path 不变**。
    ///
    /// `return_content=true` 让 editPage 把改完之后的内容一起带回来 ——
    /// "改"和"确认改生效了"合成一次往返，少一个能超时挂住的地方。
    pub fn edit_page<'a>(
        &'a self,
        token: &'a str,
        path: &'a str,
        title: &'a str,
        content: &'a Value,
        author: &'a str,
        return_content: bool,
    ) -> BoxFut<'a, DResult<(CreatedPage, Option<Value>)>> {
        Box::pin(async move {
            if token.trim().is_empty() {
                return Err("没有 telegra.ph token".to_string());
            }
            let mut params = vec![
                ("access_token".to_string(), token.trim().to_string()),
                ("path".to_string(), path.to_string()),
                ("title".to_string(), clip_title(title)),
                (
                    "content".to_string(),
                    serde_json::to_string(content).unwrap_or_else(|_| "[]".to_string()),
                ),
                (
                    "return_content".to_string(),
                    if return_content { "true" } else { "false" }.to_string(),
                ),
            ];
            if !author.trim().is_empty() {
                params.push(("author_name".into(), clip(author, 128)));
            }
            let res = self.call("editPage", &params).await?;
            let got_path = res
                .get("path")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| path.to_string());
            Ok((
                CreatedPage {
                    url: page_url(&got_path),
                    title: title.to_string(),
                    path: got_path,
                },
                res.get("content").cloned(),
            ))
        })
    }

    pub fn get_page<'a>(
        &'a self,
        path: &'a str,
        return_content: bool,
    ) -> BoxFut<'a, DResult<Value>> {
        Box::pin(async move {
            self.call(
                "getPage",
                &[
                    ("path".into(), path.to_string()),
                    (
                        "return_content".into(),
                        if return_content { "true" } else { "false" }.to_string(),
                    ),
                ],
            )
            .await
        })
    }
}

/// 从页面 content 里取第一张图的 src（用来确认"改生效了"）。
pub fn first_img_src(content: &Value) -> String {
    let Some(nodes) = content.as_array() else {
        return String::new();
    };
    for node in nodes {
        let Some(children) = node.get("children").and_then(Value::as_array) else {
            continue;
        };
        for ch in children {
            if ch.get("tag").and_then(Value::as_str) == Some("img") {
                if let Some(src) = ch.pointer("/attrs/src").and_then(Value::as_str) {
                    return src.to_string();
                }
            }
        }
    }
    String::new()
}

/// telegra.ph 的 `createAccount` 返回体里没有别的东西可用；这个函数只是给
/// `pages` 模式下"没有 token"那一步做类型占位，避免调用方自己拼 JSON。
pub fn token_patch(token: &str) -> serde_json::Map<String, Value> {
    let mut m = serde_json::Map::new();
    m.insert("telegraphToken".into(), json!(token));
    m
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::HttpResponse;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    struct Fake {
        replies: Mutex<VecDeque<DResult<HttpResponse>>>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Fake {
        fn new(replies: Vec<DResult<HttpResponse>>) -> Arc<Self> {
            Arc::new(Self {
                replies: Mutex::new(replies.into()),
                seen: Mutex::new(Vec::new()),
            })
        }
        fn seen(&self) -> Vec<HttpRequest> {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    impl Transport for Fake {
        fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            self.seen
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(req);
            let mut g = self.replies.lock().unwrap_or_else(|e| e.into_inner());
            match g.pop_front() {
                Some(r) => Box::pin(async move { r }),
                None => Box::pin(async { Err("fake: 没有更多预设响应".to_string()) }),
            }
        }
    }

    fn ok(body: &str) -> DResult<HttpResponse> {
        Ok(HttpResponse {
            status: 200,
            body: body.as_bytes().to_vec(),
        })
    }

    #[tokio::test]
    async fn create_account_returns_token() {
        let fake = Fake::new(vec![ok(
            r#"{"ok":true,"result":{"access_token":"TOK","auth_url":"https://telegra.ph/auth/x"}}"#,
        )]);
        let c = TelegraphClient::new(fake.clone());
        let token = c.create_account("MangaNest -100").await.expect("应当成功");
        assert_eq!(token, "TOK");
        let body = String::from_utf8_lossy(&fake.seen()[0].body).to_string();
        assert!(body.contains("method=createAccount") || body.contains("author_name="));
        assert!(fake.seen()[0].url.ends_with("/createAccount"));
    }

    #[tokio::test]
    async fn create_page_sends_content_json_and_returns_url() {
        let fake = Fake::new(vec![ok(
            r#"{"ok":true,"result":{"path":"Book-01-01","url":"https://telegra.ph/Book-01-01","title":"书"}}"#,
        )]);
        let c = TelegraphClient::new(fake.clone());
        let content = mh_core::telegraph::content_of(
            &[(1, "F1".to_string())],
            "https://w.dev/i/",
        );
        let got = c
            .create_page("TOK", "书", &content, "MangaNest")
            .await
            .expect("应当成功");
        assert_eq!(got.path, "Book-01-01");
        assert_eq!(got.url, "https://telegra.ph/Book-01-01");
        let body = String::from_utf8_lossy(&fake.seen()[0].body).to_string();
        assert!(body.contains("access_token=TOK"));
        // content 是 JSON 文本，`[` `{` 会被百分号编码
        assert!(body.contains("content=%5B%7B"), "content 要作为 JSON 文本发：{body}");
        assert!(
            body.contains("%22src%22%3A%22https%3A%2F%2Fw.dev%2Fi%2FF1%22"),
            "图地址要按 file_id 拼进 content：{body}"
        );
    }

    #[tokio::test]
    async fn edit_page_keeps_the_path() {
        let fake = Fake::new(vec![ok(
            r#"{"ok":true,"result":{"path":"Old-Path","content":[{"tag":"figure","children":[{"tag":"img","attrs":{"src":"https://w.dev/i/NEW"}}]}]}}"#,
        )]);
        let c = TelegraphClient::new(fake.clone());
        let content = mh_core::telegraph::content_of(
            &[(1, "NEW".to_string())],
            "https://w.dev/i/",
        );
        let (page, returned) = c
            .edit_page("TOK", "Old-Path", "标题", &content, "a", true)
            .await
            .expect("应当成功");
        assert_eq!(page.path, "Old-Path", "改页面不许换 URL");
        assert_eq!(first_img_src(&returned.unwrap_or(Value::Null)), "https://w.dev/i/NEW");
        let body = String::from_utf8_lossy(&fake.seen()[0].body).to_string();
        assert!(body.contains("path=Old-Path"));
        assert!(body.contains("return_content=true"));
    }

    #[tokio::test]
    async fn error_body_becomes_a_sentence() {
        let fake = Fake::new(vec![ok(r#"{"ok":false,"error":"CONTENT_TOO_BIG"}"#)]);
        let c = TelegraphClient::new(fake);
        let err = c
            .create_page("TOK", "t", &Value::Array(Vec::new()), "")
            .await
            .expect_err("必须报错");
        assert_eq!(err, "CONTENT_TOO_BIG");
    }
}
