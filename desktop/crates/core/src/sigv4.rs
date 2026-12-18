//! AWS SigV4 签名（S3 / R2 / B2 共用）。
//!
//! **为什么自己算而不是拉 SDK**：SigV4 就是一条 HMAC-SHA256 链，
//! `hmac` + `sha2` 两个纯 Rust crate 足够。引 `aws-sdk-s3` 会把编译时间
//! 从秒级推到分钟级，还会拖进一整棵 tokio/aws-smithy 依赖树。
//!
//! **必须用官方测试向量验收**：签名算错时云端只回一句
//! `SignatureDoesNotMatch`，不说差在哪。现版 `selftest.py` 就是这么钉的，
//! 这里搬同一组向量（AWS 文档的 GET Object 示例）。

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

/// 固定服务名（S3 兼容接口都用这个）。
const SERVICE: &str = "s3";

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    // HMAC 接受任意长度密钥，`new_from_slice` 不会失败（除非密钥长度非法，
    // 而这里密钥来自 `Vec<u8>`/字面量，不存在长度问题）
    let mut m = match HmacSha256::new_from_slice(key) {
        Ok(m) => m,
        Err(_) => return Vec::new(),
    };
    m.update(msg.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// `AWS4<secret>` → 日期 → 区域 → 服务 → `aws4_request` 的四级派生。
pub fn signing_key(secret: &str, datestamp: &str, region: &str) -> Vec<u8> {
    let k = hmac(format!("AWS4{secret}").as_bytes(), datestamp);
    let k = hmac(&k, region);
    let k = hmac(&k, SERVICE);
    hmac(&k, "aws4_request")
}

/// `urllib.parse.quote` 的等价实现（逐字节，大写 hex）。
///
/// `keep_slash=true` 对应 `quote(path, safe="/~")`；`false` 对应
/// `quote(k, safe="-_.~")`（canonical query 用）。
pub fn uri_encode(s: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        let plain = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~')
            || (keep_slash && b == b'/');
        if plain {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// canonical query：按键排序、键值都编码；空值也保留 `=`。
pub fn canonical_query(params: &[(String, String)]) -> String {
    let mut items: Vec<(String, String)> = params.to_vec();
    items.sort_by(|a, b| a.0.cmp(&b.0));
    items
        .into_iter()
        .map(|(k, v)| format!("{}={}", uri_encode(&k, false), uri_encode(&v, false)))
        .collect::<Vec<_>>()
        .join("&")
}

/// 一次签名的输入。
pub struct SignInput<'a> {
    pub method: &'a str,
    /// 完整 URL（只要 host 与 path）
    pub url: &'a str,
    /// 额外请求头（不含 host / x-amz-*，这几个由函数补）
    pub headers: &'a [(String, String)],
    /// body 的 sha256 hex；空 body 用 `e3b0c442...`
    pub payload_hash: &'a str,
    pub access_key: &'a str,
    pub secret_key: &'a str,
    pub region: &'a str,
    /// `YYYYMMDDTHHMMSSZ`
    pub amz_date: &'a str,
    pub query: &'a [(String, String)],
}

/// 空 body 的 sha256（常量，省得每次算）。
pub const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// 算出 `Authorization` 头（以及要补发出去的 `x-amz-date` / `x-amz-content-sha256`）。
pub struct Signed {
    pub authorization: String,
    pub amz_date: String,
    pub payload_hash: String,
    pub signed_headers: String,
}

pub fn sign_v4(input: &SignInput) -> Option<Signed> {
    let (scheme, rest) = input.url.split_once("://")?;
    if scheme.is_empty() {
        return None;
    }
    let (netloc, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if netloc.is_empty() {
        return None;
    }
    let datestamp = input.amz_date.get(..8)?;

    // 头：小写 + trim，再补 host / x-amz-*
    let mut h: Vec<(String, String)> = input
        .headers
        .iter()
        .map(|(k, v)| (k.to_lowercase(), v.trim().to_string()))
        .collect();
    let put = |h: &mut Vec<(String, String)>, k: &str, v: &str| {
        match h.iter_mut().find(|(kk, _)| kk == k) {
            Some((_, vv)) => *vv = v.to_string(),
            None => h.push((k.to_string(), v.to_string())),
        }
    };
    put(&mut h, "host", netloc);
    put(&mut h, "x-amz-content-sha256", input.payload_hash);
    put(&mut h, "x-amz-date", input.amz_date);
    h.sort_by(|a, b| a.0.cmp(&b.0));

    let signed_headers = h
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");
    let canonical_headers: String = h.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        input.method.to_uppercase(),
        if path.is_empty() { "/" } else { path },
        canonical_query(input.query),
        canonical_headers,
        signed_headers,
        input.payload_hash
    );

    let scope = format!("{datestamp}/{}/s3/aws4_request", input.region);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{}\n{}",
        input.amz_date,
        scope,
        sha256_hex(canonical_request.as_bytes())
    );

    let key = signing_key(input.secret_key, datestamp, input.region);
    let sig: String = hmac(&key, &string_to_sign)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    Some(Signed {
        authorization: format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={sig}",
            input.access_key
        ),
        amz_date: input.amz_date.to_string(),
        payload_hash: input.payload_hash.to_string(),
        signed_headers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **AWS 官方测试向量**（S3 GET Object 示例）。
    /// 现版 `selftest.py` 用同一组；签名算错时云端只会回 `SignatureDoesNotMatch`，
    /// 不说差在哪，所以这条测试是唯一能提前发现问题的闸门。
    #[test]
    fn matches_aws_official_vector() {
        let headers = vec![("range".to_string(), "bytes=0-9".to_string())];
        let got = sign_v4(&SignInput {
            method: "GET",
            url: "https://examplebucket.s3.amazonaws.com/test.txt",
            headers: &headers,
            payload_hash: EMPTY_SHA256,
            access_key: "AKIAIOSFODNN7EXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            region: "us-east-1",
            amz_date: "20130524T000000Z",
            query: &[],
        })
        .expect("签名应当成功");

        assert!(
            got.authorization.ends_with(
                "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
            ),
            "签名为 {}", got.authorization
        );
        assert_eq!(
            got.signed_headers, "host;range;x-amz-content-sha256;x-amz-date",
            "signedHeaders 必须按字典序"
        );
    }

    #[test]
    fn empty_body_hash_is_the_known_constant() {
        assert_eq!(sha256_hex(b""), EMPTY_SHA256);
    }

    #[test]
    fn uri_encode_matches_quote_rules() {
        // 斜杠与 ~ 保留
        assert_eq!(uri_encode("/a/b c", true), "/a/b%20c");
        assert_eq!(uri_encode("/a/b~c", true), "/a/b~c");
        // 斜杠被编码（只保留 -_.~）
        assert_eq!(uri_encode("a/b", false), "a%2Fb");
        // 中文按 UTF-8 逐字节、大写十六进制
        assert_eq!(uri_encode("中", false), "%E4%B8%AD");
        // 已经是 percent 的 % 要被转义（否则双重编码）
        assert_eq!(uri_encode("%41", false), "%2541");
    }

    #[test]
    fn canonical_query_sorts_and_keeps_empty() {
        let q = vec![
            ("b".to_string(), "2".to_string()),
            ("a".to_string(), "1".to_string()),
            ("c".to_string(), "".to_string()),
        ];
        assert_eq!(canonical_query(&q), "a=1&b=2&c=");
    }

    #[test]
    fn signing_key_is_deterministic() {
        let a = signing_key("secret", "20130524", "us-east-1");
        let b = signing_key("secret", "20130524", "us-east-1");
        assert_eq!(a, b);
        assert_ne!(a, signing_key("secret", "20130525", "us-east-1"));
        assert_ne!(a, signing_key("secret", "20130524", "eu-west-1"));
    }

    #[test]
    fn bad_url_is_rejected_not_panicked() {
        let got = sign_v4(&SignInput {
            method: "GET",
            url: "not-a-url",
            headers: &[],
            payload_hash: EMPTY_SHA256,
            access_key: "a",
            secret_key: "b",
            region: "r",
            amz_date: "20130524T000000Z",
            query: &[],
        });
        assert!(got.is_none(), "没有 scheme 应当回 None");
    }
}
