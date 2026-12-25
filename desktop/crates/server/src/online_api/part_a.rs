use super::*;

pub(super) fn json_err(status: StatusCode, body: Value) -> Response {
    (status, axum::Json(body)).into_response()
}

/// 解析请求体：必须是 JSON 对象；空体当 `{}`（`api_online.py` 的 `body or {}`）。
pub(super) fn parse_object(body: &Bytes) -> Result<Map<String, Value>, Response> {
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

pub(super) fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

pub(super) fn q1<'a>(q: &'a HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

/// 裸图片应答。`favcover` / `online_img` 共用。
pub(super) fn image_out(mime: &str, raw: Vec<u8>) -> Response {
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

/// 夹取缩略宽度 `w` 到 48..=480；缺省或非数字返回 None（不缩放，保持原图）。
fn norm_online_w(v: Option<&str>) -> Option<u32> {
    v?.trim().parse::<u32>().ok().map(|n| n.clamp(48, 480))
}

/// `GET /api/online_img?u=&r=&i=&n=&t=&s=&h=&w=` —— 封面 / 正文代取。
///
/// 必须后端代取：源站普遍按 Referer 防盗链，前端 `<img src>` 直连必 403。
///
/// - `u` 图片地址，`r` Referer，`s` 源 key（cookie 罐隔离用）
/// - `i` / `n` 本章第几张 / 共几张（i 从 0 起）：只缓存前面一段，见 `online::image`
/// - `t=1` 封面 —— 永远缓存
/// - `h` 额外请求头（JSON 字符串，如 picacg 的 user-agent / 漫画柜的 sec-fetch-*）。
///   解析失败当没给：图还是照原样取一次。
/// - `w` 可选缩略宽度（48..=480）：传了才在内存里压成宽 `w` 的 JPEG；不传原样返回。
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
    let want_w = norm_online_w(q.get("w").map(String::as_str));
    match raw {
        Some(raw) if !raw.is_empty() => {
            if let Some(w) = want_w {
                if let Some(blob) = mh_core::anime_covers::fit_width_jpeg(&raw, w, 82) {
                    // 原图未超宽会被原样回传，保留原 mime 避免把 PNG 标成 JPEG
                    if blob != raw {
                        return image_out("image/jpeg", blob);
                    }
                }
            }
            image_out(mime.as_deref().unwrap_or(""), raw)
        }
        _ => json_err(
            StatusCode::NOT_FOUND,
            json!({"ok": false, "error": "图取不回来（源站可能要代理，或者要登录）"}),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::norm_online_w;

    #[test]
    fn online_w_is_clamped_or_dropped() {
        assert_eq!(norm_online_w(None), None);
        assert_eq!(norm_online_w(Some("10")), Some(48));
        assert_eq!(norm_online_w(Some("240")), Some(240));
        assert_eq!(norm_online_w(Some("999")), Some(480));
        assert_eq!(norm_online_w(Some("abc")), None);
    }
}
