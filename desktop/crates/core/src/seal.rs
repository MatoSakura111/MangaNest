//! K4：密钥落盘加密（Windows DPAPI）。
//!
//! 与 `backend/seal.py` 逐条对齐。**这是 P1 里唯一"做错了用户要重填所有账号"的地方**，
//! 所以它单独一个文件、单独一组测试。
//!
//! 语义（照抄现版，不要"优化"）：
//!
//! | 情况 | 行为 |
//! |---|---|
//! | 明文 → `enc:v1:` + base64(DPAPI blob) | `seal()` |
//! | 已是密文 / 空 / DPAPI 不可用 | **原样返回**（绝不因为加密失败而存不下去） |
//! | 读：认前缀才解密，不认就当明文 | 老配置一条都不用迁移 |
//! | 读：是密文却解不开 | **抛错**（调用方当空值 + 记日志），不许返回半截乱码 |
//!
//! ⚠ DPAPI 密文绑定"当前 Windows 用户 + 当前机器"。开发机解不开用户机器上的密文，
//! 所以验证必须在**同一台机器**上双向做（见本文件测试）。

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;

/// 密文前缀。改算法才换它 —— 以后认新前缀、旧值继续能读。
pub const PREFIX: &str = "enc:v1:";
/// 跨电脑云端快照凭据加密前缀（基于共享云端凭据派生的对称密钥，Encrypt-then-MAC）。
pub const SYNC_PREFIX: &str = "enc:sync1:";

#[derive(Debug, thiserror::Error)]
pub enum SealError {
    #[error("这台机器没有 DPAPI，解不开密文")]
    Unavailable,
    #[error("解密失败（config.json 多半是从别的电脑/用户拷来的）：{0}")]
    Dpapi(String),
    #[error("密文不是合法 base64：{0}")]
    Base64(String),
    #[error("解出来的不是 UTF-8 文本")]
    NotUtf8,
}

#[inline]
pub fn is_sealed(v: &str) -> bool {
    v.starts_with(PREFIX)
}

#[inline]
pub fn is_sync_sealed(v: &str) -> bool {
    v.starts_with(SYNC_PREFIX)
}

fn sync_keys(secret: &str) -> ([u8; 32], [u8; 32]) {
    use sha2::{Digest, Sha256};
    let mut h_enc = Sha256::new();
    h_enc.update(b"manganest-sync-enc-v1:");
    h_enc.update(secret.as_bytes());
    let enc_key: [u8; 32] = h_enc.finalize().into();

    let mut h_mac = Sha256::new();
    h_mac.update(b"manganest-sync-mac-v1:");
    h_mac.update(secret.as_bytes());
    let mac_key: [u8; 32] = h_mac.finalize().into();
    (enc_key, mac_key)
}

fn sync_xor(enc_key: &[u8; 32], nonce: &[u8; 16], data: &[u8]) -> Vec<u8> {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    type HmacSha256 = Hmac<Sha256>;
    let mut out = Vec::with_capacity(data.len());
    for (idx, chunk) in data.chunks(32).enumerate() {
        let Ok(mut m) = HmacSha256::new_from_slice(enc_key) else {
            return Vec::new();
        };
        m.update(nonce);
        m.update(&(idx as u64).to_le_bytes());
        let block = m.finalize().into_bytes();
        for (b, k) in chunk.iter().zip(block.iter()) {
            out.push(b ^ k);
        }
    }
    out
}

fn sync_mac(mac_key: &[u8; 32], nonce: &[u8; 16], ct: &[u8]) -> [u8; 32] {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    type HmacSha256 = Hmac<Sha256>;
    let Ok(mut m) = HmacSha256::new_from_slice(mac_key) else {
        return [0u8; 32];
    };
    m.update(SYNC_PREFIX.as_bytes());
    m.update(nonce);
    m.update(ct);
    m.finalize().into_bytes().into()
}

/// 用共享密钥把敏感凭据加密后放入云端快照（跨电脑可解密）。
pub fn seal_with_secret(text: &str, secret: &str) -> String {
    if text.is_empty() || is_sync_sealed(text) || secret.trim().is_empty() {
        return text.to_string();
    }
    let mut nonce = [0u8; 16];
    if !random_bytes(&mut nonce) {
        // 随机数取不到时原样返回明文，与 seal() 口径一致：绝不因加密失败丢凭据。
        return text.to_string();
    }
    let (enc_key, mac_key) = sync_keys(secret.trim());
    let ct = sync_xor(&enc_key, &nonce, text.as_bytes());
    let tag = sync_mac(&mac_key, &nonce, &ct);
    let mut blob = Vec::with_capacity(16 + ct.len() + 32);
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&ct);
    blob.extend_from_slice(&tag);
    format!("{SYNC_PREFIX}{}", B64.encode(blob))
}

/// 解密云端快照里的敏感凭据；非 `enc:sync1:` 前缀按原样返回，密钥不对/被篡改报错。
pub fn unseal_with_secret(text: &str, secret: &str) -> Result<String, SealError> {
    if !is_sync_sealed(text) {
        return Ok(text.to_string());
    }
    if secret.trim().is_empty() {
        return Err(SealError::Unavailable);
    }
    let raw = B64
        .decode(&text[SYNC_PREFIX.len()..])
        .map_err(|e| SealError::Base64(e.to_string()))?;
    if raw.len() < 48 {
        return Err(SealError::Base64("密文长度不足".to_string()));
    }
    let (nonce_s, rest) = raw.split_at(16);
    let (ct, tag_s) = rest.split_at(rest.len() - 32);
    let mut nonce = [0u8; 16];
    nonce.copy_from_slice(nonce_s);
    let (enc_key, mac_key) = sync_keys(secret.trim());
    let expected = sync_mac(&mac_key, &nonce, ct);
    let diff = expected
        .iter()
        .zip(tag_s.iter())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b));
    if diff != 0 {
        return Err(SealError::Dpapi("MAC 校验失败".to_string()));
    }
    let plain = sync_xor(&enc_key, &nonce, ct);
    String::from_utf8(plain).map_err(|_| SealError::NotUtf8)
}

/// 生成密码学安全随机字节（Windows 下走 `BCryptGenRandom`）。
pub fn random_bytes(buf: &mut [u8]) -> bool {
    #[cfg(windows)]
    {
        use windows::Win32::Security::Cryptography::{
            BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        };
        // SAFETY: buf 为有效可写切片，长度由 buf.len() 保证。
        unsafe { BCryptGenRandom(None, buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG).is_ok() }
    }
    #[cfg(not(windows))]
    {
        std::fs::File::open("/dev/urandom")
            .and_then(|mut f| std::io::Read::read_exact(&mut f, buf))
            .is_ok()
    }
}

/// DPAPI 是否可用。现版缓存这个结果；这里用 `OnceLock` 等价实现。
pub fn available() -> bool {
    #[cfg(windows)]
    {
        use std::sync::OnceLock;
        static OK: OnceLock<bool> = OnceLock::new();
        *OK.get_or_init(|| {
            // 拿一段空数据试一次：能加能解才算可用
            let probe = b"mh-probe";
            match protect(probe) {
                Ok(blob) => unprotect(&blob).map(|v| v == probe).unwrap_or(false),
                Err(_) => false,
            }
        })
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 明文 → `enc:v1:…`。已是密文 / 空 / 不可用 → 原样返回。
///
/// **失败绝不报错**：加密不上不应该让配置存不下去（现版同样的取舍）。
pub fn seal(text: &str) -> String {
    if text.is_empty() || is_sealed(text) {
        return text.to_string();
    }
    #[cfg(windows)]
    {
        match protect(text.as_bytes()) {
            Ok(blob) => format!("{PREFIX}{}", B64.encode(blob)),
            Err(e) => {
                tracing::warn!(error = %e, "加密失败，按明文落盘");
                text.to_string()
            }
        }
    }
    #[cfg(not(windows))]
    {
        text.to_string()
    }
}

/// `enc:v1:…` → 明文。不是密文原样返回；是密文却解不开 → `Err`。
pub fn unseal(text: &str) -> Result<String, SealError> {
    if !is_sealed(text) {
        return Ok(text.to_string());
    }
    #[cfg(windows)]
    {
        let raw = B64
            .decode(&text[PREFIX.len()..])
            .map_err(|e| SealError::Base64(e.to_string()))?;
        let plain = unprotect(&raw).map_err(|e| SealError::Dpapi(e.to_string()))?;
        String::from_utf8(plain).map_err(|_| SealError::NotUtf8)
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(SealError::Unavailable)
    }
}

#[cfg(windows)]
mod dpapi {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    fn blob_of(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        }
    }

    /// 把 DPAPI 给出的缓冲拷出来并立刻释放（不释放就是泄漏）。
    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(HLOCAL(out.pbData as *mut core::ffi::c_void));
        v
    }

    pub fn protect(data: &[u8]) -> windows::core::Result<Vec<u8>> {
        let input = blob_of(data);
        let mut out = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptProtectData(
                &input,
                windows::core::PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )?;
            Ok(take(out))
        }
    }

    pub fn unprotect(data: &[u8]) -> windows::core::Result<Vec<u8>> {
        let input = blob_of(data);
        let mut out = CRYPT_INTEGER_BLOB::default();
        let mut descr = windows::core::PWSTR::null();
        unsafe {
            CryptUnprotectData(
                &input,
                Some(&mut descr),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )?;
            if !descr.is_null() {
                let _ = LocalFree(HLOCAL(descr.0 as *mut core::ffi::c_void));
            }
            Ok(take(out))
        }
    }
}

#[cfg(windows)]
use dpapi::{protect, unprotect};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_detection() {
        assert!(is_sealed("enc:v1:AAAA"));
        assert!(!is_sealed("AQAAANCMnd8BFdERjHoAwE"));
        assert!(!is_sealed(""));
    }

    #[cfg(windows)]
    #[test]
    fn roundtrip_on_this_machine() {
        if !available() {
            eprintln!("跳过：本机没有 DPAPI");
            return;
        }
        let plain = "8601977021:AAGRHYTc6KjoD6e5h5ze2wqd7nY2LedL1R8";
        let sealed = seal(plain);
        assert!(is_sealed(&sealed), "应当带 enc:v1: 前缀：{sealed}");
        assert_ne!(sealed, plain, "不能是明文");
        assert!(!sealed.contains(plain), "密文里不许出现明文");
        assert_eq!(unseal(&sealed).unwrap(), plain, "必须能解回原文");
    }

    #[cfg(windows)]
    #[test]
    fn already_sealed_is_not_double_sealed() {
        if !available() {
            return;
        }
        let once = seal("secret-value");
        let twice = seal(&once);
        assert_eq!(once, twice, "已经加密的不许再套一层");
        assert_eq!(once.matches(PREFIX).count(), 1);
    }

    #[test]
    fn empty_and_plain_pass_through() {
        assert_eq!(seal(""), "");
        assert_eq!(unseal("").unwrap(), "");
        // 非密文原样返回（老配置兼容）
        assert_eq!(unseal("plain-token").unwrap(), "plain-token");
    }

    #[test]
    fn sync_secret_roundtrip_and_tamper_detection() {
        let plain = "webdav-secret-password-123";
        let secret = "bucket-secret-key";
        let sealed = seal_with_secret(plain, secret);
        assert!(is_sync_sealed(&sealed));
        assert_ne!(sealed, plain);
        assert!(!sealed.contains(plain));
        assert_eq!(seal_with_secret(&sealed, secret), sealed);
        assert_eq!(unseal_with_secret(&sealed, secret).unwrap(), plain);
        assert!(unseal_with_secret(&sealed, "wrong-secret").is_err());

        let mut tampered = sealed.clone();
        let last = tampered.pop().unwrap_or('A');
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        assert!(unseal_with_secret(&tampered, secret).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn broken_ciphertext_is_an_error_not_garbage() {
        // 前缀对但 base64 坏 → 必须报错
        let err = unseal("enc:v1:!!!not-base64!!!").unwrap_err();
        assert!(matches!(err, SealError::Base64(_)), "实际 {err:?}");

        // 前缀对、base64 也对，但不是本机/本用户的 DPAPI blob → 必须报错
        let err2 = unseal("enc:v1:AAAA").unwrap_err();
        assert!(
            matches!(err2, SealError::Dpapi(_) | SealError::NotUtf8),
            "不认识的密文要报错，不许返回半截乱码：{err2:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn matches_dpapi_blob_shape() {
        if !available() {
            return;
        }
        // 密文形状：enc:v1: + base64(DPAPI blob)
        // DPAPI blob 以 01 00 00 00（版本 1）开头 → base64 常见开头是 AQAA
        let sealed = seal("x");
        let b64 = &sealed[PREFIX.len()..];
        assert!(
            b64.starts_with("AQAA"),
            "DPAPI v1 blob 的 base64 开头应当是 AQAA（与现版一致），实际 {b64}"
        );
    }
}
