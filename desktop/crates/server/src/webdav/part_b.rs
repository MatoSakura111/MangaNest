use super::*;

pub async fn fetch_bytes(cfg: &Map<String, Value>, vpath: &str) -> Result<(Vec<u8>, String), String> {
    let (mount, url) = resolve_vpath(cfg, vpath).ok_or_else(|| "找不到对应的 WebDAV 挂载点".to_string())?;
    let proxy = cfg.get("httpProxy").and_then(Value::as_str).unwrap_or("");
    let cl = client_for_proxy_checked(proxy, false)
        .map_err(|e| format!("WebDAV 代理配置无效：{e}"))?;
    let mut req = cl.get(&url);
    if let Some(auth) = auth_header(&mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    let resp = req.send().await.map_err(|e| format!("读取远端文件失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("WebDAV HTTP {}", resp.status().as_u16()));
    }
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let bytes = resp.bytes().await.map_err(|e| format!("读取内容失败：{e}"))?;
    Ok((bytes.to_vec(), ct))
}

pub(super) fn sanitize_mounts_for_ui(mounts: &[Mount]) -> Vec<Value> {
    mounts
        .iter()
        .map(|m| {
            json!({
                "id": m.id,
                "name": m.name,
                "url": m.url,
                "username": m.username,
                "hasPassword": !m.password.is_empty(),
                "kind": m.kind,
            })
        })
        .collect()
}

pub async fn get_list(State(state): State<Arc<AppState>>) -> Response {
    let mounts = mounts_from_cfg(&state.store.config());
    axum::Json(json!({ "ok": true, "mounts": sanitize_mounts_for_ui(&mounts) })).into_response()
}

pub async fn post_test(axum::Json(body): axum::Json<Map<String, Value>>) -> Response {
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return crate::json_fail("WebDAV 地址必须以 http:// 或 https:// 开头");
    }
    let probe = Mount {
        id: "probe".to_string(),
        name: "probe".to_string(),
        url,
        username: body.get("username").and_then(Value::as_str).unwrap_or("").trim().to_string(),
        password: body.get("password").and_then(Value::as_str).unwrap_or("").to_string(),
        kind: "manga".to_string(),
    };
    match propfind(&probe, "").await {
        Ok(entries) => axum::Json(json!({ "ok": true, "count": entries.len() })).into_response(),
        Err(e) => crate::json_fail(e),
    }
}

pub async fn post_add(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return crate::json_fail("WebDAV 地址必须以 http:// 或 https:// 开头");
    }
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let kind = match body.get("kind").and_then(Value::as_str).unwrap_or("manga") {
        "anime" => "anime".to_string(),
        _ => "manga".to_string(),
    };
    let mount = Mount {
        id: format!("wd_{}", (now_secs() * 1000.0) as u64),
        name: if name.is_empty() { "WebDAV".to_string() } else { name },
        url,
        username: body.get("username").and_then(Value::as_str).unwrap_or("").trim().to_string(),
        password: body.get("password").and_then(Value::as_str).unwrap_or("").to_string(),
        kind,
    };
    if let Err(e) = propfind(&mount, "").await {
        return crate::json_fail(format!("连接测试失败：{e}"));
    }
    let mut mounts = mounts_from_cfg(&state.store.config());
    mounts.push(mount.clone());
    let mut patch = Map::new();
    patch.insert(
        "webdavMounts".to_string(),
        serde_json::to_value(&mounts).unwrap_or_else(|_| json!([])),
    );
    state.store.save_config(&patch);
    state.sync.mark_dirty(true);
    invalidate_cache();
    axum::Json(json!({
        "ok": true,
        "mount": sanitize_mounts_for_ui(&[mount]).into_iter().next(),
        "mounts": sanitize_mounts_for_ui(&mounts),
    }))
    .into_response()
}

pub async fn post_remove(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let id = body.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if id.is_empty() {
        return crate::json_fail("缺少挂载 ID");
    }
    let mounts: Vec<Mount> = mounts_from_cfg(&state.store.config())
        .into_iter()
        .filter(|m| m.id != id)
        .collect();
    let mut patch = Map::new();
    patch.insert(
        "webdavMounts".to_string(),
        serde_json::to_value(&mounts).unwrap_or_else(|_| json!([])),
    );
    state.store.save_config(&patch);
    state.sync.mark_dirty(true);
    invalidate_cache();
    axum::Json(json!({ "ok": true, "mounts": sanitize_mounts_for_ui(&mounts) })).into_response()
}

/// 读取 WebDAV 上指定相对路径的 UTF-8 文本；远端不存在（404）返回 `Ok(None)`。
pub async fn get_text(mount: &Mount, rel: &str, proxy: &str) -> Result<Option<String>, String> {
    Ok(get_text_with_etag(mount, rel, proxy)
        .await?
        .map(|(txt, _)| txt))
}

pub(super) fn etag_from_headers(headers: &reqwest::header::HeaderMap) -> String {
    headers
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .or_else(|| headers.get(header::LAST_MODIFIED).and_then(|v| v.to_str().ok()))
        .unwrap_or("")
        .to_string()
}

/// 仅查询 WebDAV 对象版本标签（`HEAD`）；不存在返回 `Ok(None)`。
pub async fn head_etag(mount: &Mount, rel: &str, proxy: &str) -> Result<Option<String>, String> {
    let url = join_remote_url(&mount.url, rel);
    let cl = client_for_proxy_checked(proxy, false)
        .map_err(|e| format!("WebDAV 代理配置无效：{e}"))?;
    let mut req = cl.head(&url);
    if let Some(auth) = auth_header(mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    let resp = req.send().await.map_err(|e| format!("WebDAV 检查失败：{e}"))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("WebDAV 检查失败：HTTP {}", resp.status().as_u16()));
    }
    Ok(Some(etag_from_headers(resp.headers())))
}

/// 读取 WebDAV 文本及其 ETag/Last-Modified（404 返回 `Ok(None)`）。
pub async fn get_text_with_etag(
    mount: &Mount,
    rel: &str,
    proxy: &str,
) -> Result<Option<(String, String)>, String> {
    let url = join_remote_url(&mount.url, rel);
    let cl = client_for_proxy_checked(proxy, false)
        .map_err(|e| format!("WebDAV 代理配置无效：{e}"))?;
    let mut req = cl.get(&url);
    if let Some(auth) = auth_header(mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    let resp = req.send().await.map_err(|e| format!("WebDAV 读取失败：{e}"))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("WebDAV 读取失败：HTTP {}", resp.status().as_u16()));
    }
    let tag = etag_from_headers(resp.headers());
    let bytes = resp.bytes().await.map_err(|e| format!("WebDAV 响应体读取失败：{e}"))?;
    Ok(Some((String::from_utf8_lossy(&bytes).to_string(), tag)))
}

pub(super) async fn ensure_parent_dir(mount: &Mount, rel: &str, proxy: &str) {
    let clean = rel.trim_matches('/');
    let Some((dir, _)) = clean.rsplit_once('/') else {
        return;
    };
    if dir.is_empty() {
        return;
    }
    let Ok(mkcol) = Method::from_bytes(b"MKCOL") else {
        return;
    };
    let dir_url = join_remote_url(&mount.url, dir);
    let Ok(cl) = client_for_proxy_checked(proxy, false) else {
        tracing::warn!("WebDAV 代理配置无效，跳过建目录");
        return;
    };
    let mut req = cl.request(mkcol, &dir_url);
    if let Some(auth) = auth_header(mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    let _ = req.send().await;
}

/// 写入 UTF-8 文本到 WebDAV 指定相对路径（用于跨端进度快照双向同步）。
pub async fn put_text(mount: &Mount, rel: &str, text: &str, proxy: &str) -> Result<(), String> {
    put_text_conditional(mount, rel, text, None, proxy)
        .await
        .map(|_| ())
        .map_err(|e| match e {
            crate::cloud::s3::PutError::Conflict => "WebDAV 写入冲突（HTTP 412）".to_string(),
            crate::cloud::s3::PutError::Other(m) => m,
        })
}

/// 条件写入 WebDAV 文本（支持 `If-Match` 乐观锁），成功返回新 ETag。
pub async fn put_text_conditional(
    mount: &Mount,
    rel: &str,
    text: &str,
    if_match: Option<&str>,
    proxy: &str,
) -> Result<String, crate::cloud::s3::PutError> {
    ensure_parent_dir(mount, rel, proxy).await;
    let url = join_remote_url(&mount.url, rel);
    let cl = client_for_proxy_checked(proxy, false)
        .map_err(|e| crate::cloud::s3::PutError::Other(format!("WebDAV 代理配置无效：{e}")))?;
    let mut req = cl
        .put(&url)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(text.to_string());
    if let Some(auth) = auth_header(mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    if let Some(tag) = if_match.map(str::trim).filter(|t| !t.is_empty()) {
        req = req.header(header::IF_MATCH, tag);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| crate::cloud::s3::PutError::Other(format!("WebDAV 写入失败：{e}")))?;
    if resp.status() == StatusCode::PRECONDITION_FAILED {
        return Err(crate::cloud::s3::PutError::Conflict);
    }
    if !resp.status().is_success() {
        return Err(crate::cloud::s3::PutError::Other(format!(
            "WebDAV 写入失败：HTTP {}",
            resp.status().as_u16()
        )));
    }
    Ok(etag_from_headers(resp.headers()))
}

/// 删除 WebDAV 指定相对路径的对象（DELETE + Basic Auth）；404 视为已删（幂等）。
pub async fn delete(mount: &Mount, rel: &str, proxy: &str) -> Result<(), String> {
    let url = join_remote_url(&mount.url, rel);
    let cl = client_for_proxy_checked(proxy, false)
        .map_err(|e| format!("WebDAV 代理配置无效：{e}"))?;
    let mut req = cl.delete(&url);
    if let Some(auth) = auth_header(mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    let resp = req.send().await.map_err(|e| format!("WebDAV 删除失败：{e}"))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(());
    }
    if !resp.status().is_success() {
        return Err(format!("WebDAV 删除失败：HTTP {}", resp.status().as_u16()));
    }
    Ok(())
}

/// `GET /api/webdav/stream?p=webdav://...` —— 带 Range 透传的流式代理（供内置 libmpv 播放远程动画）。
pub async fn get_stream(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
    req_headers: HeaderMap,
) -> Response {
    let vpath = params.get("p").cloned().unwrap_or_default();
    let cfg = state.store.config();
    let Some((mount, url)) = resolve_vpath(&cfg, &vpath) else {
        return (StatusCode::NOT_FOUND, "WebDAV 路径无效").into_response();
    };
    let proxy = cfg.get("httpProxy").and_then(Value::as_str).unwrap_or("");
    let cl = match client_for_proxy_checked(proxy, true) {
        Ok(c) => c,
        Err(e) => {
            return (StatusCode::BAD_GATEWAY, format!("WebDAV 代理配置无效：{e}")).into_response()
        }
    };
    let mut req = cl.get(&url);
    if let Some(auth) = auth_header(&mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    if let Some(range) = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        req = req.header(header::RANGE, range);
    }
    let upstream = match req.send().await {
        Ok(r) => r,
        Err(e) => return (StatusCode::BAD_GATEWAY, format!("WebDAV 流连接失败：{e}")).into_response(),
    };
    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::OK);
    let mut out_headers = HeaderMap::new();
    for h in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::ETAG,
        header::LAST_MODIFIED,
    ] {
        if let Some(v) = upstream.headers().get(&h) {
            if let Ok(hv) = HeaderValue::from_bytes(v.as_bytes()) {
                out_headers.insert(h, hv);
            }
        }
    }
    let body = Body::from_stream(upstream.bytes_stream());
    (status, out_headers, body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_propfind_extracts_dirs_and_files() {
        let xml = r#"<?xml version="1.0"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/dav/manga/</D:href>
            <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/manga/%E6%BC%AB%E7%94%BB01/</D:href>
            <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/manga/001.jpg</D:href>
            <D:propstat><D:prop><D:resourcetype/><D:getcontentlength>12345</D:getcontentlength></D:prop></D:propstat>
          </D:response>
        </D:multistatus>"#;
        let items = parse_propfind_xml(xml, "https://alist.example.com/dav/manga", "");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, "漫画01");
        assert!(items[0].is_dir);
        assert_eq!(items[1].name, "001.jpg");
        assert!(!items[1].is_dir);
        assert_eq!(items[1].size, 12345);
    }

    #[test]
    fn parse_vpath_blocks_traversal() {
        assert_eq!(
            parse_vpath("webdav://wd_1/sub/01.jpg"),
            Some(("wd_1".to_string(), "sub/01.jpg".to_string()))
        );
        assert_eq!(parse_vpath("webdav://wd_1/../secret"), None);
        assert_eq!(parse_vpath("C:/local/file.jpg"), None);
    }
}

