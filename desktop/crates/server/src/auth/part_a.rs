use super::*;

/// 认证 cookie 名。改名会让所有已登录的浏览器掉线，别随手改。
pub const COOKIE: &str = "mh_at";

/// 失败锁定：阈值 / 时长。
pub(super) const MAX_FAILS: u32 = 5;

pub(super) const LOCK_FOR: Duration = Duration::from_secs(60);

/// 不需要令牌的路径（**精确匹配**或明确前缀，不用"包含"判断）。
///
/// `index.html` 与前端 JS 必须放行：登录页自己就是静态资源，
/// 拦了就成了"要登录才能看到登录页"。
pub(super) const OPEN_EXACT: [&str; 2] = ["/__mh_shim.js", "/api/auth/state"];

pub(super) const OPEN_PREFIX: [&str; 1] = ["/api/auth/"];

/// 认证状态。挂在 `AppState` 上。
pub struct Auth {
    /// `None` = 没开认证（只监听回环时的默认行为）。
    pub(super) token: Option<String>,
    pub(super) path: PathBuf,
    pub(super) fails: Mutex<HashMap<IpAddr, (u32, Instant)>>,
}

impl Auth {
    /// 不启用认证（回环监听）。
    pub fn disabled() -> Self {
        Self {
            token: None,
            path: PathBuf::new(),
            fails: Mutex::new(HashMap::new()),
        }
    }

    /// 启用认证：读 `data/auth.json`，没有就生成一份。
    ///
    /// `given` 是用户在命令行给的令牌；给了就用它**并且写盘** ——
    /// 不写盘的话下次重启会重新生成一个随机令牌，用户手里那个当场作废，
    /// 表现就是"昨天还能连，今天又要去电脑上抄一遍"。
    pub fn load(data_dir: &Path, given: Option<&str>) -> Result<Self, String> {
        let path = data_dir.join("auth.json");
        let token = match given.map(str::trim) {
            Some(t) if !t.is_empty() => {
                let t = Self::check_strength(t)?.to_string();
                // 只在内容不同时才写，避免每次启动都碰一次磁盘
                if read_token(&path).as_deref() != Some(t.as_str()) {
                    write_token(&path, &t)?;
                }
                Some(t)
            }
            _ => match read_token(&path) {
                Some(t) => Some(t),
                None => {
                    let t = new_token();
                    write_token(&path, &t)?;
                    Some(t)
                }
            },
        };
        Ok(Self {
            token,
            path,
            fails: Mutex::new(HashMap::new()),
        })
    }

    /// 令牌太弱就不许用（这是唯一挡住"1234"这种东西的地方）。
    pub(super) fn check_strength(t: &str) -> Result<&str, String> {
        if t.chars().count() < 8 {
            return Err("令牌至少 8 个字符（局域网里别人也能猜到的不算）".to_string());
        }
        Ok(t)
    }

    pub fn enabled(&self) -> bool {
        self.token.is_some()
    }

    /// 当前令牌（给用户在控制台/日志里抄）。仅本机可见，不进出网响应。
    pub fn token_of(&self) -> Option<&str> {
        self.token.as_deref()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 校验一个候选令牌。**定长比较**，别用 `==`（时序侧信道理论上能挨个猜出来）。
    pub(super) fn matches(&self, got: &str) -> bool {
        let Some(want) = self.token.as_deref() else {
            return true;
        };
        let a = got.as_bytes();
        let b = want.as_bytes();
        if a.len() != b.len() {
            return false;
        }
        let mut diff = 0u8;
        for (x, y) in a.iter().zip(b.iter()) {
            diff |= x ^ y;
        }
        diff == 0
    }

    /// 记一次失败；到阈值就锁 `LOCK_FOR`。表有硬上限 4096，防旧 IP 条目永久驻留（T06-01）。
    pub(super) fn note_fail(&self, ip: IpAddr) {
        const MAX_ENTRIES: usize = 4096;
        let now = Instant::now();
        let mut g = self.fails.lock().unwrap_or_else(|e| e.into_inner());
        g.retain(|_, v| v.1.elapsed() < LOCK_FOR || v.0 >= MAX_FAILS);
        if g.len() >= MAX_ENTRIES && !g.contains_key(&ip) {
            while g.len() >= MAX_ENTRIES {
                let victim = g
                    .iter()
                    .filter(|(_, v)| v.1.elapsed() >= LOCK_FOR)
                    .min_by_key(|(_, v)| v.1)
                    .map(|(k, _)| *k)
                    .or_else(|| g.iter().min_by_key(|(_, v)| v.1).map(|(k, _)| *k));
                match victim {
                    Some(k) => {
                        g.remove(&k);
                    }
                    None => break,
                }
            }
        }
        let e = g.entry(ip).or_insert((0, now));
        e.0 += 1;
        e.1 = now;
    }

    /// 这个 IP 现在能不能再试。
    pub(super) fn locked(&self, ip: IpAddr) -> bool {
        let mut g = self.fails.lock().unwrap_or_else(|e| e.into_inner());
        match g.get(&ip) {
            Some((n, at)) if *n >= MAX_FAILS => {
                if at.elapsed() < LOCK_FOR {
                    return true;
                }
                // 锁过期 → 清零，允许再试
                g.remove(&ip);
                false
            }
            _ => false,
        }
    }

    pub(super) fn clear_fails(&self, ip: IpAddr) {
        let mut g = self.fails.lock().unwrap_or_else(|e| e.into_inner());
        g.remove(&ip);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auth_with_empty_fails() -> Auth {
        Auth {
            token: None,
            path: PathBuf::new(),
            fails: Mutex::new(HashMap::new()),
        }
    }

    #[test]
    fn fails_table_is_bounded_under_ip_flood() {
        let a = auth_with_empty_fails();
        for i in 0..5000u32 {
            a.note_fail(IpAddr::from([10, (i >> 16) as u8, (i >> 8) as u8, i as u8]));
        }
        let len = a.fails.lock().unwrap_or_else(|e| e.into_inner()).len();
        assert!(len <= 4096, "fails 表上限失效：{len}");
    }

    #[test]
    fn note_fail_evicts_expired_unlocked_entries() {
        let a = auth_with_empty_fails();
        let old = IpAddr::from([10, 0, 0, 9]);
        a.fails
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(old, (0, Instant::now() - LOCK_FOR - LOCK_FOR));
        a.note_fail(IpAddr::from([10, 0, 0, 10]));
        let g = a.fails.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!g.contains_key(&old));
        assert_eq!(g.get(&IpAddr::from([10, 0, 0, 10])).map(|v| v.0), Some(1));
    }
}

/// 密码学安全随机令牌（Windows 下走 `BCryptGenRandom`）。
pub(super) fn new_token() -> String {
    let mut buf = [0u8; 32];
    if !mh_core::seal::random_bytes(&mut buf) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id() as u128;
        let mut x = now ^ (pid << 64) ^ (&buf as *const _ as u128);
        for chunk in buf.chunks_mut(16) {
            x = x
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let bytes = x.to_le_bytes();
            let n = chunk.len().min(16);
            chunk[..n].copy_from_slice(&bytes[..n]);
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

pub(super) fn read_token(path: &Path) -> Option<String> {
    let raw = std::fs::read(path).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    let t = v.get("token")?.as_str()?.trim().to_string();
    if t.is_empty() {
        None
    } else {
        Some(t)
    }
}

pub(super) fn write_token(path: &Path, token: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("建不了目录 {}：{e}", dir.display()))?;
    }
    let doc = json!({ "token": token, "createdAt": now_secs() });
    mh_core::atomic::atomic_json(path, &doc, Some(2))
        .map_err(|e| format!("令牌写不进去：{e}"))
}

pub(super) fn is_loopback(addr: Option<SocketAddr>) -> bool {
    match addr {
        Some(a) => a.ip().is_loopback(),
        // 拿不到 peer（理论上不会发生）：当作**不是**回环，走认证。
        None => false,
    }
}

/// 这条路径要不要令牌。
///
/// 逻辑：数据接口要；`/api/auth/*` 与垫片不要；其它（静态文件）要。
/// 静态文件也拦，因为 `index.html` 里的 JS 一进来就会拉 `/api/config`，
/// 放行页面等于让未认证的人先看到一个空壳再报错，不如直接给登录页。
pub(super) fn is_open(path: &str) -> bool {
    if OPEN_EXACT.contains(&path) {
        return true;
    }
    OPEN_PREFIX.iter().any(|p| path.starts_with(p))
}

/// 从 `Cookie` 头里挑出令牌。
pub(super) fn cookie_token(req: &Request) -> String {
    for v in req.headers().get_all(header::COOKIE) {
        let Ok(s) = v.to_str() else { continue };
        for part in s.split(';') {
            let part = part.trim();
            if let Some(rest) = part.strip_prefix(&format!("{COOKIE}=")) {
                return rest.to_string();
            }
        }
    }
    String::new()
}

/// 认证中间件。
pub async fn guard(
    State(state): State<std::sync::Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let auth = &state.auth;
    if !matches!(
        req.method(),
        &axum::http::Method::GET | &axum::http::Method::HEAD | &axum::http::Method::OPTIONS
    ) {
        if let Some(origin) = req
            .headers()
            .get(axum::http::header::ORIGIN)
            .and_then(|v| v.to_str().ok())
        {
            // 回环/Tauri 写操作刻意用 host_api::is_main_origin 钉死 MAIN_PORT（MAIN_PORT==0 时 fail closed），
            // 与 lib.rs::is_allowed_origin 的宽口径回环/Tauri 白名单分层，不合并以免削弱防跨站约束。
            // LAN 模式（实际绑定非回环）只额外放行与请求 Host 完全同源的 Origin，
            // 且 Host 必须非回环；Host 白名单与 Sec-Fetch-Site 由外层 security::request_guard 继续把关。
            let host = req
                .headers()
                .get(axum::http::header::HOST)
                .and_then(|v| v.to_str().ok());
            if !crate::host_api::is_main_origin(origin)
                && !(crate::security::lan_mode()
                    && crate::host_api::is_lan_same_origin(origin, host))
            {
                return (
                    StatusCode::FORBIDDEN,
                    axum::Json(json!({"ok": false, "error": "禁止跨站写操作"})),
                )
                    .into_response();
            }
        }
    }
    // peer 从**请求扩展**里手取，不用 `ConnectInfo` 提取器：
    //  - 提取器在"没走真 socket"时（单测 `oneshot` 直接调 Router）会失败，
    //    让整批路由回 500；
    //  - `Option<ConnectInfo<_>>` 又过不了 Handler 的 trait 约束。
    // 手取还顺带做到：拿不到 peer 就 fail closed（按非回环处理）。
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(a)| *a);
    if !auth.enabled() {
        return next.run(req).await;
    }
    if is_loopback(peer) {
        return next.run(req).await;
    }

    let path = req.uri().path().to_string();
    if is_open(&path) {
        return next.run(req).await;
    }

    let ip = peer.map(|a| a.ip()).unwrap_or(IpAddr::from([0, 0, 0, 0]));
    if auth.locked(ip) {
        return locked_response();
    }

    let got = cookie_token(&req);
    if !got.is_empty() && auth.matches(&got) {
        auth.clear_fails(ip);
        return next.run(req).await;
    }

    // 只在**确实带了错令牌**时计一次失败。
    //
    // 不能"没带 cookie 也算失败"：浏览器打开一个页面会并发拉几十个 JS/CSS/图，
    // 那全是没 cookie 的请求，一次就把阈值撑爆，用户第五个资源之后连登录页
    // 本身都进不去（表现是"一直 429，清 cookie 也没用"）。踩过。
    // 暴力破解要猜的是令牌值，所以只数"带了值但不对"的。
    if !got.is_empty() {
        auth.note_fail(ip);
    }
    // 数据接口回 401 + JSON（前端 fetch 能读懂）；
    // 页面请求回登录页（界面看到的是个能填密码的界面，不是一段 JSON）。
    if path.starts_with("/api/") {
        return (
            StatusCode::UNAUTHORIZED,
            axum::Json(json!({"ok": false, "error": "需要登录：先打开首页输入访问令牌"})),
        )
            .into_response();
    }
    // 页面（含 `/`）给登录页；**其它静态资源给 401**。
    // 给登录页 HTML 是错的：浏览器请求 `core.js` 拿到一段 HTML 会报
    // "Unexpected token '<'"，界面看到的是白屏 + 一堆语法错误，而不是"该登录了"。
    // 401 才是对的状态码（顺带让 `<script>` 的 onerror 能触发）。
    if path == "/" || path.ends_with(".html") || path.ends_with(".htm") {
        return login_page();
    }
    let mut resp = (StatusCode::UNAUTHORIZED, "需要登录：先打开首页输入访问令牌").into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    resp
}

pub(super) fn locked_response() -> Response {
    (
        StatusCode::TOO_MANY_REQUESTS,
        axum::Json(json!({
            "ok": false,
            "error": format!("试太多次了，{} 秒后再来", LOCK_FOR.as_secs())
        })),
    )
        .into_response()
}

/// 登录页。**内联**在二进制里：不依赖 `web/` 目录，也不会被静态目录穿越影响。
pub(super) fn login_page() -> Response {
    let html = r##"<!DOCTYPE html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#14171d">
<title>MangaNest · 登录</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  background:#14171d;color:#e8ebf0;
  font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
.card{width:min(92vw,380px);background:#1c2029;border:1px solid #2a2f3a;border-radius:16px;
  padding:28px 24px;box-shadow:0 18px 48px rgba(0,0,0,.45)}
h1{margin:0 0 6px;font-size:19px;font-weight:600}
p.sub{margin:0 0 20px;color:#8b93a3;font-size:13px;line-height:1.5}
label{display:block;font-size:12px;color:#8b93a3;margin-bottom:6px}
input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #333947;
  background:#12151b;color:#e8ebf0;font-size:15px;letter-spacing:.3px}
input:focus{outline:none;border-color:#4b7bec}
button{width:100%;margin-top:14px;padding:11px;border:0;border-radius:10px;
  background:#4b7bec;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
button:disabled{opacity:.55;cursor:default}
#msg{margin-top:12px;font-size:13px;color:#ff6b6b;min-height:18px}
#msg.ok{color:#51cf66}
</style></head><body>
<form class="card" id="f">
  <h1>MangaNest</h1>
  <p class="sub">这台服务器开在局域网上，需要访问令牌。<br>
     令牌在运行服务的电脑上：<code>data/auth.json</code>。</p>
  <label for="t">访问令牌</label>
  <input id="t" name="token" type="password" autocomplete="current-password"
         autofocus placeholder="粘贴 data/auth.json 里的 token">
  <button id="b" type="submit">进入</button>
  <div id="msg"></div>
</form>
<script>
var f=document.getElementById('f'),t=document.getElementById('t'),
    b=document.getElementById('b'),m=document.getElementById('msg');
f.addEventListener('submit',function(e){
  e.preventDefault();
  var v=t.value.trim();
  if(!v){m.textContent='先填令牌';return;}
  b.disabled=true;m.className='';m.textContent='验证中…';
  fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({token:v})})
  .then(function(r){return r.json().then(function(j){return {s:r.status,j:j};});})
  .then(function(x){
    if(x.s===200&&x.j.ok){m.className='ok';m.textContent='好了，正在进入…';
      location.replace('/');return;}
    m.textContent=(x.j&&x.j.error)||'令牌不对';b.disabled=false;
  })
  .catch(function(){m.textContent='连不上服务器';b.disabled=false;});
});
</script></body></html>"##;
    let mut resp = Response::new(Body::from(html));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

/// `GET /api/auth/state` —— 前端问"要不要登录"。永远免认证。
pub async fn get_state(State(state): State<std::sync::Arc<AppState>>) -> Response {
    axum::Json(json!({
        "ok": true,
        "auth": state.auth.enabled(),
        "needLogin": state.auth.enabled(),
    }))
    .into_response()
}

/// `POST /api/auth/login {token}` —— 对了就种 cookie。
pub async fn post_login(
    State(state): State<std::sync::Arc<AppState>>,
    // `Request` 必须在最后一个能"吃 body"的提取器**之前**取；这里没有别的
    // body 提取器，`Json` 才是吃 body 的那个 —— 但 `Request` 自己也吃，
    // 所以顺序是 `State` → `Request`（拿 peer）→ 再手动解析 body。
    req: Request,
) -> Response {
    let auth = &state.auth;
    if !auth.enabled() {
        return axum::Json(json!({"ok": true, "auth": false})).into_response();
    }
    let ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(a)| a.ip())
        .unwrap_or(IpAddr::from([0, 0, 0, 0]));
    // body 手解：`Request` 已经把请求拿走了，不能再挂 `Json` 提取器。
    let bytes = match axum::body::to_bytes(req.into_body(), 1 << 20).await {
        Ok(b) => b,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(json!({"ok": false, "error": format!("请求体读不出来：{e}")})),
            )
                .into_response()
        }
    };
    let body: serde_json::Map<String, serde_json::Value> = if bytes.is_empty() {
        serde_json::Map::new()
    } else {
        match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(serde_json::Value::Object(m)) => m,
            Ok(_) => {
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(json!({"ok": false, "error": "请求体必须是 JSON 对象"})),
                )
                    .into_response()
            }
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(json!({"ok": false, "error": format!("请求体不是合法 JSON：{e}")})),
                )
                    .into_response()
            }
        }
    };
    if auth.locked(ip) {
        return locked_response();
    }
    let got = body
        .get("token")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if got.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(json!({"ok": false, "error": "没填令牌"})),
        )
            .into_response();
    }
    if !auth.matches(&got) {
        auth.note_fail(ip);
        return (
            StatusCode::UNAUTHORIZED,
            axum::Json(json!({"ok": false, "error": "令牌不对"})),
        )
            .into_response();
    }
    auth.clear_fails(ip);
    // HttpOnly：JS 读不到（XSS 也偷不走）。SameSite=Lax：跨站发起的 POST 不带，
    // 但正常导航（点链接进来）会带 —— 手机浏览器加到主屏后正是这种形态。
    // 不设 Secure：局域网多是 http，设了 cookie 根本不会存下来。
    let cookie = format!("{COOKIE}={got}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000");
    let mut resp = axum::Json(json!({"ok": true})).into_response();
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, v);
    }
    resp
}

/// `POST /api/auth/logout` —— 清 cookie。
pub async fn post_logout() -> Response {
    let mut resp = axum::Json(json!({"ok": true})).into_response();
    if let Ok(v) = HeaderValue::from_str(&format!("{COOKIE}=; Path=/; Max-Age=0")) {
        resp.headers_mut().insert(header::SET_COOKIE, v);
    }
    resp
}

