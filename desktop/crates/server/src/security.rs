//! 统一请求边界守卫（唯一中间件，挂在路由最外层）。
//!
//! 三件事在这里一次判完，业务 handler 不再各自写半截：
//! 1. `Host` 头白名单：回环监听模式下只放行 `127.0.0.1` / `localhost` / `[::1]`，
//!    封死 DNS rebinding（恶意网页把 `evil.example` 解析到 127.0.0.1 时，浏览器发出的
//!    `Host` 仍是 `evil.example`，peer 回环免令牌也救不了它）。局域网 `0.0.0.0` 模式
//!    额外放行私网 IP 与自定义主机名，令牌认证仍按原规则执行。
//! 2. `Sec-Fetch-Site: cross-site`：对 `/api/` 接口一律拒绝（跨站 `<img>` 读本地封面、
//!    跨站脚本调接口都在此拦住）。唯一例外：Tauri 自定义协议页面 Origin 调本机接口。
//! 3. `/api/` 写操作 `Origin` 校验：带 `Origin` 时必须落在本机回环或 Tauri 白名单内。

use std::net::{IpAddr, Ipv4Addr};
use std::sync::OnceLock;

use axum::extract::Request;
use axum::http::{header, Method, StatusCode};
use axum::middleware::Next;
use axum::response::Response;

use crate::{is_allowed_origin, json_err};

static BIND_IP: OnceLock<IpAddr> = OnceLock::new();

/// `serve()` 拿到监听器本地地址后记录绑定 IP（回环 vs 局域网模式判据）。
pub fn note_bind_ip(ip: IpAddr) {
    let _ = BIND_IP.set(ip);
}

fn is_tauri_origin(o: &str) -> bool {
    matches!(
        o.trim().to_ascii_lowercase().as_str(),
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    )
}

/// 解析 `Host` 头的 `(hostname, port)`：支持 `host`、`host:port`、`[::1]`、`[::1]:port`。
pub fn split_host_header(raw: &str) -> Option<(String, Option<u16>)> {
    let h = raw.trim();
    if h.is_empty() { return None; }
    if let Some(rest) = h.strip_prefix('[') {
        let (inner, tail) = rest.split_once(']')?;
        let port = if tail.is_empty() {
            None
        } else {
            tail.strip_prefix(':')?.parse::<u16>().ok()
        };
        return Some((inner.to_ascii_lowercase(), port));
    }
    if let Some((name, p)) = h.rsplit_once(':') {
        if p.bytes().all(|b| b.is_ascii_digit()) {
            return Some((name.to_ascii_lowercase(), p.parse::<u16>().ok()));
        }
        if h.matches(':').count() > 1 {
            return Some((h.to_ascii_lowercase(), None));
        }
        return None;
    }
    Some((h.to_ascii_lowercase(), None))
}

pub fn host_header_allowed(raw: &str, bind_ip: Option<IpAddr>) -> bool {
    let Some((name, _port)) = split_host_header(raw) else { return false };
    let loopback_host = matches!(name.as_str(), "127.0.0.1" | "localhost" | "::1");
    let loopback_bind = bind_ip.map(|ip| ip.is_loopback()).unwrap_or(true);
    if loopback_bind {
        return loopback_host;
    }
    if loopback_host {
        return true;
    }
    if let Some(b) = bind_ip {
        if name.parse::<IpAddr>().ok().as_ref() == Some(&b) {
            return true;
        }
    }
    if let Ok(ip) = name.parse::<Ipv4Addr>() {
        return ip.is_private() || ip.is_link_local() || ip.is_loopback();
    }
    name.ends_with(".local")
        || (!name.is_empty()
            && !name.starts_with('[')
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'))
}

pub async fn request_guard(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    // 单元测试 oneshot 构造的 URI 通常没有 Host 头：没有就不按域名规则拦。
    if let Some(host) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()) {
        if !host_header_allowed(host, BIND_IP.get().copied()) {
            return json_err(StatusCode::FORBIDDEN, "禁止非本机 Host 访问");
        }
    }

    if path.starts_with("/api/") {
        let sfs = req
            .headers()
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if sfs == "cross-site" {
            let origin = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()).unwrap_or("");
            if !is_tauri_origin(origin) {
                return json_err(StatusCode::FORBIDDEN, "拒绝跨站请求");
            }
        }
        let mutating = matches!(
            *req.method(),
            Method::POST | Method::PUT | Method::DELETE | Method::PATCH
        );
        if mutating {
            if let Some(raw) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
                if !is_allowed_origin(raw) {
                    return json_err(StatusCode::FORBIDDEN, "禁止跨站写操作");
                }
            }
        }
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;

    fn test_state(tag: &str) -> (std::sync::Arc<crate::state::AppState>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "mh-security-{tag}-{}-{}",
            std::process::id(),
            mh_core::clock::now_secs_f64().to_bits()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let st = crate::state::AppState::with_home(
            std::path::PathBuf::from("web"),
            dir.join("data"),
            std::sync::Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            dir.join("online-home"),
        );
        (st, dir)
    }

    #[tokio::test]
    async fn router_rejects_dns_rebinding_host_and_cross_site_api() {
        let (state, dir) = test_state("rebind");
        let router = crate::app(state);
        for (uri, host, sfs, expect_ok) in [
            ("/api/config", "evil.example:8790", None, false),
            ("/api/config", "127.0.0.1:8790", Some("cross-site"), false),
            ("/api/config", "127.0.0.1:8790", Some("same-origin"), true),
            ("/api/config", "localhost:8790", None, true),
        ] {
            let mut b = Request::builder().method("GET").uri(uri).header("host", host);
            if let Some(v) = sfs {
                b = b.header("sec-fetch-site", v);
            }
            let resp = router.clone().oneshot(b.body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(resp.status().is_success(), expect_ok, "uri={uri} host={host} sfs={sfs:?} status={}", resp.status());
            if expect_ok {
                let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
                let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                assert!(v.get("config").is_some(), "GET /api/config 返回形状应为 {{config:...}}");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pure_host_rules_cover_loopback_ipv6_and_lan() {
        assert!(host_header_allowed("127.0.0.1:8790", Some(IpAddr::V4(Ipv4Addr::LOCALHOST))));
        assert!(host_header_allowed("localhost:8790", Some(IpAddr::V4(Ipv4Addr::LOCALHOST))));
        assert!(host_header_allowed("[::1]:8790", Some(IpAddr::V4(Ipv4Addr::LOCALHOST))));
        assert!(!host_header_allowed("evil.example:8790", Some(IpAddr::V4(Ipv4Addr::LOCALHOST))));
        assert!(!host_header_allowed("evil.example", None));
        assert!(host_header_allowed("192.168.1.20:8790", Some(IpAddr::V4(Ipv4Addr::UNSPECIFIED))));
        assert!(host_header_allowed("nas.local:8790", Some(IpAddr::V4(Ipv4Addr::UNSPECIFIED))));
        assert_eq!(split_host_header("[::1]:8790"), Some(("::1".to_string(), Some(8790))));
    }
}
