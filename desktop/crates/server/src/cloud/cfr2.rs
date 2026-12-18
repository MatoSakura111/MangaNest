//! Cloudflare R2：用**账号 API Token** 推出 S3 密钥。
//!
//! 为什么需要这个文件：R2 的 S3 密钥只能在控制台点出来，而用户已经把
//! API Token 填进设置了。现版 `cfr2.s3_keys` 的结论
//!
//! - R2 的 **Access Key = 这个 Token 的 id**（32 位）
//! - **Secret Key = Token 值的 sha256**（64 位）
//!
//! 所以先用 `/user/tokens/verify` 验一次 Token、拿回 id 与到期日，再派生。
//! 验不过就**抛错**，别拿一对空密钥去撞签名 —— 那样用户只会看到一句
//! 看不懂的 `SignatureDoesNotMatch`。
//!
//! 这条路的产物就是普通 S3 密钥，所以后面完全复用 `cloud::s3`，
//! 不需要第二套"控制面传输"实现。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde_json::Value;

use mh_core::sigv4::sha256_hex;

use super::{HttpRequest, Transport};

const BASE: &str = "https://api.cloudflare.com/client/v4";

/// 复制令牌时最容易混进来的字符：零宽、BOM、不换行空格、全角空格。
const SNOWFLAKE: &[char] = &['\u{200b}', '\u{200c}', '\u{200d}', '\u{feff}', '\u{a0}', '\u{3000}'];

/// 把粘进来的令牌洗干净。
///
/// `Invalid request headers (code 6003)` 十次有九次是这里：从网页复制令牌时
/// 尾巴带了一个换行或空格，或者连 `Bearer ` 一起复制了。
pub fn norm_token(t: &str) -> String {
    let mut s = t.to_string();
    for c in SNOWFLAKE {
        s = s.replace(*c, "");
    }
    let s = s.trim();
    let s = s
        .strip_prefix("Bearer ")
        .or_else(|| s.strip_prefix("bearer "))
        .unwrap_or(s);
    s.trim().to_string()
}

fn cache() -> &'static Mutex<HashMap<String, (String, String, String)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (String, String, String)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `(access_key, secret_key, expires_on)`。
pub async fn s3_keys(
    account_id: &str,
    token: &str,
    transport: &dyn Transport,
) -> Result<(String, String, String), String> {
    let token = norm_token(token);
    if token.is_empty() {
        return Err("没填 Cloudflare API Token".to_string());
    }
    let key = format!("{account_id}|{}", tail(&token, 8));
    if let Some(hit) = cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()
    {
        return Ok(hit);
    }

    let resp = transport
        .send(HttpRequest {
            method: "GET".to_string(),
            url: format!("{BASE}/user/tokens/verify"),
            headers: vec![("authorization".to_string(), format!("Bearer {token}"))],
            body: Vec::new(),
        })
        .await
        .map_err(|e| format!("Token 验不过（连不上 Cloudflare）：{e}"))?;
    let got: Value = serde_json::from_slice(&resp.body).unwrap_or(Value::Null);
    let id = got
        .pointer("/result/id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if resp.status != 200 || id.is_empty() {
        return Err(format!(
            "Token 验不过（HTTP {}）：{} —— 多半是过期了或已撤销，去设置页换一把",
            resp.status,
            cf_error(&got, &resp.body)
        ));
    }
    let expires = got
        .pointer("/result/expires_on")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let out = (id, sha256_hex(token.as_bytes()), expires);
    cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, out.clone());
    Ok(out)
}

/// Cloudflare 的错误 → 一句话。说不清就把原文带上。
fn cf_error(doc: &Value, raw: &[u8]) -> String {
    if let Some(err) = doc.pointer("/errors/0") {
        let msg = err.get("message").and_then(Value::as_str).unwrap_or("未知错误");
        let code = err
            .get("code")
            .map(|c| c.to_string())
            .unwrap_or_else(|| "?".to_string());
        return format!("{msg}（code {code}）");
    }
    let text = String::from_utf8_lossy(&raw[..raw.len().min(200)]).to_string();
    if text.is_empty() {
        "没有响应体".to_string()
    } else {
        text
    }
}

fn tail(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    chars[chars.len().saturating_sub(n)..].iter().collect()
}

/// Token 到期这件事得在界面上说一句：到期那一刻上传和看图会一起停。
/// 没验过（缓存里没有）就说不知道，不许空口保证。
pub fn token_note(expires_on: &str) -> String {
    let exp = expires_on.get(..10).unwrap_or("");
    if exp.is_empty() {
        return "这个 Token 没有设过期时间，永不过期".to_string();
    }
    // 只比日期，不引 chrono：`YYYY-MM-DD` 的字典序就是时间序
    let today = today_utc();
    if exp < today.as_str() {
        return format!("这个 Token 已经过期了（{exp}），上传会停；看图不受影响");
    }
    if exp == today {
        return format!("这个 Token 今天（{exp}）就过期，到期前换一个新的");
    }
    String::new()
}

fn today_utc() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // 复用 S3 那个日期格式化：取前 8 位再拼横线
    let stamp = super::s3::amz_date_from_unix(secs);
    format!("{}-{}-{}", &stamp[0..4], &stamp[4..6], &stamp[6..8])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Arc;

    struct Fake {
        replies: Mutex<VecDeque<Result<super::super::HttpResponse, String>>>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Fake {
        fn new(replies: Vec<Result<super::super::HttpResponse, String>>) -> Arc<Self> {
            Arc::new(Self {
                replies: Mutex::new(replies.into()),
                seen: Mutex::new(Vec::new()),
            })
        }
    }

    impl Transport for Fake {
        fn send<'a>(
            &'a self,
            req: HttpRequest,
        ) -> super::super::BoxFut<'a, Result<super::super::HttpResponse, String>> {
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

    fn ok(body: &str) -> Result<super::super::HttpResponse, String> {
        Ok(super::super::HttpResponse {
            status: 200,
            body: body.as_bytes().to_vec(),
        })
    }

    #[test]
    fn token_is_cleaned() {
        assert_eq!(norm_token("  Bearer cfut_abc\n"), "cfut_abc");
        assert_eq!(norm_token("cfut_abc\u{200b}\u{3000}"), "cfut_abc");
        assert_eq!(norm_token(""), "");
    }

    #[tokio::test]
    async fn derives_access_key_and_sha256_secret() {
        let fake = Fake::new(vec![ok(
            r#"{"success":true,"result":{"id":"abc123","status":"active","expires_on":"2030-01-01T00:00:00Z"}}"#,
        )]);
        let (ak, sk, exp) = s3_keys("acc", "cfut_TOKEN", fake.as_ref())
            .await
            .expect("应当成功");
        assert_eq!(ak, "abc123", "Access Key 就是 Token 的 id");
        assert_eq!(sk, sha256_hex(b"cfut_TOKEN"), "Secret 是 Token 值的 sha256");
        assert_eq!(exp, "2030-01-01T00:00:00Z");
        let req = &fake.seen.lock().unwrap()[0];
        assert_eq!(req.url, "https://api.cloudflare.com/client/v4/user/tokens/verify");
        assert_eq!(req.headers[0].1, "Bearer cfut_TOKEN");
    }

    #[tokio::test]
    async fn expired_token_is_a_sentence() {
        let fake = Fake::new(vec![Ok(super::super::HttpResponse {
            status: 401,
            body: br#"{"success":false,"errors":[{"code":1000,"message":"Invalid API Token"}]}"#
                .to_vec(),
        })]);
        let err = s3_keys("acc", "bad", fake.as_ref())
            .await
            .expect_err("必须报错");
        assert!(err.contains("Invalid API Token"), "{err}");
        assert!(err.contains("过期"), "{err}");
    }

    #[test]
    fn token_note_speaks_only_when_it_matters() {
        assert!(token_note("").contains("永不过期"));
        assert!(token_note("2000-01-01T00:00:00Z").contains("已经过期"));
        // 远期到期日不必打扰用户
        assert_eq!(token_note("2099-01-01T00:00:00Z"), "");
    }
}
