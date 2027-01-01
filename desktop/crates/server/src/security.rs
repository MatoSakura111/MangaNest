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

/// 当前绑定 IP：生产读 `BIND_IP`；测试下允许线程本地覆盖，隔离并发测试对全局态的影响。
fn current_bind_ip() -> Option<IpAddr> {
    #[cfg(test)]
    if let Some(ip) = TEST_BIND_IP.with(|c| c.get()) {
        return Some(ip);
    }
    BIND_IP.get().copied()
}

#[cfg(test)]
thread_local! {
    static TEST_BIND_IP: std::cell::Cell<Option<IpAddr>> = std::cell::Cell::new(None);
}

/// 测试用：在本线程把绑定 IP 强制成 `ip`，Drop 时还原（线程本地，不污染并发测试）。
#[cfg(test)]
pub(crate) struct TestBindIp;

#[cfg(test)]
impl TestBindIp {
    pub(crate) fn set(ip: IpAddr) -> Self {
        TEST_BIND_IP.with(|c| c.set(Some(ip)));
        Self
    }
}

#[cfg(test)]
impl Drop for TestBindIp {
    fn drop(&mut self) {
        TEST_BIND_IP.with(|c| c.set(None));
    }
}

/// 当前是否 LAN/非回环监听模式（未记录绑定 IP 时按回环严格模式处理）。
pub(crate) fn lan_mode() -> bool {
    current_bind_ip().map(|ip| !ip.is_loopback()).unwrap_or(false)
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
        if !host_header_allowed(host, current_bind_ip()) {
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
                let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok());
                let allowed = is_allowed_origin(raw)
                    || (lan_mode() && crate::host_api::is_lan_same_origin(raw, host));
                if !allowed {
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

/// R5-1：LAN 认证模式与默认回环模式下写/登录 Origin 校验的端到端行为。
/// 迁自原 `tests/lan_origin_lan.rs` 与 `tests/lan_origin_loopback.rs`（rs_panic 门禁要求内联）。
/// 用线程本地的绑定 IP / 主端口覆盖注入监听模式，避免与并发单测争用进程全局态。
#[cfg(test)]
mod lan_origin_tests {
    use std::net::IpAddr;
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    use crate::host::NullHost;

    const TOKEN: &str = "lan-token-123";
    const LAN_HOST: &str = "192.168.1.20:8790";
    const LAN_ORIGIN: &str = "http://192.168.1.20:8790";

    fn app_with_lan_auth(tag: &str) -> (axum::Router, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "mh-lan-origin-lan-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let data = dir.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let auth = crate::auth::Auth::load(&data, Some(TOKEN)).unwrap();
        let state = crate::state::AppState::with_auth(
            std::path::PathBuf::from("web"),
            data,
            Arc::new(NullHost),
            crate::cloud::Hub::real(),
            dir.join("online-home"),
            auth,
        );
        (crate::app(state), dir)
    }

    fn app_with_temp_state(tag: &str) -> (axum::Router, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "mh-lan-origin-loopback-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = crate::state::AppState::with_home(
            std::path::PathBuf::from("web"),
            dir.join("data"),
            Arc::new(NullHost),
            crate::cloud::Hub::real(),
            dir.join("online-home"),
        );
        (crate::app(state), dir)
    }

    fn post_login(host: &str, origin: &str) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header("host", host)
            .header("origin", origin)
            .header("content-type", "application/json")
            .body(Body::from(format!(r#"{{"token":"{TOKEN}"}}"#)))
            .unwrap()
    }

    fn post_write_auth(host: &str, origin: &str, cookie: &str) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri("/api/library/move_store")
            .header("host", host)
            .header("origin", origin)
            .header("cookie", cookie)
            .header("content-type", "application/json")
            .body(Body::from(r#"{"to":"","ids":[]}"#))
            .unwrap()
    }

    fn post_write(host: &str, origin: &str) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri("/api/library/move_store")
            .header("host", host)
            .header("origin", origin)
            .header("content-type", "application/json")
            .body(Body::from(r#"{"to":"","ids":[]}"#))
            .unwrap()
    }

    #[tokio::test]
    async fn lan_same_origin_login_and_write_pass() {
        let _bind = crate::security::TestBindIp::set(IpAddr::from([0, 0, 0, 0]));
        let _port = crate::host_api::TestMainPort::set(8790);
        let (router, dir) = app_with_lan_auth("ok");

        let login = router
            .clone()
            .oneshot(post_login(LAN_HOST, LAN_ORIGIN))
            .await
            .unwrap();
        assert_eq!(login.status(), StatusCode::OK, "LAN 同源登录 POST 必须通过");
        let cookie = login
            .headers()
            .get("set-cookie")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        assert!(cookie.contains(&format!("mh_at={TOKEN}")), "登录应种下令牌 cookie：{cookie}");

        let write = router
            .clone()
            .oneshot(post_write_auth(LAN_HOST, LAN_ORIGIN, &format!("mh_at={TOKEN}")))
            .await
            .unwrap();
        assert_eq!(write.status(), StatusCode::OK, "LAN 同源普通写 POST 必须通过");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn lan_cross_origin_and_cross_site_still_rejected() {
        let _bind = crate::security::TestBindIp::set(IpAddr::from([0, 0, 0, 0]));
        let _port = crate::host_api::TestMainPort::set(8790);
        let (router, dir) = app_with_lan_auth("reject");

        let evil_login = router
            .clone()
            .oneshot(post_login(LAN_HOST, "http://evil.example"))
            .await
            .unwrap();
        assert_eq!(evil_login.status(), StatusCode::FORBIDDEN, "跨站登录必须被拒");

        let evil_write = router
            .clone()
            .oneshot(post_write_auth(LAN_HOST, "http://evil.example", &format!("mh_at={TOKEN}")))
            .await
            .unwrap();
        assert_eq!(evil_write.status(), StatusCode::FORBIDDEN, "跨站写必须被拒");

        let wrong_port = router
            .clone()
            .oneshot(post_write_auth(LAN_HOST, "http://192.168.1.20:8791", &format!("mh_at={TOKEN}")))
            .await
            .unwrap();
        assert_eq!(wrong_port.status(), StatusCode::FORBIDDEN, "端口不匹配必须被拒");

        let cross_site = Request::builder()
            .method("POST")
            .uri("/api/library/move_store")
            .header("host", LAN_HOST)
            .header("origin", LAN_ORIGIN)
            .header("sec-fetch-site", "cross-site")
            .header("cookie", format!("mh_at={TOKEN}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"to":"","ids":[]}"#))
            .unwrap();
        let resp = router.oneshot(cross_site).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "Sec-Fetch-Site 跨站拦截必须保留");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn loopback_mode_allows_loopback_origin_and_rejects_cross_origin() {
        let _bind = crate::security::TestBindIp::set(IpAddr::from([127, 0, 0, 1]));
        let _port = crate::host_api::TestMainPort::set(8790);
        let (router, dir) = app_with_temp_state("loopback");

        let ok = router
            .clone()
            .oneshot(post_write("127.0.0.1:8790", "http://127.0.0.1:8790"))
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK, "回环同源写应放行");

        for (host, origin) in [
            ("127.0.0.1:8790", "http://evil.example"),
            ("127.0.0.1:8790", "http://192.168.1.20:8790"),
            // 默认回环模式下非回环 Host 本身就被 Host 白名单拦下
            ("192.168.1.20:8790", "http://192.168.1.20:8790"),
        ] {
            let resp = router
                .clone()
                .oneshot(post_write(host, origin))
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::FORBIDDEN,
                "host={host} origin={origin} 必须被拒"
            );
        }

        let login_evil = Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header("host", "127.0.0.1:8790")
            .header("origin", "http://evil.example")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"token":"whatever"}"#))
            .unwrap();
        let resp = router.oneshot(login_evil).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "跨站登录 POST 必须被拒");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
