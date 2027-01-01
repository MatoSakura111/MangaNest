//! 宿主桥：`/__mh_shim.js` + `/api/host/{method}`。
//!
//! 这是方案里第二个关键决策（§9-13）：**桥走 HTTP，不走 Tauri IPC**。
//! 因为页面从 `http://127.0.0.1:<port>/` 加载（远程 URL），
//! Tauri IPC 在远程页面上需要 `dangerousRemoteDomainIpcAccess` 且受 CSP 约束；
//! 而桥方法本来就在同一个进程里，HTTP 只多 0.1ms，换来的是
//! **同源、无 CSP 例外、无权限配置**。
//!
//! 垫片对外暴露 `window.manganest.api.mh_xxx(...)`，返回 Promise，
//! 所以前端 5 处调用点一行不改。
//!
//! ## 2026-11-26：窗口按钮改走**独立控制端口**
//!
//! 「没法按最小化和最大化」「在线源加载到一半软件突然最小化」。
//! 实测复现：页面同时挂 6 个慢请求（在线源取图，单个最长 2×25 秒）时，
//! `mh_shell_info` 要等 **20.6 秒**才回来 —— 浏览器对同一个 host:port
//! 只有 6 条连接，标题栏按钮的请求排在慢请求后面；用户连点的那几下
//! 全在队列里，等连接腾出来才一起执行，表现就是"按了没反应"+
//! "过一会儿突然最小化"。
//!
//! 现在控制方法走 `127.0.0.1:<ctl>`（另一个 origin = 另一份 6 条连接额度，
//! 而且只有标题栏这三颗按钮用）。主端口那条路照旧保留：控制端口没起来
//! 或者被系统挡了，垫片会自动退回同源，功能不退化。

use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use serde_json::Value;

use crate::state::AppState;

/// 主服务端口（垫片自己就是从它加载的）。
pub static MAIN_PORT: AtomicU16 = AtomicU16::new(0);
/// 控制端口。0 = 没起来（垫片走同源）。
pub static CTL_PORT: AtomicU16 = AtomicU16::new(0);

/// 垫片真身。
///
/// 要点：
/// - **已存在 `window.manganest` 就什么都不做**（不覆盖外部已注入的宿主桥）。
/// - 只对 `mh_` 开头的键返回函数：避免 Proxy 拦截 `then` / `toString` /
///   `Symbol.toPrimitive` 之类的探测器，那会让 `await`、模板字符串当场崩。
/// - 参数**原样**打包成数组，与宿主桥的位置参数语义一致。
/// - `CTL` 是控制端口；有它就优先走它（不和 `/api/` 抢那 6 条连接）。
/// - 控制端口 5 秒不回就放弃并退回同源：不允许按钮把人挂死。
pub fn shim_js(ctl: u16) -> String {
    format!(
        r#"(function () {{
  if (window.manganest && window.manganest.api) return;
  var CTL = {ctl};
  function once(url, body, ms) {{
    var ac = (typeof AbortController === "function" && ms > 0) ? new AbortController() : null;
    var t = ac ? setTimeout(function () {{ try {{ ac.abort(); }} catch (e) {{}} }}, ms) : 0;
    return fetch(url, {{
      method: "POST",
      /* text/plain = CORS 的「简单请求」，不触发 OPTIONS 预检（控制端口只加一个
         Access-Control-Allow-Origin 就够）。服务端照旧按 JSON 解析 body。 */
      headers: {{ "Content-Type": "text/plain;charset=UTF-8" }},
      body: body,
      signal: ac ? ac.signal : undefined
    }}).then(function (r) {{
      if (t) clearTimeout(t);
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }}, function (e) {{
      if (t) clearTimeout(t);
      throw e;
    }});
  }}
  function mhCall(name, args) {{
    var body = JSON.stringify(args);
    var same = "/api/host/" + name;
    /* 拖动 / 缩放要**挂到松手**才回，不能 5 秒砍断：abort 后会走同源退路，
       等于第二次 start_dragging（会多跑一个模态拖动循环，下一次点击才结束）。 */
    var longCall = (name === "mh_shell_move_start" || name === "mh_shell_drag");
    var ms = longCall ? 0 : 5000;
    if (!CTL) return once(same, body, ms);
    return once("http://127.0.0.1:" + CTL + "/api/host/" + name, body, ms)
      .catch(function (e) {{
        /* 拖动被 abort 不属于"端口挂了"：直接交给调用方，别重发 */
        if (longCall && e && e.name === "AbortError") throw e;
        return once(same, body, ms);
      }});
  }}
  window.manganest = {{
    api: new Proxy({{}}, {{
      get: function (_t, name) {{
        if (typeof name !== "string" || name.indexOf("mh_") !== 0) return undefined;
        return function () {{ return mhCall(name, Array.prototype.slice.call(arguments)); }};
      }}
    }})
  }};
}})();
"#
    )
}

/// `GET /__mh_shim.js`
pub async fn shim() -> Response {
    let ctl = CTL_PORT.load(Ordering::SeqCst);
    let mut resp = Response::new(axum::body::Body::from(shim_js(ctl)));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/javascript; charset=utf-8"),
    );
    // 垫片必须每次都是新的：它跟着程序版本走（换版后旧垫片可能调错接口）
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

/// `POST /api/host/{method}`，body 是位置参数数组（JSON）。
pub async fn call(
    State(state): State<Arc<AppState>>,
    Path(method): Path<String>,
    body: Bytes,
) -> Response {
    let args: Vec<Value> = if body.is_empty() {
        Vec::new()
    } else {
        match serde_json::from_slice::<Vec<Value>>(&body) {
            Ok(v) => v,
            Err(e) => {
                // 前端历史上发过 `{}`（对象）而不是数组；这里明确拒绝，
                // 不猜它的意图（CODESTYLE：读不到就说不知道）
                return crate::json_err(
                    StatusCode::BAD_REQUEST,
                    format!("宿主桥参数必须是 JSON 数组：{e}"),
                );
            }
        }
    };

    let host = state.host.clone();
    let m = method.clone();
    let a = args.clone();

    // 窗口操作可能是阻塞的（`mh_shell_move_start` 会挂到松手才返回，
    // 现版就是 120Hz 循环）。**必须 spawn_blocking**，否则一个拖动
    // 就把 tokio worker 卡住，700ms 轮询全部超时。
    let joined = tokio::task::spawn_blocking(move || host.call(&m, &a)).await;

    match joined {
        Ok(Ok(v)) => axum::Json(v).into_response(),
        Ok(Err(msg)) => {
            tracing::warn!(method = %method, error = %msg, "宿主方法失败");
            crate::json_fail(msg)
        }
        Err(e) => {
            tracing::error!(method = %method, error = %e, "宿主方法 panic");
            crate::json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "宿主方法内部错误（已记录日志）",
            )
        }
    }
}

/// 控制端口的独立路由。
///
/// 只放影子方法：静态资源 / 业务 API 一条都不在这儿 —— 它的唯一职责是
/// **不被业务请求挤死**。监听地址固定 127.0.0.1（见 `serve`），外面连不进来。
pub fn control_app(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/host/{method}", post(call))
        .layer(axum::middleware::from_fn(ctl_cors))
        .with_state(state)
}

/// 控制端口的 CORS：只放行**主页面那个 origin**。
///
/// 别写成 `*`：任意网页都能 `fetch('http://127.0.0.1:<ctl>/api/host/mh_shell_ctl')`
/// 把用户的窗口最小化 / 关掉。Origin 由浏览器写、页面改不了，是这里唯一可靠的判据。
async fn ctl_cors(req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let allowed = origin
        .as_deref()
        .filter(|o| is_main_origin(o))
        .map(str::to_string);

    if origin.is_some() && allowed.is_none() {
        return StatusCode::FORBIDDEN.into_response();
    }

    if req.method() == Method::OPTIONS {
        let mut r = StatusCode::NO_CONTENT.into_response();
        if let Some(o) = allowed {
            set_cors(r.headers_mut(), &o);
        }
        return r;
    }

    let mut resp = next.run(req).await;
    if let Some(o) = allowed {
        set_cors(resp.headers_mut(), &o);
    }
    resp
}

fn set_cors(h: &mut axum::http::HeaderMap, origin: &str) {
    if let Ok(v) = HeaderValue::from_str(origin) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
    }
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("POST, OPTIONS"),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("content-type"),
    );
    h.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
}

/// 主页面 origin：`http://127.0.0.1:<主端口>` / `http://localhost:<主端口>` / `tauri.localhost`。
pub(crate) fn is_main_origin(o: &str) -> bool {
    if o == "http://tauri.localhost" || o == "https://tauri.localhost" {
        return true;
    }
    let port = current_main_port();
    if port == 0 {
        return false;
    }
    o == format!("http://127.0.0.1:{port}") || o == format!("http://localhost:{port}")
}

/// 当前主端口：生产读 `MAIN_PORT`；测试下允许线程本地覆盖，隔离并发测试对全局态的影响。
fn current_main_port() -> u16 {
    #[cfg(test)]
    if let Some(p) = TEST_MAIN_PORT.with(|c| c.get()) {
        return p;
    }
    MAIN_PORT.load(Ordering::SeqCst)
}

#[cfg(test)]
thread_local! {
    static TEST_MAIN_PORT: std::cell::Cell<Option<u16>> = std::cell::Cell::new(None);
}

/// 测试用：在本线程覆盖主端口，Drop 时还原（线程本地，不污染并发测试）。
#[cfg(test)]
pub(crate) struct TestMainPort;

#[cfg(test)]
impl TestMainPort {
    pub(crate) fn set(port: u16) -> Self {
        TEST_MAIN_PORT.with(|c| c.set(Some(port)));
        Self
    }
}

#[cfg(test)]
impl Drop for TestMainPort {
    fn drop(&mut self) {
        TEST_MAIN_PORT.with(|c| c.set(None));
    }
}

/// 解析 `Origin` 为 `(scheme, hostname, port)`；只接受裸 `scheme://host[:port]`。
fn parse_origin(origin: &str) -> Option<(&'static str, String, Option<u16>)> {
    let o = origin.trim();
    let (scheme, rest) = o.split_once("://")?;
    let scheme = if scheme.eq_ignore_ascii_case("http") {
        "http"
    } else if scheme.eq_ignore_ascii_case("https") {
        "https"
    } else {
        return None;
    };
    if rest.is_empty()
        || rest.ends_with(':')
        || rest.contains(['/', '?', '#', '@', '\\'])
        || rest.chars().any(char::is_whitespace)
    {
        return None;
    }
    let bracketed = rest.starts_with('[');
    let (host, port) = crate::security::split_host_header(rest)?;
    if host.is_empty() || (!bracketed && host.contains(':')) || port == Some(0) {
        return None;
    }
    Some((scheme, host, port))
}

/// LAN 同源写校验：`Origin` 的 host:port 必须与请求 `Host` 头一致，
/// 且 `Host` 必须是非回环主机（回环/Tauri 仍由 `is_main_origin` 按 `MAIN_PORT` 钉死）。
///
/// 只用于 LAN 访问下的浏览器写请求；Host 白名单与 `Sec-Fetch-Site` 跨站拦截
/// 仍由外层 `security::request_guard` 把关。
pub(crate) fn is_lan_same_origin(origin: &str, host: Option<&str>) -> bool {
    let Some(host_raw) = host
        .map(str::trim)
        .filter(|h| !h.is_empty() && !h.ends_with(':'))
    else {
        return false;
    };
    let Some((scheme, ohost, oport)) = parse_origin(origin) else {
        return false;
    };
    let Some((hhost, hport)) = crate::security::split_host_header(host_raw) else {
        return false;
    };
    if matches!(hhost.as_str(), "127.0.0.1" | "localhost" | "::1") || ohost != hhost {
        return false;
    }
    let default_port = if scheme == "https" { 443 } else { 80 };
    oport.unwrap_or(default_port) == hport.unwrap_or(default_port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shim_guards_against_existing_bridge() {
        assert!(shim_js(0).contains("if (window.manganest && window.manganest.api) return;"));
    }

    #[test]
    fn shim_only_exposes_mh_prefixed_names() {
        // 这一条是防"Proxy 把 then/toString 也吃掉了"那类事故
        assert!(shim_js(0).contains(r#"name.indexOf("mh_") !== 0"#));
    }

    #[test]
    fn shim_posts_positional_args() {
        assert!(shim_js(0).contains(r#"JSON.stringify(args)"#));
        assert!(shim_js(0).contains(r#"Array.prototype.slice.call(arguments)"#));
    }

    /// 控制端口要真的写进垫片，而且同源退路必须还在（控制端口被系统挡时功能不退化）。
    #[test]
    fn shim_uses_control_port_with_same_origin_fallback() {
        let js = shim_js(4567);
        assert!(js.contains("var CTL = 4567;"), "垫片里没有控制端口");
        assert!(js.contains(r#""http://127.0.0.1:" + CTL + "/api/host/" + name"#));
        assert!(js.contains(r#"return once(same, body, ms);"#), "缺同源退路");
        // 拖动不能被 5 秒超时砍断（否则同源退路会再发一次 start_dragging）
        assert!(js.contains(r#"name === "mh_shell_move_start""#));
        assert!(js.contains("var ms = longCall ? 0 : 5000;"));
    }

    #[test]
    fn cors_only_for_main_origin() {
        MAIN_PORT.store(3200, Ordering::SeqCst);
        assert!(is_main_origin("http://127.0.0.1:3200"));
        assert!(is_main_origin("http://localhost:3200"));
        assert!(!is_main_origin("http://127.0.0.1:3201"));
        assert!(!is_main_origin("https://evil.example"));
        MAIN_PORT.store(0, Ordering::SeqCst);
        assert!(!is_main_origin("http://127.0.0.1:3200"));
    }

    #[test]
    fn lan_same_origin_matches_host_and_port_only() {
        assert!(is_lan_same_origin("http://192.168.1.20:8790", Some("192.168.1.20:8790")));
        assert!(is_lan_same_origin("http://NAS.local:8790", Some("nas.local:8790")));
        assert!(is_lan_same_origin("http://192.168.1.20", Some("192.168.1.20")));
        assert!(is_lan_same_origin("http://192.168.1.20:80", Some("192.168.1.20")));
        assert!(!is_lan_same_origin("http://evil.example", Some("192.168.1.20:8790")));
        assert!(!is_lan_same_origin("http://192.168.1.20:8791", Some("192.168.1.20:8790")));
        assert!(!is_lan_same_origin("http://192.168.1.20:8790/path", Some("192.168.1.20:8790")));
        assert!(!is_lan_same_origin("http://192.168.1.20:8790", Some("127.0.0.1:8790")));
        assert!(!is_lan_same_origin("http://127.0.0.1:8790", Some("127.0.0.1:8790")));
        assert!(!is_lan_same_origin("null", Some("192.168.1.20:8790")));
        assert!(!is_lan_same_origin("http://192.168.1.20:8790", None));
    }
}
