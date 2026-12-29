use super::*;

/// 书架封面的长边（与现版 420 一致）。
pub(super) const THUMB_SIDE: u32 = 420;

pub(super) const THUMB_QUALITY: u8 = 82;

/// 中转缓存上限 1 GB（与现版一致）。超了按 mtime 从旧到新删到 90%。
pub(super) const CACHE_CAP: u64 = 1024 * 1024 * 1024;

/// 整包封面允许"整份下载"的上限；超过就只走 Range。
pub(super) const PACK_FULL_MAX: u64 = 12 * 1024 * 1024;

/// PDF 扫前 2MB 找内嵌 JPEG。
pub(super) const PDF_SCAN: usize = 2 * 1024 * 1024;

pub(super) fn cache_dir(state: &AppState) -> PathBuf {
    state.data_dir.join("imgcache")
}

pub(super) fn cache_key(store: &str, obj: &str, thumb: bool) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(store.as_bytes());
    h.update(b"|");
    h.update(obj.as_bytes());
    let digest = h.finalize();
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    let mut out = hex[..24].to_string();
    if thumb {
        out.push_str("_t");
    }
    out
}

/// 对象键逐段校验。返回规范化后的键；不合法回 None。
pub(super) fn sanitize_obj(raw: &str) -> Option<String> {
    let mut parts = Vec::new();
    for p in raw.split('/') {
        let p = p.trim();
        if p.is_empty() || p == "." || p == ".." {
            return None;
        }
        if p.contains('\\') || p.contains(':') {
            return None;
        }
        parts.push(p);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

pub(super) fn sniff(data: &[u8]) -> &'static str {
    if data.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if data.starts_with(b"GIF8") {
        "image/gif"
    } else if data.len() > 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "application/octet-stream"
    }
}

/// 同一张图的并发请求只出一次网（浏览器/重试会同时打两三次）。
pub(super) fn inflight() -> &'static Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static MAP: OnceLock<Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    MAP.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// 缓存已用字节（惰性扫一次，之后按增量维护）。
pub(super) fn cache_bytes() -> &'static Mutex<Option<u64>> {
    static B: OnceLock<Mutex<Option<u64>>> = OnceLock::new();
    B.get_or_init(|| Mutex::new(None))
}

pub(super) fn dir_size(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    rd.filter_map(|e| e.ok())
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

/// 超过上限就按 mtime 从旧到新删，直到降到 90%。
///
/// 为什么不引 LRU 库：缓存目录是**平的**（一层文件），扫一遍几毫秒；
/// 真正需要的是"别无限涨"，不是精确的命中率。
pub(super) fn prune_to(dir: &Path, cap: u64) -> u64 {
    let mut files: Vec<(PathBuf, std::time::SystemTime, u64)> = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        if !md.is_file() {
            continue;
        }
        let mtime = md.modified().unwrap_or(std::time::UNIX_EPOCH);
        files.push((e.path(), mtime, md.len()));
    }
    let mut total: u64 = files.iter().map(|x| x.2).sum();
    if total <= cap {
        return total;
    }
    files.sort_by_key(|x| x.1);
    let target = cap / 10 * 9;
    for (p, _, len) in files {
        if total <= target {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(len);
        }
    }
    total
}

pub(super) fn note_write(file: &Path, new_len: u64) {
    let dir = match file.parent() {
        Some(d) => d,
        None => return,
    };
    let old = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    let mut g = cache_bytes().lock().unwrap_or_else(|e| e.into_inner());
    let cur = g.unwrap_or_else(|| dir_size(dir));
    let next = cur.saturating_sub(old).saturating_add(new_len);
    *g = Some(if next > CACHE_CAP {
        prune_to(dir, CACHE_CAP)
    } else {
        next
    });
}

/// 只取开头 64KB + 一个 Range 就拿 zip 的第一张图。
///
/// 中央目录在文件末尾，`ZipArchive` 必须整份；我们只读**第一个本地文件头**，
/// 所以 28MB 的整包也能 ~1 秒出封面。
pub(super) async fn zip_cover_ranged(
    drv: &Arc<dyn crate::cloud::Driver>,
    key: &str,
) -> Result<Vec<u8>, String> {
    let head = drv.get_range(key, 0, 64 * 1024).await?;
    let e = mh_core::media::zip_first_local(&head)
        .ok_or_else(|| "第一个条目读不出来（可能用了数据描述符 / ZIP64）".to_string())?;
    if !mh_core::media::is_image_name(&e.name) {
        return Err(format!("第一个条目不是图片：{}", e.name));
    }
    let need_end = e.data_start + e.compressed;
    let comp = if head.len() >= need_end {
        head[e.data_start..need_end].to_vec()
    } else {
        let got = drv.get_range(key, e.data_start as u64, e.compressed).await?;
        if got.len() >= need_end {
            got[e.data_start..need_end].to_vec() // 服务端忽略了 Range，回了整份
        } else if got.len() >= e.compressed {
            got[got.len() - e.compressed..].to_vec()
        } else {
            return Err("Range 取回的数据不完整".to_string());
        }
    };
    match e.method {
        0 => Ok(comp), // stored
        8 => mh_core::media::inflate_raw(&comp).ok_or_else(|| "deflate 解不开".to_string()),
        m => Err(format!("不支持的压缩方式：{m}")),
    }
}

/// 持锁期间在 map 里留一个标记；没人等了就删掉，别让 map 随着看书无限涨。
pub(super) struct Inflight {
    pub(super) key: String,
    pub(super) gate: Arc<tokio::sync::Mutex<()>>,
    pub(super) _guard: tokio::sync::OwnedMutexGuard<()>,
}

impl Inflight {
    /// 拿锁。**必须把同一个 Arc 直接移进结构体**（别再 clone 一份）：
    /// 多一份引用，Drop 里的 strong_count 就判断错，map 会留下垃圾。
    pub(super) async fn acquire(key: String, gate: Arc<tokio::sync::Mutex<()>>) -> Self {
        let guard = gate.clone().lock_owned().await;
        Self {
            key,
            gate,
            _guard: guard,
        }
    }
}

impl Drop for Inflight {
    fn drop(&mut self) {
        // map + self.gate + guard 自己 = 3；还有别人在等就会 > 3
        if Arc::strong_count(&self.gate) <= 3 {
            if let Ok(mut m) = inflight().lock() {
                m.remove(&self.key);
            }
        }
    }
}

pub(super) fn fail(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, axum::Json(json!({"error": msg.into()}))).into_response()
}

pub async fn get_img(
    State(state): State<Arc<AppState>>,
    AxPath((store, obj)): AxPath<(String, String)>,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let thumb = params.get("t").map(|v| v == "1").unwrap_or(false);
    let Some(obj) = sanitize_obj(&obj) else {
        return fail(StatusCode::BAD_REQUEST, format!("路径不完整：{obj}"));
    };
    let store = store.trim();
    if store.is_empty() {
        return fail(StatusCode::BAD_REQUEST, "没给库名");
    }

    let dir = cache_dir(&state);
    let file = dir.join(cache_key(store, &obj, thumb));
    let serve = |data: Vec<u8>| -> Response {
        let ct = if thumb {
            axum::http::HeaderValue::from_static("image/jpeg")
        } else {
            axum::http::HeaderValue::from_static(sniff(&data))
        };
        ([(header::CONTENT_TYPE, ct)], data).into_response()
    };
    if let Ok(data) = std::fs::read(&file) {
        return serve(data);
    }

    // 同一张图并发只出一次网；排队的那几个拿到锁后**先再看一眼磁盘**
    // （前一个刚写完，别又下一遍）。
    let gate = {
        let mut m = inflight().lock().unwrap_or_else(|e| e.into_inner());
        m.entry(file.to_string_lossy().to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let waiter = Inflight::acquire(file.to_string_lossy().to_string(), gate).await;
    if let Ok(data) = std::fs::read(&file) {
        drop(waiter);
        return serve(data);
    }

    let cfg = state.config();
    let drv = match state.cloud.driver(&cfg, store).await {
        Ok(d) => d,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, format!("库用不了：{e}")),
    };
    let raw = match drv.get_bytes(&obj).await {
        Ok(b) => b,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, format!("取图失败：{e}")),
    };
    let (payload, ctype) = if thumb {
        /* B4：大图缩放解码是 CPU/内存密集同步活，必须移出 async runtime 线程。 */
        let raw = Arc::new(raw);
        let decode = {
            let src = Arc::clone(&raw);
            tokio::task::spawn_blocking(move || {
                render::downscale_to_jpeg(src.as_slice(), THUMB_SIDE, THUMB_QUALITY)
            })
            .await
        };
        match decode {
            Ok(Some(j)) => (j, "image/jpeg"),
            _ => {
                let ct = sniff(&raw);
                (raw.as_slice().to_vec(), ct) // 压不成/解码失败原图直出，至少不白给
            }
        }
    } else {
        let ct = sniff(&raw);
        (raw, ct)
    };

    // 落盘失败不影响这次返回（顶多下次再取一遍）
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(e) = std::fs::write(&file, &payload) {
        tracing::warn!(error = %e, path = %file.display(), "云端图缓存写不进去");
    } else {
        note_write(&file, payload.len() as u64);
    }
    drop(waiter);
    let ct = axum::http::HeaderValue::from_static(ctype);
    ([(header::CONTENT_TYPE, ct)], payload).into_response()
}

/// 整包书（zip/pdf）的封面：`GET /api/cloud/thumb?store=&id=`
///
/// 逐页书直接吃公开地址/中转（`cloudlist` 里就把 `thumb` 填好了），走不到这里。
/// 整包书在桶里只有一个 `book.zip` / `book.pdf`：**取回来渲第一张**当封面。
/// 一次取回就落盘缓存，第二次是纯读文件；超过 64MB 的包宁可不给封面。
pub async fn get_cloud_thumb(
    State(state): State<Arc<AppState>>,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let id = params.get("id").map(String::as_str).unwrap_or("").trim().to_string();
    if id.is_empty() {
        return fail(StatusCode::BAD_REQUEST, "没给书 id");
    }
    let cfg = state.config();
    let store = match params.get("store").map(String::as_str).unwrap_or("").trim() {
        "" => crate::cloud::default_key(&cfg),
        x => x.to_string(),
    };
    let file = cache_dir(&state).join(format!("cloudthumb_{}", cache_key(&store, &id, true)));
    if let Ok(data) = std::fs::read(&file) {
        return ([(header::CONTENT_TYPE, "image/jpeg")], data).into_response();
    }

    let drv = match state.cloud.driver(&cfg, &store).await {
        Ok(d) => d,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, format!("库用不了：{e}")),
    };
    let (pack, size) = match resolve_pack(&state, &drv, &store, &id).await {
        Ok(x) => x,
        Err((st, msg)) => return fail(st, msg),
    };
    let t_extract = std::time::Instant::now();
    let img = match pack_first_image(&drv, &pack, size).await {
        Ok(b) => b,
        Err((st, msg)) => return fail(st, msg),
    };
    if let Some(dim) = mh_core::render::image_head_size(&img) {
        tracing::debug!(bytes = img.len(), ?dim, "整包封面：第一张图已取出");
    }
    /* B4：整包首图缩放解码同样移出 async runtime 线程。 */
    let payload = match tokio::task::spawn_blocking(move || {
        render::downscale_to_jpeg(&img, THUMB_SIDE, THUMB_QUALITY)
    })
    .await
    {
        Ok(Some(j)) => j,
        _ => return fail(StatusCode::UNPROCESSABLE_ENTITY, "第一张图解不开"),
    };
    tracing::debug!(
        ms = t_extract.elapsed().as_millis(),
        bytes = payload.len(),
        "整包封面：提取 + 缩放完成"
    );
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(e) = std::fs::write(&file, &payload) {
        tracing::warn!(error = %e, "整包封面缓存写不进去");
    } else {
        note_write(&file, payload.len() as u64);
    }
    ([(header::CONTENT_TYPE, "image/jpeg")], payload).into_response()
}

/// 这本书的整包对象在哪、多大。
///
/// 先看账本（放进书库的书存着引用），没有就列这个目录找 `book.*`。
pub(super) async fn resolve_pack(
    state: &Arc<AppState>,
    drv: &Arc<dyn crate::cloud::Driver>,
    store: &str,
    id: &str,
) -> Result<(String, u64), (StatusCode, String)> {
    let led = crate::cloudlist::Ledger::build(&state.index);
    if let Some((fid, size)) = led.rec(id).and_then(|r| {
        let fid = r.get("fileId").and_then(serde_json::Value::as_str)?;
        if fid.is_empty() {
            return None;
        }
        Some((
            fid.to_string(),
            r.get("size").and_then(serde_json::Value::as_u64).unwrap_or(0),
        ))
    }) {
        return Ok((fid, size));
    }
    let prefix = state
        .store
        .store(store)
        .and_then(|r| r.get("prefix").cloned())
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "mh".to_string());
    let prefix = prefix.trim_matches('/');
    let head = if prefix.is_empty() {
        format!("{id}/")
    } else {
        format!("{prefix}/{id}/")
    };
    let rows = drv.list_prefix(&head, 200).await.map_err(|e| {
        (StatusCode::BAD_GATEWAY, format!("列不了这个库：{e}"))
    })?;
    rows.into_iter()
        .find(|(k, _)| {
            k.rsplit('/')
                .next()
                .map(|name| {
                    let low = name.to_lowercase();
                    low.starts_with("book")
                        && mh_core::media::ARCH_SUFFIX
                            .iter()
                            .any(|(suf, _)| low.ends_with(suf))
                })
                .unwrap_or(false)
        })
        .ok_or_else(|| (StatusCode::NOT_FOUND, "这本书在云端没有整包对象".to_string()))
}

/// 从整包里取第一张图：zip 走 Range + 本地头，PDF 只扫前 2MB。
pub(super) async fn pack_first_image(
    drv: &Arc<dyn crate::cloud::Driver>,
    pack: &str,
    size: u64,
) -> Result<Vec<u8>, (StatusCode, String)> {
    let low = pack.to_lowercase();
    let zip_like = mh_core::media::ARCH_SUFFIX
        .iter()
        .any(|(suf, kind)| *kind == "zip" && low.ends_with(suf));
    let pdf_like = low.ends_with(".pdf");
    if zip_like {
        match zip_cover_ranged(drv, pack).await {
            Ok(b) => return Ok(b),
            Err(e) => {
                // 只有小包才整份取（28MB 的包为了封面全下来要一分多钟）
                if size == 0 || size > PACK_FULL_MAX {
                    return Err((
                        StatusCode::PAYLOAD_TOO_LARGE,
                        format!(
                            "整包 {:.1} MB，首个条目取不出来（{e}）；不整份下载",
                            size as f64 / 1048576.0
                        ),
                    ));
                }
                return match drv.get_bytes(pack).await {
                    // 账本里的 size 可能是旧的：真取回来还要再核一次
                    Ok(raw) if raw.len() as u64 > PACK_FULL_MAX => Err((
                        StatusCode::PAYLOAD_TOO_LARGE,
                        format!(
                            "整包实际 {:.1} MB，超过封面整份下载上限",
                            raw.len() as f64 / 1048576.0
                        ),
                    )),
                    Ok(raw) => mh_core::media::archive_first_image(&raw)
                        .map(|(_, b)| b)
                        .ok_or_else(|| {
                            (StatusCode::UNPROCESSABLE_ENTITY, "这个整包里没找到可用的第一张图".to_string())
                        }),
                    Err(e2) => Err((StatusCode::BAD_GATEWAY, format!("取整包失败：{e2}"))),
                };
            }
        }
    }
    if !pdf_like {
        return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "这个对象不是 zip / pdf".to_string()));
    }
    let t0 = std::time::Instant::now();
    let head = match drv.get_range(pack, 0, PDF_SCAN).await {
        Ok(h) => {
            tracing::debug!(ms = t0.elapsed().as_millis(), len = h.len(), "PDF 封面 Range 取回");
            h
        }
        Err(e) if size > 0 && size <= PACK_FULL_MAX => {
            tracing::warn!(error = %e, key = %pack, size, "PDF Range 取封面失败，退回整份");
            return match drv.get_bytes(pack).await {
                Ok(raw) if raw.len() as u64 > PACK_FULL_MAX => Err((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    format!(
                        "PDF 实际 {:.1} MB，超过封面整份下载上限",
                        raw.len() as f64 / 1048576.0
                    ),
                )),
                Ok(raw) => Ok(raw),
                Err(e2) => Err((StatusCode::BAD_GATEWAY, format!("取整包失败：{e2}"))),
            };
        }
        Err(e) => {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                format!(
                    "PDF {:.1} MB 且不支持 Range（{e}），不整份下载",
                    size as f64 / 1048576.0
                ),
            ))
        }
    };
    mh_core::media::pdf_first_jpeg(&head[..head.len().min(PDF_SCAN)]).ok_or_else(|| {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            "这个 PDF 里没有可直接取的 JPEG（需要 PDF 渲染引擎，本版没有）".to_string(),
        )
    })
}

/// 缓存目录（给「清理缓存」用）。
pub fn cache_path(state: &AppState) -> PathBuf {
    cache_dir(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_and_absolute() {
        assert!(sanitize_obj("mh/1/p0001.jpg").is_some());
        assert!(sanitize_obj("mh/../p.jpg").is_none());
        assert!(sanitize_obj("/etc/passwd").is_none());
        assert!(sanitize_obj("mh//p.jpg").is_none());
        assert!(sanitize_obj("C:/x.jpg").is_none());
        assert_eq!(sanitize_obj(" mh / 1 / p.jpg ").as_deref(), Some("mh/1/p.jpg"));
    }

    #[test]
    fn sniff_common_types() {
        assert_eq!(sniff(&[0xff, 0xd8, 0xff, 0]), "image/jpeg");
        assert_eq!(sniff(b"\x89PNG\r\n\x1a\nrest"), "image/png");
        assert_eq!(sniff(b"GIF89a"), "image/gif");
        assert_eq!(sniff(b"RIFFxxxxWEBPmore"), "image/webp");
        assert_eq!(sniff(b"<html>"), "application/octet-stream");
    }

    #[test]
    fn cache_key_is_stable_and_distinct() {
        assert_eq!(cache_key("r2", "mh/1/p1.jpg", false), cache_key("r2", "mh/1/p1.jpg", false));
        assert_ne!(cache_key("r2", "mh/1/p1.jpg", false), cache_key("r2", "mh/1/p1.jpg", true));
        assert_ne!(cache_key("r2", "mh/1/p1.jpg", false), cache_key("main", "mh/1/p1.jpg", false));
    }
}

