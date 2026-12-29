use super::*;

pub(super) const PATH_SEG_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~')
    .remove(b'/');

pub(super) const IMG_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"];

pub(super) const VID_EXTS: &[&str] = &["mp4", "mkv", "webm", "avi", "mov", "m4v", "ts", "flv"];

pub(super) const CACHE_TTL_SECS: f64 = 300.0;

/// 显式代理客户端一律绕过回环/私网/链路本地，局域网 WebDAV 不被送进远端代理。
pub(super) const BYPASS_RANGES: &str =
    "127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Mount {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default = "default_kind")]
    pub kind: String,
}

pub(super) fn default_kind() -> String {
    "manga".to_string()
}

#[derive(Debug, Clone)]
pub struct DavEntry {
    pub href: String,
    pub name: String,
    pub rel: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Clone)]
pub struct WebDavBook {
    pub id: u64,
    pub mount_id: String,
    pub title: String,
    pub path: String,
    pub cat: String,
    pub pages: usize,
    pub first_img: String,
}

#[derive(Default)]
pub(super) struct ScanCache {
    pub(super) manga_at: f64,
    pub(super) manga_books: Vec<WebDavBook>,
    pub(super) anime_at: f64,
    pub(super) anime_series: Vec<Value>,
}

pub(super) static CACHE: Lazy<Mutex<ScanCache>> = Lazy::new(|| Mutex::new(ScanCache::default()));

pub(super) static HTTP_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

pub(super) static STREAM_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

pub(super) static PROXY_CLIENTS: Lazy<Mutex<HashMap<(String, bool), reqwest::Client>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

pub(super) fn normalize_proxy(proxy: &str) -> String {
    let p = proxy.trim();
    if p.is_empty() || p.contains("://") {
        p.to_string()
    } else {
        format!("http://{p}")
    }
}

pub(super) fn client_for_proxy_checked(
    proxy: &str,
    stream: bool,
) -> Result<reqwest::Client, String> {
    let p = normalize_proxy(proxy);
    if p.is_empty() {
        return Ok(if stream {
            STREAM_CLIENT.clone()
        } else {
            HTTP_CLIENT.clone()
        });
    }
    let key = (p.clone(), stream);
    if let Some(c) = PROXY_CLIENTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()
    {
        return Ok(c);
    }
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(if stream { 10 } else { 8 }))
        .read_timeout(Duration::from_secs(30));
    if !stream {
        b = b.timeout(Duration::from_secs(20));
    }
    let pr = reqwest::Proxy::all(&p)
        .map_err(|e| format!("代理地址不合法：{e}"))?
        .no_proxy(reqwest::NoProxy::from_string(BYPASS_RANGES));
    b = b.proxy(pr);
    let c = b.build().map_err(|e| format!("HTTP 客户端建不起来：{e}"))?;
    {
        let mut m = PROXY_CLIENTS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if m.len() >= 16 {
            m.clear();
        }
        m.insert(key, c.clone());
    }
    Ok(c)
}

pub(super) fn client_for_proxy(proxy: &str, stream: bool) -> reqwest::Client {
    match client_for_proxy_checked(proxy, stream) {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(error = %e, "WebDAV 代理配置无效，拒绝静默直连");
            // 既有调用方签名固定为 Client：失败时返回快速失败客户端，不再静默直连。
            let fail_closed = reqwest::Proxy::all("http://127.0.0.1:1")
                .map(|p| p.no_proxy(reqwest::NoProxy::from_string(BYPASS_RANGES)))
                .ok()
                .and_then(|p| {
                    reqwest::Client::builder()
                        .proxy(p)
                        .connect_timeout(Duration::from_secs(2))
                        .read_timeout(Duration::from_secs(5))
                        .timeout(Duration::from_secs(8))
                        .build()
                        .ok()
                });
            fail_closed.unwrap_or_else(|| HTTP_CLIENT.clone())
        }
    }
}

/// 清空 WebDAV 代理客户端池（配置 httpProxy 变更时调用，见 NET-05）。
pub fn clear_proxy_clients() {
    PROXY_CLIENTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

pub fn invalidate_cache() {
    let mut g = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    g.manga_at = 0.0;
    g.anime_at = 0.0;
}

pub fn mounts_from_cfg(cfg: &Map<String, Value>) -> Vec<Mount> {
    cfg.get("webdavMounts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| serde_json::from_value::<Mount>(v.clone()).ok())
                .filter(|m| !m.id.trim().is_empty() && !m.url.trim().is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub fn is_webdav_path(p: &str) -> bool {
    p.starts_with("webdav://")
}

pub(super) fn auth_header(m: &Mount) -> Option<String> {
    if m.username.is_empty() && m.password.is_empty() {
        return None;
    }
    let raw = format!("{}:{}", m.username, m.password);
    Some(format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
    ))
}

pub(super) fn join_remote_url(base: &str, rel: &str) -> String {
    let b = base.trim_end_matches('/');
    let r = rel.trim_start_matches('/');
    if r.is_empty() {
        return format!("{b}/");
    }
    let encoded = utf8_percent_encode(r, PATH_SEG_SET).to_string();
    format!("{b}/{encoded}")
}

pub fn parse_vpath(vpath: &str) -> Option<(String, String)> {
    let rest = vpath.strip_prefix("webdav://")?;
    let (id, rel) = match rest.split_once('/') {
        Some((a, b)) => (a, b),
        None => (rest, ""),
    };
    if id.is_empty() || rel.split('/').any(|seg| seg == "..") {
        return None;
    }
    Some((id.to_string(), rel.trim_matches('/').to_string()))
}

pub fn resolve_vpath(cfg: &Map<String, Value>, vpath: &str) -> Option<(Mount, String)> {
    let (id, rel) = parse_vpath(vpath)?;
    let mount = mounts_from_cfg(cfg).into_iter().find(|m| m.id == id)?;
    let url = join_remote_url(&mount.url, &rel);
    Some((mount, url))
}

pub(super) fn ext_lower(name: &str) -> String {
    name.rsplit('.')
        .next()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

pub(super) fn is_img_name(name: &str) -> bool {
    let e = ext_lower(name);
    IMG_EXTS.contains(&e.as_str())
}

pub(super) fn is_vid_name(name: &str) -> bool {
    let e = ext_lower(name);
    VID_EXTS.contains(&e.as_str())
}

/// 轻量解析 WebDAV `PROPFIND` 多状态 XML（兼容 Alist / Nextcloud / Nginx / Apache）。
pub fn parse_propfind_xml(xml: &str, base_url: &str, parent_rel: &str) -> Vec<DavEntry> {
    let base_path = url::Url::parse(base_url)
        .map(|u| u.path().trim_end_matches('/').to_string())
        .unwrap_or_default();
    let cur_prefix = if parent_rel.is_empty() {
        base_path.clone()
    } else {
        format!("{}/{}", base_path, parent_rel.trim_matches('/'))
    };

    static RE_RESP: std::sync::OnceLock<Option<Regex>> = std::sync::OnceLock::new();
    static RE_HREF: std::sync::OnceLock<Option<Regex>> = std::sync::OnceLock::new();
    static RE_COLL: std::sync::OnceLock<Option<Regex>> = std::sync::OnceLock::new();
    static RE_LEN: std::sync::OnceLock<Option<Regex>> = std::sync::OnceLock::new();
    let Some(re_resp) = RE_RESP
        .get_or_init(|| Regex::new(r"(?is)<(?:[a-z0-9_-]+:)?response\b[^>]*>(.*?)</(?:[a-z0-9_-]+:)?response>").ok())
        .as_ref()
    else {
        return Vec::new();
    };
    let Some(re_href) = RE_HREF
        .get_or_init(|| Regex::new(r"(?is)<(?:[a-z0-9_-]+:)?href\b[^>]*>(.*?)</(?:[a-z0-9_-]+:)?href>").ok())
        .as_ref()
    else {
        return Vec::new();
    };
    let Some(re_coll) = RE_COLL
        .get_or_init(|| Regex::new(r"(?is)<(?:[a-z0-9_-]+:)?collection\b").ok())
        .as_ref()
    else {
        return Vec::new();
    };
    let Some(re_len) = RE_LEN
        .get_or_init(|| Regex::new(r"(?is)<(?:[a-z0-9_-]+:)?getcontentlength\b[^>]*>\s*(\d+)\s*</").ok())
        .as_ref()
    else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for cap in re_resp.captures_iter(xml) {
        let block = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let Some(href_raw) = re_href.captures(block).and_then(|c| c.get(1)).map(|m| m.as_str().trim()) else {
            continue;
        };
        let path_only = if href_raw.starts_with("http://") || href_raw.starts_with("https://") {
            url::Url::parse(href_raw)
                .map(|u| u.path().to_string())
                .unwrap_or_else(|_| href_raw.to_string())
        } else {
            href_raw.to_string()
        };
        let decoded = percent_decode_str(&path_only).decode_utf8_lossy().to_string();
        let trimmed = decoded.trim_end_matches('/');
        if trimmed == cur_prefix.trim_end_matches('/') || trimmed.is_empty() {
            continue;
        }
        let rel = trimmed
            .strip_prefix(base_path.trim_end_matches('/'))
            .unwrap_or(trimmed)
            .trim_start_matches('/')
            .to_string();
        if rel.is_empty() || rel == parent_rel.trim_matches('/') {
            continue;
        }
        let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
        if name.starts_with('.') {
            continue;
        }
        let is_dir = re_coll.is_match(block) || href_raw.ends_with('/');
        let size = re_len
            .captures(block)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<u64>().ok())
            .unwrap_or(0);
        out.push(DavEntry {
            href: href_raw.to_string(),
            name,
            rel,
            is_dir,
            size,
        });
    }
    out.sort_by(|a, b| mh_core::media::natural_cmp(&a.name, &b.name));
    out
}

pub async fn propfind(mount: &Mount, rel: &str) -> Result<Vec<DavEntry>, String> {
    let target = join_remote_url(&mount.url, rel);
    let method = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let mut req = HTTP_CLIENT
        .request(method, &target)
        .header("Depth", "1")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>"#);
    if let Some(auth) = auth_header(mount) {
        req = req.header(header::AUTHORIZATION, auth);
    }
    let resp = req.send().await.map_err(|e| format!("连接失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() && status.as_u16() != 207 {
        return Err(format!("WebDAV HTTP {}", status.as_u16()));
    }
    let text = resp.text().await.map_err(|e| format!("读取响应失败：{e}"))?;
    Ok(parse_propfind_xml(&text, &mount.url, rel))
}

/// 扫描所有 `kind == "manga"` 的 WebDAV 挂载点。
pub async fn scan_manga_books(cfg: &Map<String, Value>, force: bool) -> Vec<WebDavBook> {
    let mounts: Vec<Mount> = mounts_from_cfg(cfg)
        .into_iter()
        .filter(|m| m.kind != "anime")
        .collect();
    if mounts.is_empty() {
        return Vec::new();
    }
    if !force {
        let g = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if now_secs() - g.manga_at < CACHE_TTL_SECS {
            return g.manga_books.clone();
        }
    }

    let mut books = Vec::new();
    for m in &mounts {
        let Ok(top) = propfind(m, "").await else {
            continue;
        };
        let root_imgs: Vec<&DavEntry> = top.iter().filter(|e| !e.is_dir && is_img_name(&e.name)).collect();
        if !root_imgs.is_empty() {
            let vpath = format!("webdav://{}", m.id);
            books.push(WebDavBook {
                id: bookid::book_id(&vpath),
                mount_id: m.id.clone(),
                title: m.name.clone(),
                path: vpath,
                cat: m.name.clone(),
                pages: root_imgs.len(),
                first_img: format!("webdav://{}/{}", m.id, root_imgs[0].rel),
            });
        }
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
        let mut set = tokio::task::JoinSet::new();
        for entry in top.into_iter().filter(|e| e.is_dir).take(120) {
            let sem = std::sync::Arc::clone(&sem);
            let m = m.clone();
            set.spawn(async move {
                let _permit = sem.acquire().await.ok()?;
                let children = propfind(&m, &entry.rel).await.ok()?;
                let imgs: Vec<&DavEntry> = children
                    .iter()
                    .filter(|c| !c.is_dir && is_img_name(&c.name))
                    .collect();
                if imgs.is_empty() {
                    return None;
                }
                let vpath = format!("webdav://{}/{}", m.id, entry.rel);
                Some(WebDavBook {
                    id: bookid::book_id(&vpath),
                    mount_id: m.id.clone(),
                    title: entry.name,
                    path: vpath,
                    cat: m.name,
                    pages: imgs.len(),
                    first_img: format!("webdav://{}/{}", m.id, imgs[0].rel),
                })
            });
        }
        while let Some(res) = set.join_next().await {
            if let Ok(Some(book)) = res {
                books.push(book);
            }
        }
    }

    let mut g = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    g.manga_at = now_secs();
    g.manga_books = books.clone();
    books
}

pub fn book_to_json(b: &WebDavBook) -> Value {
    json!({
        "id": b.id,
        "title": b.title,
        "path": b.path,
        "cat": b.cat,
        "category": b.cat,
        "pages": [],
        "totalImages": b.pages,
        "count": b.pages,
        "bytes": 0,
        "size": 0,
        "mtime": 0,
        "uploaded": 0,
        "cloudOnly": false,
        "archiveFile": false,
        "source": "webdav",
        "thumb": format!(
            "/api/thumbfile?path={}",
            utf8_percent_encode(&b.first_img, NON_ALPHANUMERIC)
        ),
    })
}

pub async fn find_manga_book(cfg: &Map<String, Value>, id_str: &str) -> Option<WebDavBook> {
    let want: u64 = id_str.trim().parse().ok()?;
    let books = scan_manga_books(cfg, false).await;
    books.into_iter().find(|b| b.id == want)
}

pub async fn list_book_images(cfg: &Map<String, Value>, vpath: &str) -> Vec<String> {
    let Some((id, rel)) = parse_vpath(vpath) else {
        return Vec::new();
    };
    let Some(mount) = mounts_from_cfg(cfg).into_iter().find(|m| m.id == id) else {
        return Vec::new();
    };
    let Ok(entries) = propfind(&mount, &rel).await else {
        return Vec::new();
    };
    entries
        .into_iter()
        .filter(|e| !e.is_dir && is_img_name(&e.name))
        .map(|e| format!("webdav://{}/{}", mount.id, e.rel))
        .collect()
}

/// 扫描所有 `kind == "anime"` 的 WebDAV 挂载点。
pub async fn scan_anime_series(cfg: &Map<String, Value>, force: bool) -> Vec<Value> {
    let mounts: Vec<Mount> = mounts_from_cfg(cfg)
        .into_iter()
        .filter(|m| m.kind == "anime")
        .collect();
    if mounts.is_empty() {
        return Vec::new();
    }
    if !force {
        let g = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if now_secs() - g.anime_at < CACHE_TTL_SECS {
            return g.anime_series.clone();
        }
    }

    let mut series = Vec::new();
    for m in &mounts {
        let Ok(top) = propfind(m, "").await else {
            continue;
        };
        let root_vids: Vec<DavEntry> = top.iter().filter(|e| !e.is_dir && is_vid_name(&e.name)).cloned().collect();
        if !root_vids.is_empty() {
            series.push(build_series_json(m, &m.name, "", root_vids));
        }
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
        let mut set = tokio::task::JoinSet::new();
        for entry in top.into_iter().filter(|e| e.is_dir).take(120) {
            let sem = std::sync::Arc::clone(&sem);
            let m = m.clone();
            set.spawn(async move {
                let _permit = sem.acquire().await.ok()?;
                let children = propfind(&m, &entry.rel).await.ok()?;
                let vids: Vec<DavEntry> = children
                    .into_iter()
                    .filter(|c| !c.is_dir && is_vid_name(&c.name))
                    .collect();
                if vids.is_empty() {
                    return None;
                }
                Some(build_series_json(&m, &entry.name, &entry.rel, vids))
            });
        }
        while let Some(res) = set.join_next().await {
            if let Ok(Some(item)) = res {
                series.push(item);
            }
        }
    }

    let mut g = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    g.anime_at = now_secs();
    g.anime_series = series.clone();
    series
}

pub(super) fn build_series_json(m: &Mount, name: &str, rel: &str, vids: Vec<DavEntry>) -> Value {
    let dir = if rel.is_empty() {
        format!("webdav://{}", m.id)
    } else {
        format!("webdav://{}/{}", m.id, rel)
    };
    let mut eps: Vec<Value> = vids
        .into_iter()
        .enumerate()
        .map(|(idx, v)| {
            let (_, ep) = anime::episode_of(&v.name);
            let no = if ep > 0 { ep } else { (idx + 1) as u32 };
            json!({
                "no": no,
                "ep": no,
                "name": v.name,
                "file": v.name,
                "path": format!("webdav://{}/{}", m.id, v.rel),
                "size": v.size,
                "sub": "",
            })
        })
        .collect();
    eps.sort_by(|a, b| {
        let na = a.get("no").and_then(Value::as_f64).unwrap_or(0.0);
        let nb = b.get("no").and_then(Value::as_f64).unwrap_or(0.0);
        na.partial_cmp(&nb).unwrap_or(std::cmp::Ordering::Equal)
    });
    json!({
        "name": name,
        "dir": dir,
        "count": eps.len(),
        "eps": eps,
        "source": "webdav",
        "mountName": m.name,
        "mtime": 0,
    })
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_normalization_adds_scheme() {
        assert_eq!(normalize_proxy("127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(normalize_proxy(" http://127.0.0.1:7890 "), "http://127.0.0.1:7890");
        assert_eq!(normalize_proxy(""), "");
    }

    #[test]
    fn checked_client_rejects_invalid_proxy() {
        assert!(client_for_proxy_checked("main", false).is_err() || client_for_proxy_checked("http://[bad", false).is_err());
        assert!(client_for_proxy_checked("http://[bad", false).is_err());
    }
}
