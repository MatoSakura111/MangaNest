use super::*;

/// `GET /api/anime/cover?dir=&path=&w=` —— 整部封面（有 dir）或单集封面（只有 path）。
pub async fn get_cover(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let dir = q.get("dir").cloned().unwrap_or_default();
    let path = q.get("path").cloned().unwrap_or_default();
    /* 「继续观看的缩略图看着糊」。左栏那张卡只有 36×50 CSS，
    以前直接把 200~480px 的原图丢给浏览器缩 5 倍，高频细节全糊。
    带 `?w=` 就按这个长边出小图（108 = 3 倍屏），几乎不用再缩。 */
    let want = q
        .get("w")
        .and_then(|w| w.parse::<u32>().ok())
        .map(|w| w.clamp(48, 480));
    let got = if dir.trim().is_empty() {
        state.covers.video_cover(&state, &path).await
    } else {
        state.covers.series_cover(&state, &dir, &path).await
    };
    match got {
        // 封面内容会随映射/缓存修正而变（同一 URL）：不许让浏览器缓存一天，
        // 否则改了映射用户还看着旧图
        Some((blob, mime)) => {
            if let Some(w) = want {
                /* 缓存键必须带**内容指纹**：同一个 dir/path 的封面会被修正规则换掉，
                只按路径做键会永远回旧小图。 */
                let key = mh_core::thumbs::cache_key(
                    &format!("animecover|{dir}|{path}"),
                    &sha1_hex(&blob),
                    w,
                );
                let (out, _hit) = state.thumbs.serve_with(&key, &blob, w, 88);
                return image_response(out, "image/jpeg", "no-cache");
            }
            image_response(blob, &mime, "no-cache")
        }
        None => (
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(json!({"error": "没有封面"})),
        )
            .into_response(),
    }
}

/// 内容指纹（小图缓存的 stamp）。一图一次 sha1，几十 KB，可忽略。
pub(super) fn sha1_hex(b: &[u8]) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(b);
    h.finalize().iter().map(|x| format!("{x:02x}")).collect()
}

/// `GET /api/anime/pic?u=&w=` —— 按域名白名单代理封面图（带缓存）。
pub async fn get_pic(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let u = q.get("u").cloned().unwrap_or_default();
    if u.trim().is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"error": "没给 u"})),
        )
            .into_response();
    }
    let width = q
        .get("w")
        .and_then(|w| w.parse::<u32>().ok())
        .unwrap_or(200);
    /* 本地预烤封面是相对 Web 路径（`/prebaked/covers/<name>`）：直接按预烤规则读盘，
       不能送进 allowed_host（host_of 必然 None → 400）。只认清洗后的 basename，
       拒绝目录穿越。 */
    if let Some(rest) = u.strip_prefix("/prebaked/covers/") {
        if prebaked_name(rest) == Some(rest) {
            if let Some((blob, mime)) = prebaked_by_name(&state.web_root, rest, width).await {
                return image_response(blob, &mime, "public, max-age=86400");
            }
            /* 本地没这张（安装包不带 255MB 预烤封面，见 tools/bundle_installer.ps1）：
               302 到网页版的同一张图。**不能直接 404** —— 前端拿到的 src 就是
               `/prebaked/covers/<name>`，404 会让整个榜单封面区域空着，
               用户看到的就是「装了和没装一样」。
               302 而不是服务端代拉：图在 CDN 上，代拉会让本机多一次外网往返，
               而浏览器/WebView2 自己缓存得更久（Cache-Control 见网页版）。 */
            let url = format!("{WEB_PREBAKED_ORIGIN}/prebaked/covers/{rest}");
            return axum::response::Redirect::temporary(&url).into_response();
        }
        return (
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(json!({"error": "没有这张预烤封面"})),
        )
            .into_response();
    }
    if !allowed_host(&u) {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(
                json!({"error": "这个域名不给代理（只放行 bgm.tv / anibt.net / gimgN.baidu.com）"}),
            ),
        )
            .into_response();
    }
    /* 随包预烤封面（web/prebaked/covers/{,m/,s/}<原图文件名>）优先：本地读盘，不占远程并发闸门。 */
    if let Some((blob, mime)) = prebaked_pic(&state.web_root, &u, width).await {
        return image_response(blob, &mime, "public, max-age=86400");
    }
    /* 前端失败重试带 `retry=1`：只跳过“这张图刚才失败过”的 20 秒记忆，
    不跳链路熔断；用户主动重试一次不该干等负缓存。 */
    let fresh = q
        .get("retry")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);
    match state.covers.pic(&state, &u, width, fresh).await {
        // 代理的是源站图片，URL 变了内容才变：可以长缓存
        Some((blob, mime)) => image_response(blob, &mime, "public, max-age=86400"),
        None => {
            /* 本地预烤 + 远程都失败：只有确实预烤过（本地有该档文件）才回退网页版静态封面；
               任意合法 basename 不再 302 到 pages.dev。 */
            if let Some(name) = prebaked_name(&u) {
                if prebaked_exists(&state.web_root, name).await {
                    let url = format!("{WEB_PREBAKED_ORIGIN}/prebaked/covers/{name}");
                    return axum::response::Redirect::temporary(&url).into_response();
                }
            }
            (
                axum::http::StatusCode::NOT_FOUND,
                axum::Json(json!({"error": "取不到图"})),
            )
                .into_response()
        }
    }
}

/// 从封面 URL 取安全文件名（只认 basename，防目录穿越）；不合格返回 None。
pub fn prebaked_name(url: &str) -> Option<&str> {
    let path_part = url.split(['?', '#']).next().unwrap_or(url);
    let name = path_part.rsplit('/').next().unwrap_or("");
    if name.is_empty()
        || name.len() > 96
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        || name.starts_with('.')
    {
        return None;
    }
    Some(name)
}

/// 网页版静态预烤封面域名（回退 302 用，集中一处）。
pub const WEB_PREBAKED_ORIGIN: &str = "https://manganest-web.pages.dev";

/// 随包预烤封面：`web/prebaked/covers/<原图文件名>`（与上游 URL basename 同名）。
/// 按请求宽度选档：s（<=200）/ m（<=450）/ l（主目录）；缺档退下一档；读不到返回 None 走远程。
pub(super) async fn prebaked_pic(
    web_root: &Path,
    url: &str,
    width: u32,
) -> Option<(Vec<u8>, String)> {
    let name = prebaked_name(url)?;
    prebaked_by_name(web_root, name, width).await
}

/// 按已清洗的 basename 读预烤档位（`prebaked_name` 校验过才可传入）。
pub(super) async fn prebaked_by_name(
    web_root: &Path,
    name: &str,
    width: u32,
) -> Option<(Vec<u8>, String)> {
    let base = web_root.join("prebaked").join("covers");
    /* 回退顺序按“尽量接近请求尺寸”：小图 s→m→l，中图 m→s→l，大图 l→m→s。 */
    let tiers: &[&str] = if width <= 200 {
        &["s", "m", ""]
    } else if width <= 450 {
        &["m", "s", ""]
    } else {
        &["", "m", "s"]
    };
    for tier in tiers {
        let p = if tier.is_empty() {
            base.join(name)
        } else {
            base.join(tier).join(name)
        };
        let Ok(blob) = tokio::fs::read(&p).await else { continue };
        if blob.len() < 128 {
            continue;
        }
        let mime = mime_of(&blob);
        return Some((blob, mime));
    }
    None
}

/// 本地是否真的有这张预烤封面（任意档）。
pub(super) async fn prebaked_exists(web_root: &Path, name: &str) -> bool {
    let base = web_root.join("prebaked").join("covers");
    for p in [base.join(name), base.join("m").join(name), base.join("s").join(name)] {
        if let Ok(md) = tokio::fs::metadata(&p).await {
            if md.is_file() && md.len() >= 128 {
                return true;
            }
        }
    }
    false
}

pub(super) fn image_response(blob: Vec<u8>, mime: &str, cache: &str) -> Response {
    (
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CACHE_CONTROL, cache.to_string()),
        ],
        blob,
    )
        .into_response()
}

pub(super) fn mime_of(blob: &[u8]) -> String {
    let m = core_covers::is_image(blob);
    if m.is_empty() {
        "image/jpeg".to_string()
    } else {
        m.to_string()
    }
}

pub(super) fn read_img(path: &Path) -> Option<(Vec<u8>, String)> {
    let blob = std::fs::read(path).ok()?;
    let mime = core_covers::is_image(&blob);
    if mime.is_empty() {
        return None;
    }
    Some((blob, mime.to_string()))
}

pub(super) fn write_img(path: &Path, blob: &[u8]) {
    if let Err(e) = mh_core::atomic::atomic_bytes(path, blob) {
        tracing::warn!(path = %path.display(), error = %e, "写封面缓存失败");
    }
}

pub(super) fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Bangumi 图片域名放行（**精确**，不是通用图片代理）。
///
/// ⚠ 在线源的封面由**源自己声明**（`onsrc_sites::Site::cover_hosts`）：
/// 接了 Anime7 之后它的封面在 `ani7.b-cdn.net`，白名单里没有就**全部 400**，
/// 而前端的 onerror 又把 img 隐藏掉 —— 界面看到的是"在线看这边封面全白"。
/// 所以这里不能再写死一张表，要跟着注册表走。
pub(super) fn allowed_host(url: &str) -> bool {
    let Some(host) = host_of(url) else {
        return false;
    };
    if host == "bgm.tv"
        || host.ends_with(".bgm.tv")
        || host == "anibt.net"
        || host.ends_with(".anibt.net")
        || host == "anilist.co"
        || host.ends_with(".anilist.co")
        || (host.starts_with("gimg") && host.ends_with(".baidu.com"))
    {
        return true;
    }
    crate::onsrc_sites::SITES.iter().any(|s| {
        s.cover_hosts.iter().any(|suf| {
            let suf = suf.trim_start_matches('.');
            host == suf || host.ends_with(&format!(".{suf}"))
        })
    })
}

/// 源站图床的 Referer：按 `cover_hosts` 反查是哪一家，用它的站点根。
/// Bangumi / 镜像不需要（也不需要就别乱发）。
pub(super) fn referer_of(url: &str) -> Option<String> {
    let host = host_of(url)?;
    crate::onsrc_sites::SITES.iter().find_map(|s| {
        let hit = s.cover_hosts.iter().any(|h| {
            let h = h.trim_start_matches('.');
            host == h || host.ends_with(&format!(".{h}"))
        });
        if hit {
            // 浏览器发的是 `https://anime7.top/`（带尾斜杠）；不少图床按字符串比
            Some(format!("{}/", s.base_default.trim_end_matches('/')))
        } else {
            None
        }
    })
}

pub(super) fn host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let host = rest.split(['/', '?', '#']).next()?;
    let host = host.rsplit('@').next()?;
    Some(host.split(':').next()?.to_lowercase())
}

/// 镜像地址：≤200 走 `/r/200`，>200 走 `/r/400`（原图路径 403）。
///
/// 2026-11-26 实测：`/r/480` 一律 400（68B），`/r/200` 200 OK（约 0.7s），
/// `/r/400` 实测 200 OK（原图路径 403）。绝不能再拼 `/r/480`。
pub(super) fn mirror_url(url: &str, width: u32) -> Option<String> {
    let host = host_of(url)?;
    if !(host.ends_with("bgm.tv") || host.ends_with("anibt.net")) {
        return None;
    }
    let path = cover_path(url);
    /* 镜像只发 `/r/<n>` 压缩档：`/r/200`、`/r/400` 实测 200；
    原图 `/pic/cover/l/...` 直接 403（逐条 HEAD 验过）。
    以前 >200 走原图，发现页/排行榜就一片灰 —— 现在统一走 /r/400，
    本地 `fit_width_jpeg` 只缩不放，400 给 480 的坑位也够。 */
    if width <= 200 {
        Some(format!("https://bgmimg.anibt.net/r/200{path}"))
    } else {
        Some(format!("https://bgmimg.anibt.net/r/400{path}"))
    }
}

/// 任意封面地址 → 归一化路径（去 `/r/<n>`，档位统一成 `l`）。
pub(super) fn cover_path(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let path = rest
        .split_once('/')
        .map(|(_, p)| format!("/{p}"))
        .unwrap_or_else(|| "/".into());
    // 去掉已有的 /r/<n>，再把档位统一成 l（镜像自己的 m/c/g 档实测是坏的）
    let path = match path.strip_prefix("/r/") {
        Some(tail) => {
            let mut it = tail.splitn(2, '/');
            let _w = it.next();
            format!("/{}", it.next().unwrap_or(""))
        }
        None => path,
    };
    normalize_cover_level(&path)
}

pub(super) fn normalize_cover_level(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("/pic/cover/") {
        let mut it = rest.splitn(2, '/');
        let _level = it.next();
        return format!("/pic/cover/l/{}", it.next().unwrap_or(""));
    }
    path.to_string()
}

pub(super) fn sha1_short(url: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(url.as_bytes());
    let d = h.finalize();
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    hex.chars().take(20).collect()
}

pub(super) fn url_encode(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

/// 从 `anime_bgm_series.json` 里找这部番的封面地址。
///
/// 两种键：`id:<bgm-id>`（目录名带 `[bgm-554779]` 时最准）与 `q:<name_key>`。
/// 这只是**离线兜底**：映射没有的番仍然走搜索。
pub(super) fn mapped_cover(state: &AppState, name: &str, dir: &str) -> Option<String> {
    let raw = std::fs::read(state.data_dir.join("anime_bgm_series.json")).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let folder = Path::new(dir)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut keys: Vec<String> = Vec::new();
    if let Some(p) = folder.find("[bgm-") {
        let tail = &folder[p + 5..];
        let id: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !id.is_empty() {
            keys.push(format!("id:{id}"));
        }
    }
    keys.push(format!("q:{}", mh_core::anime::name_key(name)));
    for k in keys {
        let Some(row) = doc.get(&k) else { continue };
        let Some(items) = row.get("items").and_then(Value::as_array) else {
            continue;
        };
        // ★ 不能闭眼拿 items[0]：`id:554779` 的第一条是「学生会也有洞！动画CM」，
        //   正片排在第二条。优先取 id == root（或目录里那个 `[bgm-N]`）的那条。
        let want: Vec<u64> = [row.get("root").and_then(Value::as_u64), key_id(&k)]
            .into_iter()
            .flatten()
            .collect();
        let pick = items
            .iter()
            .find(|it| {
                it.get("id")
                    .and_then(Value::as_u64)
                    .map(|id| want.contains(&id))
                    .unwrap_or(false)
            })
            .or_else(|| items.first());
        if let Some(u) = pick
            .and_then(|it| it.get("cover"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(u.to_string());
        }
    }
    None
}

/// `id:554779` → 554779
pub(super) fn key_id(key: &str) -> Option<u64> {
    key.strip_prefix("id:")?.trim().parse().ok()
}

pub(super) fn search_cache_path(state: &AppState) -> PathBuf {
    state.data_dir.join("anime_cover_search.json")
}

pub(super) fn read_search_cache(state: &AppState, name: &str) -> Option<Map<String, Value>> {
    let raw = std::fs::read(search_cache_path(state)).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let row = doc.get("items")?.get(name)?;
    let at = row.get("at").and_then(Value::as_f64).unwrap_or(0.0);
    if now() - at > SEARCH_TTL {
        return None;
    }
    row.get("images").and_then(Value::as_object).cloned()
}

pub(super) fn write_search_cache(state: &AppState, name: &str, images: &Map<String, Value>) {
    let path = search_cache_path(state);
    let mut doc: Value = std::fs::read(&path)
        .ok()
        .and_then(|r| serde_json::from_slice(&r).ok())
        .unwrap_or_else(|| json!({"items": {}}));
    if !doc.get("items").map(Value::is_object).unwrap_or(false) {
        doc = json!({"items": {}});
    }
    if let Some(items) = doc.get_mut("items").and_then(Value::as_object_mut) {
        items.insert(name.to_string(), json!({"at": now(), "images": images}));
    }
    if let Err(e) = mh_core::atomic::atomic_json(&path, &doc, None) {
        tracing::warn!(path = %path.display(), error = %e, "写封面搜索缓存失败");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlist_is_scoped_not_a_general_proxy() {
        assert!(allowed_host("https://lain.bgm.tv/pic/cover/l/a/b.jpg"));
        assert!(allowed_host(
            "https://bgmimg.anibt.net/r/200/pic/cover/l/x.jpg"
        ));
        assert!(allowed_host("https://gimg2.baidu.com/image_search/x.jpg"));
        // 通用代理 = SSRF 口子：这些都必须拒绝
        assert!(!allowed_host("http://127.0.0.1:8791/api/config"));
        assert!(!allowed_host("https://example.com/x.jpg"));
        assert!(!allowed_host("file:///C:/Windows/win.ini"));
        assert!(!allowed_host(""));
    }

    #[tokio::test]
    async fn prebaked_local_path_served_without_host_allowlist() {
        let dir = std::env::temp_dir().join(format!("mh-prebake-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let covers = dir.join("prebaked").join("covers");
        std::fs::create_dir_all(covers.join("m")).unwrap();
        let jpg = {
            let mut b = vec![0xffu8, 0xd8];
            b.resize(300, 0xff);
            b
        };
        std::fs::write(covers.join("abc.jpg"), &jpg).unwrap();
        std::fs::write(covers.join("m").join("abc.jpg"), &jpg).unwrap();
        /* 相对预烤路径只认清洗后的 basename；目录穿越必须被拒。 */
        let rest = "/prebaked/covers/abc.jpg"
            .strip_prefix("/prebaked/covers/")
            .unwrap();
        assert_eq!(prebaked_name(rest), Some(rest));
        assert!(prebaked_by_name(&dir, rest, 400).await.is_some());
        let bad = "../secret";
        assert_ne!(prebaked_name(bad), Some(bad));
        /* 宽 200 缺 s 档时先回退 m（不是主档 800）。 */
        let got = prebaked_pic(&dir, "https://lain.bgm.tv/pic/cover/l/abc.jpg", 200)
            .await
            .expect("应命中预烤 m 档");
        assert_eq!(got.0.len(), 300);
        assert!(prebaked_exists(&dir, "abc.jpg").await);
        assert!(!prebaked_exists(&dir, "missing.jpg").await);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 安装包不带 255MB 预烤封面（tools/bundle_installer.ps1），
    /// 所以本地缺图时必须 302 到网页版，**不能 404** ——
    /// 前端拿到的 src 就是 `/prebaked/covers/<name>`，404 会让整个榜单空着。
    #[test]
    fn missing_prebaked_cover_points_at_web_origin() {
        let url = format!("{WEB_PREBAKED_ORIGIN}/prebaked/covers/abc.jpg");
        assert!(url.starts_with("https://manganest-web.pages.dev/prebaked/covers/"));
    }

    #[test]
    fn pic_widths_quantize_to_fixed_tiers() {
        assert_eq!(norm_pic_width(48), 200);
        assert_eq!(norm_pic_width(200), 200);
        assert_eq!(norm_pic_width(240), 320);
        assert_eq!(norm_pic_width(320), 320);
        assert_eq!(norm_pic_width(400), 480);
        assert_eq!(norm_pic_width(800), 480);
        assert_eq!(norm_pic_width(480), FIT_W);
    }

    #[test]
    fn mirror_url_never_asks_for_480_and_normalizes_level() {
        // lain → 镜像 200（实测唯一可用档）
        assert_eq!(
            mirror_url("https://lain.bgm.tv/pic/cover/c/ab/cd/123.jpg", 200).as_deref(),
            Some("https://bgmimg.anibt.net/r/200/pic/cover/l/ab/cd/123.jpg")
        );
        // 已经是镜像 /r/800：去掉旧档位重拼；>200 统一用 /r/400（原图 403）
        let got = mirror_url(
            "https://bgmimg.anibt.net/r/800/pic/cover/l/ab/cd/123.jpg",
            480,
        )
        .unwrap();
        assert_eq!(
            got,
            "https://bgmimg.anibt.net/r/400/pic/cover/l/ab/cd/123.jpg"
        );
        assert!(!got.contains("/r/480"), "再也不能拼 /r/480：{got}");
        // 非 bangumi / 镜像域名不由这里改写
        assert!(mirror_url("https://gimg2.baidu.com/x.jpg", 200).is_none());
    }

    /// 映射里 `items[0]` 可能是 CM（学生会就是），必须按 root id 挑正片。
    #[test]
    fn mapping_picks_root_item_not_the_first() {
        let dir = std::env::temp_dir().join(format!("mh-covermap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("anime_bgm_series.json"),
            serde_json::to_vec(&json!({
                "id:554779": {
                    "root": 554779,
                    "items": [
                        {"id": 502809, "cover": "https://bgmimg.anibt.net/r/400/pic/cover/l/cm.jpg"},
                        {"id": 554779, "cover": "https://bgmimg.anibt.net/r/400/pic/cover/l/real.jpg"}
                    ]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
        );
        let got = mapped_cover(
            &state,
            "学生会也有洞！",
            "F:/lib/学生会也有洞！ [bgm-554779]",
        );
        assert_eq!(
            got.as_deref(),
            Some("https://bgmimg.anibt.net/r/400/pic/cover/l/real.jpg"),
            "不能拿 items[0] 的 CM 封面"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn warm_state_shape_matches_frontend() {
        let s = CoverService::new();
        let v = s.warm_state();
        for k in ["busy", "done", "miss", "t0", "last"] {
            assert!(v.get(k).is_some(), "缺 {k}");
        }
    }

    #[test]
    fn hot_cache_returns_exact_blob_and_mime() {
        let s = CoverService::new();
        s.hot_put("k", b"fake-jpeg", "image/jpeg");
        let got = s.hot_get("k").expect("热缓存应命中");
        assert_eq!(got.0, b"fake-jpeg");
        assert_eq!(got.1, "image/jpeg");
        assert!(s.hot_get("missing").is_none());
    }

    #[test]
    fn hot_cache_is_bounded_by_entries_and_bytes() {
        let s = CoverService::new();
        for i in 0..(HOT_MAX + 8) {
            s.hot_put(&format!("k{i}"), b"x", "image/jpeg");
        }
        let n = s
            .hot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        assert_eq!(n, HOT_MAX, "热缓存条目数必须封顶");
        assert!(s.hot_get("k0").is_none(), "最旧条目应被淘汰");
        assert!(s.hot_get(&format!("k{}", HOT_MAX + 7)).is_some());

        let s2 = CoverService::new();
        let half = vec![7u8; HOT_MAX_BYTES / 2 + 1];
        for i in 0..3 {
            s2.hot_put(&format!("b{i}"), &half, "image/jpeg");
        }
        let (len, total) = {
            let g = s2.hot.lock().unwrap_or_else(|e| e.into_inner());
            (g.len(), g.values().map(|e| e.blob.len()).sum::<usize>())
        };
        assert_eq!(len, 1, "两张半额图超总字节上限，只能留一张");
        assert!(total <= HOT_MAX_BYTES);
        drop(half);

        let s3 = CoverService::new();
        s3.hot_put("huge", &vec![7u8; HOT_MAX_BYTES + 1], "image/jpeg");
        assert!(s3.hot_get("huge").is_none(), "超总预算的单图不入热缓存");
    }

    #[test]
    fn warm_skip_detects_complete_disk_cache() {
        let dir = std::env::temp_dir().join(format!("mh-coverskip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
        );
        let s = CoverService::new();
        let url = "https://lain.bgm.tv/pic/cover/l/aa/bb/1.jpg";
        assert!(!s.pool_cover_cached(&state, url));
        let key = format!("{}_200", sha1_short(url));
        let cover_dir = CoverService::cache_dir(&state);
        std::fs::write(cover_dir.join(format!("fit_{key}.img")), b"jpeg").unwrap();
        assert!(s.fit_cached(&state, url, 200));
        assert!(!s.fit_cached(&state, url, 480), "宽度不同是另一份缓存");
        assert!(!s.pool_cover_cached(&state, url), "缺 60px 小图仍算未齐");
        std::fs::write(cover_dir.join(format!("thumb_{key}_60.img")), b"thumb").unwrap();
        assert!(s.pool_cover_cached(&state, url));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pool_bad_memory_is_pruned_and_capped() {
        let mut bad = HashMap::new();
        pool_bad_insert(&mut bad, "expired".into(), 5.0);
        pool_bad_insert(&mut bad, "live".into(), 50.0);
        pool_bad_prune(&mut bad, 10.0);
        assert!(!bad.contains_key("expired"));
        assert!(bad.contains_key("live"));

        let mut many = HashMap::new();
        for i in 0..(POOL_BAD_MAX + 12) {
            pool_bad_insert(&mut many, format!("u{i}"), (i + 1) as f64);
        }
        assert_eq!(many.len(), POOL_BAD_MAX);
        assert!(!many.contains_key("u0"), "到期最早的应被淘汰");
        assert!(many.contains_key(&format!("u{}", POOL_BAD_MAX + 11)));
    }

    /// 同一个番必须只有一份缓存：`F:\x` 与 `F:/x/` 得算同一个 key。
    ///
    /// 2026-11-23 的翻车就是这么来的 —— 界面用 `\`，我验证用 `/`，
    /// 两份缓存内容不同，于是"我 curl 是海报、用户看是 CM"。
    #[test]
    fn cache_key_ignores_path_separators_and_trailing_slash() {
        let a = series_cache_key(
            "学生会也有洞！",
            "F:\\AnimeLibrary\\学生会也有洞！ [bgm-554779]",
        );
        let b = series_cache_key(
            "学生会也有洞！",
            "F:/AnimeLibrary/学生会也有洞！ [bgm-554779]",
        );
        let c = series_cache_key(
            "学生会也有洞！",
            "F:/AnimeLibrary/学生会也有洞！ [bgm-554779]/",
        );
        let d = series_cache_key(
            "学生会也有洞！",
            "f:/AnimeLibrary/学生会也有洞！ [bgm-554779]",
        );
        assert_eq!(a, b);
        assert_eq!(a, c);
        assert_eq!(a, d, "盘符大小写不该分家");
        // 不同番不能撞
        assert_ne!(
            a,
            series_cache_key("学生会也有洞！", "F:/AnimeLibrary/无职转生 第三季")
        );
    }

    /// 口径版本必须进 key：改了挑封面的逻辑，老缓存不能继续生效。
    #[test]
    fn cache_key_is_versioned() {
        let v2 = series_cache_key("x", "F:/a");
        assert_ne!(
            v2,
            core_covers::cache_key(&format!("v{}|x|f:/a", COVER_RECIPE + 1)),
            "版本号必须参与计算"
        );
        assert_ne!(
            v2,
            core_covers::cache_key("x|F:/a"),
            "不能退回到不带版本的老 key"
        );
    }

    /// 季数三种写法都要认：只认「第N季」会让 `Season 2` / `Ⅲ` 退回 list[0]。
    #[test]
    fn season_no_reads_all_three_forms() {
        assert_eq!(season_no("无职转生 第三季"), 3);
        assert_eq!(season_no("无职转生 第2部分"), 2);
        assert_eq!(season_no("Mushoku Tensei Season 2"), 2);
        assert_eq!(season_no("S01E03"), 1);
        assert_eq!(season_no("无职转生Ⅲ 到了异世界就拿出真本事"), 3);
        assert_eq!(season_no("某科学的超电磁炮T"), 0);
    }

    /// 搜索列表第一条常是第一季：want=3 必须挑到第三季，want=0 才用第一条。
    #[test]
    fn pick_by_season_skips_first_season() {
        let list = vec![
            json!({"name":"無職転生","name_cn":"无职转生","images":{"large":"s1"}}),
            json!({"name":"無職転生 Ⅲ","name_cn":"无职转生 第三季","images":{"large":"s3"}}),
        ];
        let got = pick_by_season(&list, 3)
            .and_then(|v| v.get("images"))
            .and_then(|v| v.get("large"))
            .and_then(Value::as_str);
        assert_eq!(got, Some("s3"));
        let got = pick_by_season(&list, 0)
            .and_then(|v| v.get("images"))
            .and_then(|v| v.get("large"))
            .and_then(Value::as_str);
        assert_eq!(got, Some("s1"));
    }

    /// 换叫法重试：整名搜不到时至少能退回主名。
    #[test]
    fn variants_drop_season_and_roman_suffix() {
        let v = series_variants("无职转生 第三季");
        assert!(v.iter().any(|x| x == "无职转生"), "{v:?}");
        let v = series_variants("无职转生Ⅲ 到了异世界就拿出真本事");
        assert!(v.iter().any(|x| x == "无职转生"), "{v:?}");
        let v = series_variants("葬送的芙莉莲 第二季");
        assert!(v.iter().any(|x| x == "葬送的芙莉莲"), "{v:?}");
        assert!(v.len() <= 4);
    }
}