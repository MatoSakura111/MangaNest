//! 在线漫画源的 11 条 HTTP 路由。
//!
//! 这一层**只有搬运**：脚本存取、代发 HTTP、代取图片。JS 的执行全在前端
//! （`web/online-engine.js` 跑在 WebView 里），后端一个字符都不解释。
//!
//! 契约逐字对齐 `backend/api_online.py`（88 行）—— 字段名不许改，
//! 前端已经按那个形状写死了。
//!
//! | 路由 | 方法 | 说明 |
//! |---|---|---|
//! | `/api/online/sources` | GET | 源清单 + 仓库 + 目录 |
//! | `/api/online/seed` | GET | 内置源库目录与安装状态 |
//! | `/api/online/install_seed` | POST | 从内置源库离线安装/更新 |
//! | `/api/online/src` | GET | 脚本文本（前端拿去执行） |
//! | `/api/online/install` | POST | 装源（给 url 或贴 text） |
//! | `/api/online/remove` | POST | 删一个 |
//! | `/api/online/remove_many` | POST | 删一批 |
//! | `/api/online/fetch` | POST | 代发 HTTP |
//! | `/api/online/data` | GET/POST | 源自己的小账本（登录态） |
//! | `/api/online/favcover` | GET/POST | 收藏封面的本机副本 |
//! | `/api/online_img` | GET | 正文/封面代取（**裸图片**） |
//!
//! 两条容易踩的：
//! 1. `favcover` / `online_img` 成功时回**裸图片**，失败时回 **JSON+404**
//!    —— 前端 `<img>` 靠这个区分"没图"和"图坏了"。
//! 2. `online_img` 的 `h`（额外请求头）是 **JSON 字符串**再 URL 编码一层，
//!    解析失败当没给：图还是照原样取一次，不能因为头拼坏了就 404。

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::state::AppState;

fn json_err(status: StatusCode, body: Value) -> Response {
    (status, axum::Json(body)).into_response()
}

/// 解析请求体：必须是 JSON 对象；空体当 `{}`（`api_online.py` 的 `body or {}`）。
fn parse_object(body: &Bytes) -> Result<Map<String, Value>, Response> {
    if body.is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) => Err(json_err(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "请求体必须是 JSON 对象"}),
        )),
        Err(e) => Err(json_err(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": format!("请求体不是合法 JSON：{e}")}),
        )),
    }
}

fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn q1<'a>(q: &'a HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

/// 裸图片应答。`favcover` / `online_img` 共用。
fn image_out(mime: &str, raw: Vec<u8>) -> Response {
    let ctype = if mime.is_empty() { "image/jpeg" } else { mime };
    let mut resp = Response::new(Body::from(raw));
    match HeaderValue::from_str(ctype) {
        Ok(v) => {
            resp.headers_mut().insert(header::CONTENT_TYPE, v);
        }
        Err(_) => {
            resp.headers_mut()
                .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
        }
    }
    // 源站内容随时会换（换封面、换页），只给浏览器短缓存，别让它锁死旧图
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=600"),
    );
    resp
}

// ---------------------------------------------------------------- 源清单

/// `GET /api/online/sources` → `{ok, sources, repos, dir}`
pub async fn get_sources(State(state): State<Arc<AppState>>) -> Response {
    let mut out = state.online.list();
    if let Some(o) = out.as_object_mut() {
        o.insert("ok".into(), json!(true));
    }
    axum::Json(out).into_response()
}

/// `GET /api/online/seed` → `{ok, items}`（内置源库目录 + 安装/可更新状态）。
pub async fn get_seed(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(state.online.seed_catalog()).into_response()
}

/// `POST /api/online/install_seed` —— `{keys?: string[], all?: bool}` 离线安装/更新内置源。
pub async fn post_install_seed(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let all = b.get("all").and_then(Value::as_bool).unwrap_or(false);
    let keys: Vec<String> = b
        .get("keys")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|v| s(Some(v)))
                .filter(|k| !k.is_empty())
                .collect()
        })
        .unwrap_or_default();
    axum::Json(state.online.install_seed(&keys, all)).into_response()
}

/// `GET /api/online/src?key=` —— 前端要拿到脚本文本才能执行它。
pub async fn get_src(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let key = q1(&q, "key");
    match state.online.source_js(&key) {
        Some(js) => axum::Json(json!({"ok": true, "key": key, "js": js})).into_response(),
        None => json_err(
            StatusCode::NOT_FOUND,
            json!({"ok": false, "error": "没有这个源的脚本，可能还没装"}),
        ),
    }
}

// ---------------------------------------------------------------- 装 / 删

/// `POST /api/online/install` —— `{url}` 或 `{text}`，原样把 `install()` 交回去。
pub async fn post_install(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let spec = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let cfg = state.config();
    axum::Json(state.online.install(&cfg, &spec).await).into_response()
}

/// `POST /api/online/remove` —— `{key}`
pub async fn post_remove(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    axum::Json(state.online.remove(&s(b.get("key")))).into_response()
}

/// `POST /api/online/remove_many` —— `{keys}`；勾 = 要删。
pub async fn post_remove_many(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let keys: Vec<String> = b
        .get("keys")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|v| s(Some(v)))
                .filter(|k| !k.is_empty())
                .collect()
        })
        .unwrap_or_default();
    axum::Json(state.online.remove_many(&keys)).into_response()
}

// ---------------------------------------------------------------- 代发 HTTP

/// `POST /api/online/fetch` —— 源脚本的 `http.get/post/...` 全落这条。
pub async fn post_fetch(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let spec = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let cfg = state.config();
    axum::Json(state.online.fetch(&cfg, &spec).await).into_response()
}

/// `POST /api/online/probe` —— `{items: [{key, url}]}` 并发探测源站连通性与延迟。
pub async fn post_probe(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let items: Vec<(String, String)> = b
        .get("items")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    let obj = v.as_object()?;
                    let key = s(obj.get("key"));
                    let url = s(obj.get("url"));
                    if key.is_empty() || url.is_empty() {
                        None
                    } else {
                        Some((key, url))
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let cfg = state.config();
    axum::Json(state.online.probe(&cfg, items).await).into_response()
}

/// `POST /api/online/cookies/clear` —— `{key}` 清空该源的服务端 Cookie 罐（退出登录时调用）。
pub async fn post_clear_cookies(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    state.online.clear_cookies(&s(b.get("key")));
    axum::Json(json!({"ok": true})).into_response()
}

// ---------------------------------------------------------------- 源的小账本

/// `GET /api/online/data?key=` —— 源自己的登录 token / 域名选择。
pub async fn get_data(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let key = q1(&q, "key");
    axum::Json(json!({"ok": true, "data": state.online.kv_get(&key)})).into_response()
}

/// `POST /api/online/data` —— `{key, data}`
pub async fn post_data(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let key = s(b.get("key"));
    let data = b.get("data").cloned().unwrap_or_else(|| json!({}));
    let out = state.online.kv_set(&key, &data);
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        state.sync.mark_dirty(key == crate::online::FAV_KEY);
    }
    axum::Json(out).into_response()
}

// ---------------------------------------------------------------- 收藏封面

/// `GET /api/online/favcover?key=` —— 收藏封面的本机副本（地址稳定，不怕源站换图）。
pub async fn get_favcover(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let (mime, raw) = state.online.fav_cover_get(&q1(&q, "key"));
    match raw {
        Some(raw) if !raw.is_empty() => image_out(&mime, raw),
        _ => json_err(
            StatusCode::NOT_FOUND,
            json!({"ok": false, "error": "没有这张封面"}),
        ),
    }
}

/// `POST /api/online/favcover` —— 收藏时把封面存一份到本机。
pub async fn post_favcover(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let headers = b
        .get("headers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let cfg = state.config();
    let out = state
        .online
        .fav_cover_save(
            &cfg,
            &s(b.get("key")),
            &s(b.get("url")),
            &s(b.get("referer")),
            &headers,
        )
        .await;
    axum::Json(out).into_response()
}

// ---------------------------------------------------------------- 代取图片

/// `GET /api/online_img?u=&r=&i=&n=&t=&s=&h=` —— 封面 / 正文代取。
///
/// 必须后端代取：源站普遍按 Referer 防盗链，前端 `<img src>` 直连必 403。
///
/// - `u` 图片地址，`r` Referer，`s` 源 key（cookie 罐隔离用）
/// - `i` / `n` 本章第几张 / 共几张（i 从 0 起）：只缓存前面一段，见 `online::image`
/// - `t=1` 封面 —— 永远缓存
/// - `h` 额外请求头（JSON 字符串，如 picacg 的 user-agent / 漫画柜的 sec-fetch-*）。
///   解析失败当没给：图还是照原样取一次。
pub async fn get_img(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let num = |k: &str| -> Option<usize> {
        let raw = q1(&q, k);
        if raw.trim().is_empty() {
            return None;
        }
        raw.trim().parse::<usize>().ok()
    };
    let raw_h = q1(&q, "h");
    let extra: Map<String, Value> = if raw_h.is_empty() {
        Map::new()
    } else {
        serde_json::from_str::<Value>(&raw_h)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    };
    let cfg = state.config();
    let (mime, raw) = state
        .online
        .image(
            &cfg,
            &q1(&q, "u"),
            &q1(&q, "r"),
            num("i"),
            num("n"),
            q1(&q, "t") == "1",
            &q1(&q, "s"),
            &extra,
        )
        .await;
    match raw {
        Some(raw) if !raw.is_empty() => image_out(mime.as_deref().unwrap_or(""), raw),
        _ => json_err(
            StatusCode::NOT_FOUND,
            json!({"ok": false, "error": "图取不回来（源站可能要代理，或者要登录）"}),
        ),
    }
}
#[cfg(test)]
mod tests {
    //! 在线源 11 条路由的契约测试：走真路由，只打本机，不出网。
    //!
    //! 真机（打源站）验证在交接文档第 2.5 节。这里锁的是**字段名和状态码** ——
    //! 前端 `online-src.js` / `online-fav.js` 已经按这个形状写死了，改一个字段
    //! 界面上就是"源列表空白"。

    use std::sync::Arc;

    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::state::AppState;

    fn tmp(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("mh-onlineapi-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_dir() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("online_seed")
    }

    /// `web_root` 指到真仓库的 `web/`，这样 `state` 算出的种子目录能对上 `online_seed/`
    /// （`seed_dir` 的推导是 `web_root.parent()/online_seed`）。
    fn state(data: &std::path::Path) -> Arc<AppState> {
        let web = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("web");
        assert!(web.is_dir(), "测试要能从仓库里找到 web/");
        let _ = seed_dir();
        let home = data.join("_home");
        std::fs::create_dir_all(&home).unwrap();
        AppState::with_home(
            web,
            data.to_path_buf(),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            home,)
    }

    /// 这个用例的用户级备份目录（和 `state()` 里算的一致）。
    fn home(data: &std::path::Path) -> std::path::PathBuf {
        data.join("_home")
    }

    /// 返回 `(状态码, 响应头 content-type, 原始字节)`。
    async fn call(
        st: Arc<AppState>,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (u16, String, Vec<u8>) {
        let payload = body.map(|b| b.to_string()).unwrap_or_default();
        let mut req = axum::http::Request::builder().method(method).uri(uri);
        if !payload.is_empty() {
            req = req.header("content-type", "application/json");
        }
        let resp = crate::app(st)
            .oneshot(req.body(axum::body::Body::from(payload)).unwrap())
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let ctype = resp
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 22)
            .await
            .unwrap()
            .to_vec();
        (status, ctype, bytes)
    }

    async fn json_call(
        st: Arc<AppState>,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let (status, _, bytes) = call(st, method, uri, body).await;
        let v = serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            panic!(
                "{method} {uri} 回的不是 JSON（{e}）：{}",
                String::from_utf8_lossy(&bytes[..bytes.len().min(200)])
            )
        });
        (status, v)
    }

    /// 11 条路由全要在册 —— 少一条前端就是一片功能不可用。
    #[tokio::test]
    async fn all_eleven_routes_are_registered() {
        let dir = tmp("routes");
        let st = state(&dir);

        let (st1, v) = json_call(st.clone(), "GET", "/api/online/sources", None).await;
        assert_eq!(st1, 200);
        assert_eq!(v["ok"], true);
        assert!(v["sources"].as_array().unwrap().len() >= 30);
        assert!(v["repos"].is_array());
        assert!(
            v["dir"].as_str().unwrap_or("").len() > 0,
            "dir 要回数据目录"
        );

        // src 有 → 200 带 js；没有 → 404
        let (st2, v) = json_call(st.clone(), "GET", "/api/online/src?key=copy_manga", None).await;
        assert_eq!(st2, 200);
        assert_eq!(v["ok"], true);
        assert_eq!(v["key"], "copy_manga");
        assert!(v["js"]
            .as_str()
            .unwrap_or("")
            .contains("extends ComicSource"));

        let (st3, v) = json_call(st.clone(), "GET", "/api/online/src?key=nope", None).await;
        assert_eq!(st3, 404, "没有脚本必须 404，不能回空 js 假装成功");
        assert_eq!(v["ok"], false);
        assert!(v["error"].is_string());

        // data 读写
        let (st4, v) = json_call(st.clone(), "GET", "/api/online/data?key=s1", None).await;
        assert_eq!(st4, 200);
        assert_eq!(v["data"], json!({}), "没有的键回空对象");

        let (st5, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/data",
            Some(json!({"key": "s1", "data": {"token": "t0"}})),
        )
        .await;
        assert_eq!(st5, 200);
        assert_eq!(v["ok"], true);
        let (_, v) = json_call(st.clone(), "GET", "/api/online/data?key=s1", None).await;
        assert_eq!(v["data"]["token"], "t0");

        // 收藏封面：没有 → 404 JSON
        let (st6, v) = json_call(st.clone(), "GET", "/api/online/favcover?key=nope", None).await;
        assert_eq!(st6, 404);
        assert_eq!(v["ok"], false);

        // 代取图片：参数不合法 → 404 JSON（不是 500）
        let (st7, v) = json_call(st.clone(), "GET", "/api/online_img?u=not-a-url", None).await;
        assert_eq!(st7, 404);
        assert_eq!(v["ok"], false);

        // 代发 HTTP：非 http 地址 → 200 带 ok:false（前端靠 ok 判，不靠状态码）
        let (st8, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/fetch",
            Some(json!({"url": "file:///etc/passwd"})),
        )
        .await;
        assert_eq!(st8, 200);
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap_or("").contains("http"));

        // 删一个 → 再删 → 第二次 ok:false 而不是崩
        let (st9, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(st9, 200);
        assert_eq!(v["ok"], true);
        let (_, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(v["ok"], false, "重复删要如实说没有，不能假装成功");

        // remove_many
        let (st10, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove_many",
            Some(json!({"keys": ["baozi", "Komiic"]})),
        )
        .await;
        assert_eq!(st10, 200);
        assert_eq!(v["ok"], true);
        assert_eq!(v["removed"], 2, "应删掉两个：{v}");

        // install：纯文本装源（不出网）
        let js = "class Demo2 extends ComicSource {\n  name = \"演示源\"\n  key = \"demo_2\"\n  version = \"1.0.0\"\n}";
        let (st11, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/install",
            Some(json!({"text": js})),
        )
        .await;
        assert_eq!(st11, 200);
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["item"]["key"], "demo_2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn seed_routes_list_and_reinstall() {
        let dir = tmp("seed_routes");
        let st = state(&dir);
        let (st_rm, _) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(st_rm, 200);

        let (st12, v) = json_call(st.clone(), "GET", "/api/online/seed", None).await;
        assert_eq!(st12, 200);
        assert_eq!(v["ok"], true);
        let seed_items = v["items"].as_array().unwrap();
        assert!(seed_items.len() >= 30);
        let cm = seed_items
            .iter()
            .find(|r| r["key"] == "copy_manga")
            .unwrap();
        assert_eq!(cm["installed"], false, "前面已删除 copy_manga");

        let (st13, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/install_seed",
            Some(json!({"keys": ["copy_manga", "baozi"]})),
        )
        .await;
        assert_eq!(st13, 200);
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["installed"], 2);
        let (_, v) = json_call(st.clone(), "GET", "/api/online/src?key=copy_manga", None).await;
        assert_eq!(v["ok"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 坏请求体要回一句人话，不许静默当 `{}` 继续跑。
    #[tokio::test]
    async fn bad_json_body_is_rejected() {
        let dir = tmp("badjson");
        let st = state(&dir);
        let resp = crate::app(st)
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/online/fetch")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from("{not json"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), 400);
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["ok"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 空请求体当 `{}`（`api_online.py` 的 `body or {}`）—— 回 ok:false 而不是 400。
    #[tokio::test]
    async fn empty_body_is_treated_as_object() {
        let dir = tmp("emptybody");
        let st = state(&dir);
        let (status, v) = json_call(st.clone(), "POST", "/api/online/fetch", None).await;
        assert_eq!(status, 200);
        assert_eq!(v["ok"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 收藏封面：存下来之后能当**裸图片**读回（前端直接塞 `<img src>`）。
    #[tokio::test]
    async fn favcover_roundtrip_serves_raw_image() {
        let dir = tmp("favcover");
        let st = state(&dir);

        // 直接往 favcover 目录塞一张 JPEG（不走网络：fav_cover_save 要出网）
        let jpg: Vec<u8> = {
            let mut v = vec![0xff, 0xd8, 0xff, 0xe0];
            v.extend_from_slice(&[0u8; 64]);
            v
        };
        for d in [
            dir.join("online").join("favcover"),
            home(&dir).join("favcover"),
        ] {
            let _ = std::fs::create_dir_all(&d);
            let name = format!("{}.img", {
                // 与 online::fav_cover_get 同一套键：sha1(key)
                use sha1::{Digest, Sha1};
                let mut h = Sha1::new();
                h.update(b"fav:1");
                format!("{:x}", h.finalize())
            });
            let _ = std::fs::write(d.join(name), &jpg);
        }

        let (status, ctype, bytes) =
            call(st.clone(), "GET", "/api/online/favcover?key=fav%3A1", None).await;
        assert_eq!(status, 200);
        assert!(
            ctype.starts_with("image/"),
            "成功时必须是裸图片，实际 {ctype}"
        );
        assert_eq!(bytes, jpg, "字节要原样交回");

        // 清掉，免得污染用户级目录
        for d in [
            dir.join("online").join("favcover"),
            home(&dir).join("favcover"),
        ] {
            let _ = std::fs::remove_dir_all(&d);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn probe_and_clear_cookies_routes_respond() {
        let dir = tmp("probeclear");
        let st = state(&dir);
        let (s1, v1) = json_call(
            st.clone(),
            "POST",
            "/api/online/cookies/clear",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(s1, 200);
        assert_eq!(v1["ok"], true);

        let (s2, v2) = json_call(
            st.clone(),
            "POST",
            "/api/online/probe",
            Some(json!({"items": []})),
        )
        .await;
        assert_eq!(s2, 200);
        assert_eq!(v2["ok"], true);
        assert!(v2["results"].is_object());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
